import { test, expect } from './fixtures.js'
import { loginAs, USERS } from './helpers/auth.js'
import { officialTitles } from '../src/components/assistant/officialCatalog.js'

test.use({ trace: 'off', screenshot: 'off' })
const size = Object.keys(officialTitles).length

test('政策问答可直接阅读官方文件，不查询个人文档或提供导入操作', async ({ page }) => {
  let calls = 0
  await page.route('**/assistant/library/**', route => { calls++; return route.abort() })
  await loginAs(page, USERS.admin)
  await page.goto('/assistant/policy')
  await page.getByRole('button', { name: '官方文件目录' }).click()
  const dialog = page.getByRole('dialog', { name: '官方文件目录' })
  await expect(dialog.locator('.entry')).toHaveCount(size)
  await dialog.getByRole('button', { name: /电子居住证网上申领/ }).click()
  await expect(dialog.locator('.preview')).toContainText('居住证电子证照申领指南')
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /导入/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(calls).toBe(0)
})

// 拦截全部私库路径。模拟队列状态、失败和重试，不向任何账号写入文件。
async function openCatalog(page, existing = []) {
  const docs = [...existing]
  const added = []
  const retried = []
  await page.route('**/assistant/library/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const reply = data => route.fulfill({ json: { code: 200, data } })
    if (path.endsWith('/documents') && request.method() === 'GET') return reply(docs)
    if (path.endsWith('/graph')) return reply({ contents: [], graphPaths: [] })
    if (path.endsWith('/retry') && request.method() === 'POST') {
      const doc = docs.find(item => path.endsWith('/' + item.id + '/retry'))
      retried.push(doc.name)
      return reply(Object.assign(doc, { status: 'READY', version: 1, pendingName: null, error: null }))
    }
    if (path.endsWith('/documents') && request.method() === 'POST') {
      const data = request.postDataBuffer().toString()
      const name = data.match(/filename="([^"]+)"/)[1]
      const body = data.slice(data.indexOf('\r\n\r\n') + 4, data.lastIndexOf('\r\n--'))
      expect(body).toContain('sourceType: OFFICIAL_POLICY')
      const failed = name === '租房落户办理指南.md'
      const doc = { id: String(docs.length + 1).padStart(32, '0'), name, size: Buffer.byteLength(body),
        status: failed ? 'FAILED' : 'READY', version: failed ? 0 : 1, chunkCount: 2, relationCount: 0,
        pendingName: failed ? name : null, error: failed ? '请重新入库' : null }
      docs.push(doc)
      added.push(name)
      return reply(doc)
    }
    return route.abort()
  })
  await loginAs(page, USERS.admin)
  await page.goto('/assistant/policy?tab=library')
  const entry = page.locator('.private-library').getByRole('button', { name: /官方文件目录/ })
  await entry.click()
  const dialog = page.getByRole('dialog', { name: '官方文件目录' })
  await expect(dialog.locator('.entry')).toHaveCount(size)
  return { dialog, entry, added, retried }
}

test('官方目录可检索正文、查看原文、选择入库、失败重试并阻止重复导入', async ({ page }) => {
  const { dialog, entry, added, retried } = await openCatalog(page)
  const search = dialog.getByLabel('查找官方文件')
  await search.fill('身份证')
  await expect(dialog.locator('.entry').first()).toContainText('居民身份证办理指南')
  await search.fill('制证期间')
  await dialog.getByRole('button', { name: /临时居民身份证申领指南/ }).click()
  await expect(dialog.locator('.preview')).toContainText('临时居民身份证')
  await expect(dialog.getByRole('link', { name: '查看官方原文' })).toHaveAttribute('href', /^https:\/\/www\.qingdao\.gov\.cn\//)
  await search.clear()
  const reform = dialog.getByLabel('选择青岛落户政策摘编')
  await reform.check()
  await dialog.getByLabel('选择租房落户办理指南').check()
  await dialog.getByRole('button', { name: /导入所选（2）/ }).click()
  await expect(reform).toBeDisabled()
  const rent = dialog.getByRole('button', { name: /租房落户办理指南/ })
  await expect(rent).toContainText('入库失败')
  await rent.click()
  await dialog.getByRole('button', { name: '重试导入' }).click()
  await expect(rent).toContainText('已入库')
  expect(retried).toEqual(['租房落户办理指南.md'])
  await dialog.getByRole('button', { name: '关闭目录' }).click()
  await entry.click()
  await dialog.getByLabel('全选可导入').check()
  await dialog.getByRole('button', { name: '导入所选（' + (size - 2) + '）' }).click()
  await expect(dialog.getByRole('status')).toHaveText(size + ' 份已入库')
  expect(added).toContain('青岛落户政策摘编.md')
  expect(added).toHaveLength(size)
  expect(new Set(added).size).toBe(size)
  await expect(dialog.getByLabel('全选可导入')).toBeDisabled()
})

test('窄屏单篇预览与导入，遵守私库剩余名额', async ({ page }) => {
  const records = Array.from({ length: 99 }, (_, i) => ({
    id: 'local' + i, name: '已有文件-' + i + '.md', status: 'READY', version: 1, size: 1024,
  }))
  const { dialog, added } = await openCatalog(page, records)
  await page.setViewportSize({ width: 360, height: 750 })
  await expect(dialog.getByRole('status')).toContainText('还可新增 1 份')
  await dialog.getByRole('button', { name: /青岛落户政策摘编/ }).click()
  await expect(dialog.locator('.preview')).toBeVisible()
  await dialog.getByRole('button', { name: '导入这一份' }).click()
  await expect(dialog.getByRole('button', { name: '在私库查看' })).toBeVisible()
  await dialog.getByRole('button', { name: '目录', exact: true }).click()
  await expect(dialog.getByLabel('全选可导入')).toBeDisabled()
  expect(added).toEqual(['青岛落户政策摘编.md'])
})
