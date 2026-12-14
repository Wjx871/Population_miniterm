import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test, expect } from './fixtures.js'
import { loginAs, USERS } from './helpers/auth.js'

// 两个真实账号的登录流与文档列表不写入 Playwright 附件。
test.use({ trace: 'off', screenshot: 'off' })

const documents = '/assistant/library/documents'
const query = '/assistant/library/query'
const question = '哪些落户渠道要求居住登记？'

function nextResponse(page, method, path) {
  return page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname.endsWith(path))
}

async function openLibrary(page, account) {
  await loginAs(page, account)
  await page.getByRole('link', { name: '打开政务智能办理助手' }).click()
  const pending = nextResponse(page, 'GET', documents)
  await page.getByRole('button', { name: '私有知识库', exact: true }).click()
  const response = await pending
  expect(response.status()).toBe(200)
  const ids = new Set((await response.json()).data.map(doc => doc.id))
  const authorization = await response.request().headerValue('authorization')
  if (!authorization) throw new Error('文档列表请求未携带登录凭证')
  const base = new URL(response.url())
  // 仅向列表请求所在的 API 发送该账号的请求头，禁止跳转转发。
  async function api(method, path, data) {
    const url = new URL(base)
    url.pathname = url.pathname.slice(0, -documents.length) + path
    try {
      return await page.request.fetch(url.href, { method, data, headers: { Authorization: authorization }, maxRedirects: 0 })
    } catch {
      throw new Error('私库请求未完成：' + method + ' ' + path)
    }
  }
  return { api, ids }
}

async function chooseFile(page, button, file) {
  const chooser = page.waitForEvent('filechooser')
  await button.click()
  await (await chooser).setFiles(file)
}

test('私库抽取可按实体定位，采纳后问答引用原句，撤回后不再沿此关系作答', async ({ page }) => {
  test.skip(process.env.E2E_PRIVATE_LIBRARY !== 'true', '仅在已启用私库的测试环境运行')
  test.setTimeout(75_000)
  const owner = await openLibrary(page, USERS.admin)
  const lib = page.locator('.private-library')
  const name = '事项说明-' + randomUUID() + '.md'
  const sample = await readFile(new URL('../../docs/assistant/samples/事项办理说明（合成）.md', import.meta.url), 'utf8')
  const upload = nextResponse(page, 'POST', documents)
  await chooseFile(page, lib.getByRole('button', { name: /^(选择文件|添加)$/ }), {
    name, mimeType: 'text/markdown', buffer: Buffer.from(sample.replace('说明: ', '编号: ' + name + '\n说明: ')),
  })
  const created = (await (await upload).json()).data
  expect(created.id).toMatch(/^[0-9a-f]{32}$/)
  expect(owner.ids.has(created.id)).toBe(false)
  expect(created.name).toBe(name)
  const path = documents + '/' + created.id
  const press = name => lib.getByRole('button', { name, exact: true }).click()
  const header = lib.locator('.file-info')
  const analysis = lib.getByRole('region', { name: '实体与关系核对' })
  const realCalls = []
  page.on('request', req => { if (/\/extraction\/(model|collaborate)$/.test(req.url())) realCalls.push(req) })
  try {
    await expect(header.locator('h2')).toHaveText(name)
    await expect(header).toContainText('1 条关系', { timeout: 20000 })
    await press('智能抽取')
    await expect(analysis).toContainText('7 条待核对')
    await expect(analysis.locator('.source-text mark')).toHaveText('东城公安分局')
    await analysis.getByRole('button', { name: /实体索引/ }).click()
    await analysis.getByLabel('查找实体').fill('东城')
    await analysis.locator('.entry').click()
    await press('查看关联关系')
    await expect(analysis.locator('.relation')).toHaveCount(1)
    await press('清除实体筛选')
    if (await analysis.getByText('模型补充抽取').count()) {
      await press('模型补充抽取')
      const dialog = page.getByRole('dialog').filter({ hasText: '允许本次模型抽取' })
      await dialog.getByRole('button', { name: '取消' }).click()
      await expect(dialog).toBeHidden()
      await press('双智能体核验')
      const pair = page.getByRole('dialog').filter({ hasText: '允许本次双智能体核验' })
      await expect(pair).toContainText('分两次发送')
      await pair.getByRole('button', { name: '取消' }).click()
      await expect(pair).toBeHidden()
    }
    await analysis.getByLabel('关系状态').selectOption('DIFFERENT')
    await expect(analysis.locator('.warning')).toHaveCount(2)
    await analysis.getByLabel('关系状态').selectOption('ALL')
    await press('忽略')
    await expect(analysis.locator('article.selected')).toContainText('已忽略')
    await press('恢复待核对')
    await expect(analysis.locator('article.selected')).toContainText('待核对')
    await press('采纳入图')
    await expect(header).toContainText('2 条关系已入图')
    await press('返回知识图谱')
    const ask = async () => {
      const result = nextResponse(page, 'POST', query)
      const input = lib.getByLabel('向私有知识库提问')
      await input.fill('户籍迁入由哪个部门办理？')
      await input.press('Enter')
      return (await (await result).json()).data
    }
    const first = await ask()
    expect(first.agentRun.steps.map(s => s.role)).toEqual(['COORDINATOR', 'RETRIEVER', 'VERIFIER', 'ANSWER'])
    expect(first.graphPaths.map(r => r.object)).toEqual(['东城公安分局'])
    expect(first.citations[0].summary).toBe('受理机关为东城公安分局。')
    await press('协作过程')
    await expect(lib.locator('.agent-run .run-step')).toHaveCount(4)
    const activity = page.locator('.activity')
    const openActivity = () => page.getByRole('button', { name: '智能体协作', exact: true }).click()
    await openActivity()
    await expect(activity.locator('.history')).toContainText('1')
    await expect(activity.locator('.total')).toContainText('总耗时')
    await expect(activity.locator('.run-step')).toHaveCount(4)
    await expect(activity).not.toContainText('东城公安分局')
    await expect(activity).not.toContainText(name)
    await activity.getByRole('button', { name: '时间线' }).click()
    await expect(activity.locator('.bar-row')).toHaveCount(4)
    await activity.locator('.bar-row').nth(1).click()
    await expect(activity.locator('.inspector')).toContainText('知识检索')
    await activity.getByRole('button', { name: '协作图', exact: true }).click()
    await expect(activity.locator('[data-kind=RETRIEVER]')).toHaveAttribute('aria-pressed', 'true')
    await activity.getByRole('button', { name: '进入私有知识库' }).click()
    await expect(lib.locator('.agent-run')).toBeVisible()
    await press('智能抽取')
    await analysis.getByLabel('关系状态').selectOption('ACTIVE')
    await analysis.locator('.relation').filter({ hasText: '东城公安分局' }).click()
    await press('撤回采纳')
    await expect(header).toContainText('1 条关系已入图')
    await press('返回知识图谱')
    expect((await ask()).graphPaths).toHaveLength(0)
    expect(realCalls).toHaveLength(0)

    // 用离线响应构造只有核验方能找到的关系，既不发给模型，也不改动既有候选。
    const snapshot = (await (await owner.api('POST', path + '/extraction/scan', { version: 1 })).json()).data
    const mock = { host: 'example.invalid', model: 'reader', providerId: 'a'.repeat(64) }
    const row = snapshot.relations.find(r => r.object === '东城公安分局')
    const fixture = { ...snapshot, provider: { ...mock, providerId: 'b'.repeat(64) }, collaboration: mock }
    await page.route('**/extraction/scan', route => route.fulfill({ json: { code: 200, data: fixture } }))
    await page.route('**/extraction/collaborate', route => {
      expect(route.request().postDataJSON()).toEqual({
        version: 1, ordinal: row.ordinal, providerId: mock.providerId, allowRemote: true,
      })
      const audit = {
        ...mock, ordinal: row.ordinal, checkedAt: new Date().toISOString(), added: 0, agreed: 0,
        outcomes: [{ ...row, extracted: false, verified: true, verdict: 'ONE_SIDED' }],
        agentRun: { task: 'EXTRACTION', elapsedMs: 51, steps: [
          { role: 'COORDINATOR', count: 2, elapsedMs: 0 }, { role: 'DOCUMENT', count: 1, elapsedMs: 1 },
          { role: 'VERIFIER', count: 1, elapsedMs: 46 }, { role: 'EXTRACTOR', count: 0, elapsedMs: 50 },
          { role: 'COORDINATOR', state: 'EMPTY', count: 0, elapsedMs: 0 },
        ] },
      }
      return route.fulfill({ json: { code: 200, data: { ...fixture, audits: [audit] } } })
    })
    await press('智能抽取')
    await analysis.locator('.relation').filter({ hasText: '东城公安分局' }).click()
    await press('双智能体核验')
    await expect(page.getByRole('dialog')).toContainText('example.invalid')
    await page.getByRole('button', { name: '发送此片段两次' }).click()
    await expect(analysis.getByLabel('最近一次核验')).toContainText('仅核验方找到')
    await expect(analysis.getByLabel('最近一次核验')).toContainText('本次新增 0 条')
    await press('采纳入图')
    const warning = page.getByRole('dialog').filter({ hasText: '未共同确认' })
    await warning.getByRole('button', { name: '再核对' }).click()
    await expect(header).toContainText('1 条关系已入图')
    await openActivity()
    await expect(activity.locator('.history')).toContainText('3')
    await expect(activity.locator('.run-step.remote')).toHaveCount(2)
    await expect(activity.locator('.inspector')).toContainText('分歧 1 条')
    await expect(activity.locator('.total')).toContainText('51 ms')
    await activity.getByRole('button', { name: '耗时对比' }).click()
    await expect(activity.locator('.waterfall')).toContainText('缺少起止时间')
    await activity.locator('.history').click()
    await expect(page.locator('.drawer .record')).toHaveCount(3)
    await page.locator('.drawer .record').last().click()
    await expect(activity.locator('.run-step')).toHaveCount(4)
    await activity.locator('.history').click()
    await page.getByRole('button', { name: '清空', exact: true }).click()
    await expect(activity.locator('.history')).toContainText('0')
    await expect(activity.locator('.total')).toHaveCount(0)
  } finally {
    await owner.api('DELETE', path)
  }
})

test('私库导入文档后可追溯引用，账号隔离且换版失败保留旧索引', async ({ page, browser, baseURL }) => {
  test.skip(process.env.E2E_PRIVATE_LIBRARY !== 'true', '仅在已启用私库的测试环境设置 E2E_PRIVATE_LIBRARY=true')
  test.setTimeout(90_000)
  const owner = await openLibrary(page, USERS.admin)
  const library = page.getByRole('region', { name: '私有知识库', exact: true })
  const nonce = randomUUID()
  const name = '青岛落户条款-' + nonce + '.md'
  const source = await readFile(new URL('../../src/main/resources/policy-knowledge/qingdao-household-reform-2023.md', import.meta.url), 'utf8')
  const buffer = Buffer.from(source.replace(/^---\r?\n/, '---\ninstance: ' + nonce + '\n'))
  const pending = nextResponse(page, 'POST', documents)
  await chooseFile(page, library.getByRole('button', { name: /^(选择文件|添加)$/ }),
    { name, buffer, mimeType: 'text/markdown' })
  const uploaded = await pending
  expect(uploaded.status()).toBe(200)
  const { data: created } = await uploaded.json()
  // 清理前必须证明这是本次创建的 ID。禁止按列表首项或文件名删除。
  expect(created.id).toMatch(/^[0-9a-f]{32}$/)
  expect(owner.ids.has(created.id)).toBe(false)
  expect(created.name).toBe(name)
  const path = documents + '/' + created.id
  const payload = { question, documentId: created.id, retrievalMode: 'GRAPH_RAG' }

  try {
    const header = library.locator('.file-info')
    await expect(header.locator('h2')).toHaveText(name)
    await expect(library.locator('.file-item[aria-current="true"]')).toContainText('已入库 · V1', { timeout: 30_000 })
    const graph = library.getByRole('region', { name: '文档关系图' })
    await expect(graph).toBeVisible()
    const toc = library.getByRole('navigation', { name: '片段目录' })
    await toc.getByRole('button', { name: /租房落户/ }).click()
    await expect(library.locator('.source-passage')).toContainText('租赁合同备案')
    await expect(graph.locator('[data-node-id="channel-1"]')).toHaveAttribute('aria-label', '租房落户')
    await toc.getByText('全部关系').click()
    await expect(library.locator('.source-passage')).toHaveCount(0)
    await expect(library.getByLabel('检索范围')).toHaveValue('one')
    await library.getByLabel('向私有知识库提问').fill(question)

    async function ask() {
      const answer = nextResponse(page, 'POST', query)
      await library.getByRole('button', { name: '检索', exact: true }).click()
      const response = await answer
      expect(response.status()).toBe(200)
      expect(response.request().postDataJSON()).toEqual(payload)
      const { data } = await response.json()
      expect(data.graphPaths.map(p => p.subject).sort()).toEqual(['租房落户', '稳定就业落户'].sort())
      expect(data.graphPaths.every(p => p.object === '居住登记')).toBe(true)
      expect(data.citations).toHaveLength(2)
      expect(data.citations.every(c => c.documentId === created.id && c.version === 'V1' && c.title === name)).toBe(true)
      return data
    }

    const initial = await ask()
    await expect(graph.locator('[data-node-id]')).toHaveCount(5)
    const refs = library.locator('.library-answer .answer-ref')
    await expect(refs).toHaveCount(2)
    for (const citation of initial.citations) {
      await refs.filter({ hasText: '[' + citation.index + ']' }).click()
      await expect(graph.locator('.citation-section')).toContainText(citation.location)
      await expect(graph.locator('mark')).toContainText('居住登记')
    }

    const strategy = library.getByLabel('检索策略')
    const input = library.getByLabel('向私有知识库提问')
    await expect(strategy).toHaveValue('HYBRID')
    const spoken = '青岛有稳定工作，落户要做居住登记吗？'
    await input.fill(spoken)
    await input.press('Enter')
    await expect(library.locator('.library-answer h3')).toHaveText(spoken)
    await expect(refs).toHaveCount(1)
    await library.getByRole('button', { name: /本地增强 · 1 处引用/ }).click()
    await expect(library.locator('.trace')).toContainText('稳定工作 → 稳定就业')
    await input.fill('编辑中的新问题')
    const comparing = nextResponse(page, 'POST', query)
    await library.getByRole('button', { name: '对照原词检索' }).click()
    expect((await comparing).request().postDataJSON()).toEqual({
      ...payload, question: spoken, version: 1, strategy: 'LEXICAL',
    })
    await expect(library.locator('.comparison')).toContainText('原词检索 · 0 处引用')
    await expect(library.locator('.comparison')).toContainText('本地增强 · 1 处引用')
    if (await strategy.locator('[value="REMOTE"]').isEnabled()) {
      await strategy.selectOption('REMOTE')
      const requests = []
      const record = req => { if (req.url().endsWith(query)) requests.push(req) }
      page.on('request', record)
      await input.fill(spoken)
      await input.press('Enter')
      const confirm = page.getByRole('dialog').filter({ hasText: '允许本次远程检索' })
      await expect(confirm).toContainText('这些片段可能包含全文')
      await confirm.getByRole('button', { name: '取消' }).click()
      await expect(confirm).toBeHidden()
      expect(requests).toHaveLength(0)
      page.off('request', record)
    }
    await library.getByLabel('检索范围').selectOption('all')
    await expect(strategy.locator('[value="REMOTE"]')).toBeDisabled()
    await expect(strategy).toHaveValue('HYBRID')
    await library.getByLabel('检索范围').selectOption('one')

    const otherPage = await browser.newPage({ baseURL })
    try {
      const other = await openLibrary(otherPage, USERS.viewer)
      expect(other.ids.has(created.id)).toBe(false)
      expect((await other.api('GET', path + '/graph')).status()).toBe(404)
      expect((await other.api('GET', path + '/download')).status()).toBe(404)
      expect((await other.api('POST', query, payload)).status()).toBe(404)
    } finally {
      await otherPage.close()
    }

    await expect(header.locator('h2')).toHaveText(name)
    const replacement = nextResponse(page, 'PUT', path)
    await chooseFile(page, header.getByRole('button', { name: '替换' }),
      { name: nonce + '.pdf', buffer: Buffer.from('invalid-pdf-' + nonce), mimeType: 'application/pdf' })
    expect((await replacement).status()).toBe(200)
    await expect(library.locator('.progress.FAILED')).toContainText('当前仍使用 V1', { timeout: 30_000 })
    await expect(header.locator('h2')).toHaveText(name)
    const previous = await owner.api('GET', path + '/download')
    expect(previous.status()).toBe(200)
    expect((await previous.body()).equals(buffer)).toBe(true)
    await library.getByLabel('向私有知识库提问').fill(question)
    const retained = await ask()
    expect(retained.graphPaths).toEqual(initial.graphPaths)
    const updated = nextResponse(page, 'PUT', path)
    const plainText = '海滨公园每周六提供自然观察活动。'
    await chooseFile(page, header.getByRole('button', { name: '替换' }),
      { name: nonce + '.txt', buffer: Buffer.from(plainText + '\n海滨步行桥在秋季完成修缮。'), mimeType: 'text/plain' })
    expect((await updated).status()).toBe(200)
    await expect(header).toContainText('V2')
    const outline = library.getByRole('region', { name: '文档结构图' })
    await expect(outline).toBeVisible()
    await expect(library.locator('.structure-actions')).toContainText('未提取到明确的业务关系')
    await expect(library.locator('.library-answer')).toHaveCount(0)
    await outline.locator('[data-node-id="segment-2"]').click()
    await outline.getByRole('button', { name: '查看完整片段' }).click()
    await expect(library.locator('.source-passage')).toContainText('海滨步行桥')
    await library.getByLabel('向私有知识库提问').fill('海滨公园')
    await library.getByRole('button', { name: '检索', exact: true }).click()
    await expect(library.locator('.text-evidence')).toContainText(plainText)
    await expect(library.locator('.text-evidence')).toContainText('V2')
    const after = await owner.api('POST', query, payload)
    expect((await after.json()).data.graphPaths).toEqual([])
  } finally {
    const removed = await owner.api('DELETE', path)
    expect(removed.status()).toBe(200)
    expect((await owner.api('GET', path + '/graph')).status()).toBe(404)
  }
})

test('全部文档可跨两份原文追溯材料办理地点，当前文档不借用另一个来源', async ({ page }) => {
  test.skip(process.env.E2E_PRIVATE_LIBRARY !== 'true', '需要启用私库的独立测试环境')
  const owner = await openLibrary(page, USERS.population)
  const library = page.locator('.private-library')
  const nonce = randomUUID()
  const created = []
  try {
    for (const [title, text] of [['居住证明', '办理地点：街道服务中心。'], ['户籍迁入', '所需材料：居住证明。']]) {
      const name = title + '-' + nonce + '.md'
      const pending = nextResponse(page, 'POST', documents)
      await chooseFile(page, library.getByRole('button', { name: /^(选择文件|添加)$/ }), {
        name, mimeType: 'text/markdown',
        buffer: Buffer.from(['---', 'instance: ' + nonce, '---', '# ' + title, text].join('\n')),
      })
      const response = await pending
      expect(response.status()).toBe(200)
      const record = (await response.json()).data
      expect(record.name).toEqual(name)
      expect(record.id).toMatch(/^[0-9a-f]{32}$/)
      expect(owner.ids.has(record.id)).toBe(false)
      created.push(record.id)
      await expect(library.locator('.file-info h2')).toHaveText(name)
      await expect(library.locator('.file-info')).toContainText('V1')
      await expect(library.locator('.contents div button')).toHaveCount(1)
    }
    const input = library.getByLabel('向私有知识库提问')
    await input.fill('办理户籍迁入所需材料在哪里办理？')
    await input.press('Enter')
    await expect(library.locator('.library-answer')).toContainText('没有找到')
    await library.getByLabel('检索范围').selectOption('all')
    await input.press('Enter')
    await expect(library.locator('.library-answer')).toContainText('街道服务中心')
    const graph = library.locator('.policy-evidence-workbench')
    await expect(graph.locator('[data-node-id]')).toHaveCount(5)
    await expect(graph.locator('[data-edge-id]')).toHaveCount(4)
    await graph.locator('[aria-label="街道服务中心"]').click()
    await graph.getByRole('button', { name: '证据路径' }).click()
    await expect(graph.locator('[data-edge-id]')).toHaveCount(4)
    await expect(graph.locator('.citation-quote')).toContainText('街道服务中心')
  } finally {
    for (const id of created) await owner.api('DELETE', documents + '/' + id)
  }
})
