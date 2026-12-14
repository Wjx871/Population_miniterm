import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { evaluatePolicy } from '../src/components/assistant/policyMatch.js'

const base = '../../src/main/resources/policy-knowledge/qingdao-household-reform-2023'
const read = suffix => readFileSync(new URL(base + suffix, import.meta.url), 'utf8')
const graph = JSON.parse(read('.graph.json'))
const requirements = {
  rent: ['renting', 'filed', 'registered', 'noHome'],
  job: ['employed', 'registered', 'noHome'],
  family: ['relative', 'vacant', 'consent', 'noHome'],
}

test('三种落户渠道都对照实际摘编，目标户只取该条已有关系', () => {
  const excerpt = read('.md').replaceAll('\r\n', '\n')
  const results = evaluatePolicy({}, graph)
  assert.deepEqual(results.map(r => r.id), ['rent', 'job', 'family'])
  for (const result of results) {
    const row = graph.sections.find(s => s.section === result.section)
    const body = excerpt.split('## ' + result.section + '\n')[1].split('\n## ')[0].trim()
    assert.equal(createHash('sha256').update(body).digest('hex'), row.sha256)
    assert.equal(result.title, row.section.split(' · ')[1])
    assert.deepEqual(result.destinations, row.facts.filter(f => f.relation === '可落入').map(f => f.object))
    assert.deepEqual(result.checks.map(c => c.key), requirements[result.id])
    assert.ok(result.checks.every(c => c.label && c.advice && c.state === 'unknown'))
    assert.equal(result.status, 'pending')
  }
})

test('逐渠道穷举满足、待核实和不满足，其他渠道的选择不改变本渠道结论', () => {
  const states = ['yes', 'no', 'unknown']
  for (const [id, keys] of Object.entries(requirements)) {
    for (let n = 0; n < 3 ** keys.length; n++) {
      const answers = keys.map((_, i) => states[Math.floor(n / 3 ** i) % 3])
      const expected = answers.includes('no') ? 'blocked' : answers.includes('unknown') ? 'pending' : 'matched'
      const profile = Object.fromEntries(keys.map((key, i) => [key, answers[i]]))
      const result = evaluatePolicy(profile, graph).find(row => row.id === id)
      assert.equal(result.status, expected)
      assert.deepEqual(result.checks.map(c => c.state), answers)
    }
  }
  const results = evaluatePolicy({ noHome: 'yes', registered: 'no', consent: 'yes', relative: 'yes', vacant: 'yes' }, graph)
  assert.deepEqual(results.map(r => [r.id, r.status]), [['family', 'matched'], ['rent', 'blocked'], ['job', 'blocked']])
})

test('满足优先，其次待核实，同状态按已核对通过项数排序。非法输入保持未知', () => {
  const profile = { noHome: 'yes', renting: 'yes', registered: 'yes', employed: 'yes', filed: 'no' }
  const rows = evaluatePolicy(Object.freeze(profile), graph)
  assert.deepEqual(rows.map(r => [r.id, r.status]), [['job', 'matched'], ['family', 'pending'], ['rent', 'blocked']])
  assert.deepEqual(evaluatePolicy({ consent: 'yes' }, graph).map(r => r.id), ['family', 'rent', 'job'])
  for (const invalid of [undefined, null, { noHome: true, registered: 1, employed: 'Yes', filed: '' }]) {
    assert.ok(evaluatePolicy(invalid, graph).every(r => r.checks.every(c => c.state === 'unknown')))
  }
})

test('严格使用北京时间、施行日和有效期边界，不接受不存在的日期', t => {
  const limited = { ...graph, expiresOn: '2024-02-29' }
  t.mock.method(Date, 'now', () => Date.parse('2023-11-06T16:00:00Z'))
  assert.equal(evaluatePolicy({}, limited).length, 3)
  assert.equal(evaluatePolicy({}, limited, '2024-02-29').length, 3)
  for (const date of ['2023-11-06', '2024-03-01', '2024-01-32', '2023-13-01', '', null, '2024-02-02T08:00']) {
    assert.deepEqual(evaluatePolicy({}, limited, date), [])
  }
})

test('来源失配、过期信息缺失、漏掉一项条件或新增未识别要求时均不展示结果', () => {
  for (const update of [{ logicalPath: '' }, { sourceVersion: 'V2' }, { sourceUrl: 'https://example.invalid' },
    { regionCodes: ['370100'] }, { effectiveDate: '2020-01-01' }, { expiresOn: '2026-02-30' },
    { expiresOn: undefined }, { sections: [] }]) {
    assert.deepEqual(evaluatePolicy({}, { ...graph, ...update }), [])
  }
  for (const edit of [
    row => { row.sha256 = 'a'.repeat(64) },
    row => { row.section = '其他条款' },
    row => { row.facts[0].sentence = 2 },
    row => { row.facts[0].relation = '可落入' },
    row => { row.facts[0].object = '未知要求' },
    row => { row.facts[0] = row.facts[1] },
    row => row.facts.pop(),
    row => row.facts.push({ sentence: 1, relation: '要求', object: '新条件' }),
  ]) {
    const copy = structuredClone(graph)
    edit(copy.sections[1])
    assert.deepEqual(evaluatePolicy({}, copy), [])
  }
})
