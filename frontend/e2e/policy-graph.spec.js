import { test, expect } from './fixtures.js'
import { loginAs, USERS } from './helpers/auth.js'

test('青岛常用办事问题通过普通检索定位对应的青岛政务网原文', async ({ page }) => {
  test.skip(!process.env.E2E_GRAPH_BACKEND, '仅在已接入本地政策检索的环境运行')
  await loginAs(page, USERS.admin)
  await page.goto('/assistant/policy')
  for (const [question, source] of [
    ['青岛租房落户需要准备哪些材料？', 't20241110_8554947.shtml'],
    ['青岛身份证丢了怎么补办？', 't20260526_10603556.shtml'],
    ['青岛电子居住证如何申领？', 't20241030_8487561.shtml'],
  ]) {
    const result = page.waitForResponse(r => r.url().endsWith('/assistant/policy/query'))
    await page.getByRole('button', { name: question, exact: true }).click()
    const { data } = await (await result).json()
    expect(data.citations[0].sourceType).toBe('OFFICIAL_POLICY')
    const link = page.locator('.message.assistant').last().getByRole('link', { name: '查看官方原文' }).first()
    await expect(link).toHaveAttribute('href', new RegExp('^https://www[.]qingdao[.]gov[.]cn/.*/' + source.replace('.', '[.]') + '$'))
  }
})

test('政策助手按日期核对共享条件，保留同题对照并在无适用条款时收起图谱', async ({ page }) => {
  const backend = process.env.E2E_GRAPH_BACKEND
  test.skip(!backend, '仅在接入 Python 图检索的环境运行，设置 E2E_GRAPH_BACKEND=memory 或 neo4j')
  await loginAs(page, USERS.admin)
  await page.getByRole('link', { name: '打开政务智能办理助手' }).click()
  await page.getByRole('button', { name: '图谱检索 GraphRAG' }).click()
  const date = page.locator('.query-date input')
  await date.fill('2025-01-01')
  await date.press('Enter')
  const query = page.getByRole('button', { name: '青岛租房和稳定就业落户都要居住登记吗？' })
  const nextResponse = () => page.waitForResponse(r => r.url().endsWith('/assistant/policy/query'))
  const pending = nextResponse()
  await query.click()
  const response = await pending
  expect(response.request().postDataJSON()).toMatchObject({ retrievalMode: 'GRAPH_RAG', asOf: '2025-01-01' })
  const { data } = await response.json()
  expect(data.retrievalVersion).toContain('+graph-' + backend)
  expect(data.graphPaths.map(p => p.object)).toEqual(['居住登记', '居住登记'])
  const graph = page.locator('.policy-evidence-workbench')
  await expect(graph.locator('[data-node-id]')).toHaveCount(5)
  await expect(graph.locator('[data-edge-id]')).toHaveCount(4)
  await page.getByRole('button', { name: /定位引用 2/ }).click()
  await expect(graph.locator('.detail-kind')).toContainText('稳定就业落户')
  await expect(graph.locator('mark')).toContainText('居住登记')
  await graph.locator('[data-node-id][aria-label="居住登记"]').click()
  const choices = graph.locator('.detail-choices button')
  await expect(choices).toHaveCount(2)
  await choices.last().click()
  await expect(graph.locator('mark')).toContainText('居住登记')

  await date.fill('2022-01-01')
  await date.press('Enter')
  const compare = nextResponse()
  await page.getByRole('button', { name: '用普通检索对照' }).click()
  const second = await compare
  expect(second.request().postDataJSON()).toEqual({ ...response.request().postDataJSON(), retrievalMode: 'RAG' })
  expect((await second.json()).data.graphPaths).toEqual([])
  const old = nextResponse()
  await query.click()
  const third = await old
  expect(third.request().postDataJSON().asOf).toBe('2022-01-01')
  expect((await third.json()).data).toMatchObject({ evidenceStatus: 'INSUFFICIENT', citations: [], graphPaths: [] })
  await expect(graph).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 840 })
  await expect(page.getByRole('button', { name: '清空对话' })).toBeVisible()
  await page.getByRole('button', { name: '清空对话' }).click()
  await expect(page.locator('.message')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
