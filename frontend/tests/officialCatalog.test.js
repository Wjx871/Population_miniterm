import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { officialEntry, officialTitles, sectionsOf, entryState } from '../src/components/assistant/officialCatalog.js'

const read = id => readFileSync(new URL('../../src/main/resources/policy-knowledge/' + id + '.md', import.meta.url), 'utf8')
const original = 'qingdao-household-reform-2023'
const raw = read(original)

test('青岛官方目录只包含公开摘编，保留原文件与名称，Docker 与前端使用相同文件', () => {
  const docker = readFileSync(new URL('../../config/docker/frontend.Dockerfile', import.meta.url), 'utf8')
  const names = new Set()
  for (const id of Object.keys(officialTitles)) {
    const body = read(id)
    const entry = officialEntry(id, body)
    assert.equal(entry.raw, body)
    assert.equal(entry.size, Buffer.byteLength(body))
    assert.ok(docker.includes('policy-knowledge/' + id + '.md'))
    assert.ok(sectionsOf(body).every(section => section.title && section.text && !section.text.includes('sourceUrl:')))
    assert.match(entry.sourceUrl, /^https:\/\/www\.qingdao\.gov\.cn\//)
    names.add(entry.filename)
  }
  assert.equal(names.size, Object.keys(officialTitles).length)
  assert.equal(officialEntry(original, raw).filename, '青岛落户政策摘编.md')
  assert.deepEqual(sectionsOf(raw), sectionsOf(raw.replaceAll('\n', '\r\n')))
})

test('未列入目录、非官方、标题来源不符和非青岛政务网地址均不发布', () => {
  assert.throws(() => officialEntry('internal-guide', raw.replace(original, 'internal-guide')))
  assert.throws(() => officialEntry(original, raw.replace('OFFICIAL_POLICY', 'SYSTEM_GUIDE')))
  assert.throws(() => officialEntry(original, raw.replace(original, 'another-id')))
  assert.throws(() => officialEntry(original, raw.replace('qingdao.gov.cn/', 'qingdao.gov.cn.example.org/')))
})

test('已有或处理中禁用重复上传，同名换版失败不覆盖，只允许重试首次入库', () => {
  const entry = officialEntry(original, raw)
  const doc = { name: entry.filename, size: entry.size, version: 0 }
  assert.ok(entryState(entry, []).selectable)
  for (const status of ['PARSING', 'QUEUED', 'INDEXING', 'READY']) {
    assert.ok(!entryState(entry, [{ ...doc, status }]).selectable)
  }
  const failed = { ...doc, status: 'FAILED', pendingName: entry.filename }
  assert.ok(entryState(entry, [failed]).retry)
  assert.ok(!entryState(entry, [{ ...failed, size: doc.size + 12 }]).selectable)
  assert.ok(!entryState(entry, [{ ...failed, version: 1, name: '不同的文件.md' }]).selectable)
})
