import assert from 'node:assert/strict'
import test from 'node:test'
import { elapsed, planPhases, runPhases, runRecord, timing } from '../src/components/assistant/agentRunGraph.js'

const step = (role, count, state = 'OK') => ({ role, state, count, elapsedMs: 5 })

test('并发轨道以相对起点绘制，只报告真实交叠，先结束的核验方不会排到抽取方之前', () => {
  const stamp = (role, startUs, endUs) => ({ ...step(role, 1), startUs, endUs })
  const { run } = runRecord({ run: { task: 'EXTRACTION', elapsedUs: 10000, elapsedMs: 10,
    steps: [stamp('COORDINATOR', 0, 150), stamp('DOCUMENT', 150, 900),
      stamp('VERIFIER', 2000, 7100), stamp('EXTRACTOR', 1000, 9000), stamp('COORDINATOR', 9200, 9900)] } })
  const phases = runPhases(run)
  const axis = timing(phases, run)
  assert.equal(axis.exact, true)
  assert.equal(axis.rows[0].display, '150 μs')
  assert.equal(axis.rows[2].kind, 'EXTRACTOR')
  assert.equal(axis.rows[2].start, .1)
  assert.equal(axis.rows[2].fraction, .8)
  assert.equal(axis.overlapUs, 5100)
  assert.equal(axis.end, '10 ms')
  for (const elapsedUs of [null, -1, 12, undefined]) {
    const legacy = timing(phases, { ...run, elapsedUs })
    assert.equal(legacy.exact, false)
    assert.equal(legacy.overlapUs, 0)
    assert.ok(legacy.rows.every(row => row.start === 0))
  }
  assert.equal(timing(planPhases('QUESTION')), null)
})

test('双读请求按同一阶段呈现，第二次调度展示为结果比对', () => {
  const run = {
    task: 'EXTRACTION', elapsedMs: 10,
    steps: [
      step('COORDINATOR', 2), step('DOCUMENT', 1),
      step('VERIFIER', 1), step('EXTRACTOR', 2), step('COORDINATOR', 1),
    ],
  }
  const audit = { agreed: 1, added: 0, outcomes: [{ quote: '原句' }, { quote: '分歧' }] }
  const phases = runPhases(run, undefined, audit)
  assert.deepEqual(phases.map(group => group.map(n => n.kind)),
    [['COORDINATOR'], ['DOCUMENT'], ['EXTRACTOR', 'VERIFIER'], ['MERGE']])
  assert.deepEqual(phases.flat().filter(n => n.model).map(n => n.kind), ['EXTRACTOR', 'VERIFIER'])
  assert.match(phases[3][0].detail, /一致 1 条，分歧 1 条，新增 0 条/)
  const record = runRecord({ run, audit, label: '双智能体核验', documentId: 'id', version: 4 })
  assert.deepEqual(record.audit, { agreed: 1, added: 0, differences: 1 })
  assert.doesNotMatch(JSON.stringify(record), /原句|分歧/)
  assert.deepEqual(runPhases(record.run, undefined, record.audit), phases)
  assert.equal(elapsed(record.run.elapsedMs), '10 ms')
})

test('问答只显示执行过的步骤，拦截时不补出后续步骤', () => {
  const run = { task: 'QUESTION', steps: [step('COORDINATOR', 0, 'BLOCKED')] }
  const nodes = runPhases(run).flat()
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].outcome, '已拦截')
  assert.equal(nodes[0].actor, '本地程序')
  assert.match(nodes[0].detail, /检索前停止/)
})

test('远程请求失败后按实际执行方式标记检索，问答核验按本地程序显示', () => {
  const run = { task: 'QUESTION', steps: [
    step('COORDINATOR', 3), step('RETRIEVER', 1, 'FALLBACK'), step('VERIFIER', 0, 'BLOCKED'), step('ANSWER', 0, 'EMPTY'),
  ] }
  const fallback = runPhases(run, { strategy: 'HYBRID', requested: 'REMOTE', fallback: 'REMOTE_UNAVAILABLE' }).flat()
  assert.ok(fallback.every(node => node.actor === '本地程序'))
  assert.deepEqual(fallback.map(node => node.outcome), ['3 段', '已回退', '已拦截', '无结果'])
  const partial = runPhases(run, { strategy: 'REMOTE', denseCount: 3, fallback: 'RERANK_UNAVAILABLE' }).flat()
  assert.equal(partial[1].actor, '远程语义')
  assert.match(partial[1].detail, /向量检索 3 段.*本地字段排序/)
  assert.ok(partial.every(node => !node.model))
})

test('运行记录只复制统计字段，不保留问题、改写词和私库原文', () => {
  const run = { task: 'QUESTION', steps: [{ ...step('RETRIEVER', 3), quote: '原句' }], question: '提问' }
  const retrieval = { strategy: 'HYBRID', rewrites: [{ original: '关键词' }], candidateCount: 6 }
  const record = runRecord({ run, retrieval, label: '图谱问答', documentId: 'doc', version: 7 })
  assert.ok(!('documentId' in record) && !('version' in record))
  assert.equal(record.retrieval.candidateCount, 6)
  assert.doesNotMatch(JSON.stringify(record), /原句|提问|关键词/)
  run.steps[0].count++
  assert.equal(record.run.steps[0].count, 3)
})

test('流程说明不伪造执行记录，双读包括两次模型请求，问答默认本地', () => {
  const question = planPhases('QUESTION').flat()
  const extraction = planPhases('EXTRACTION').flat()
  assert.deepEqual(question.map(node => node.kind), ['COORDINATOR', 'RETRIEVER', 'VERIFIER', 'ANSWER'])
  assert.deepEqual(extraction.map(node => node.kind), ['COORDINATOR', 'DOCUMENT', 'EXTRACTOR', 'VERIFIER', 'MERGE'])
  assert.equal(extraction.filter(node => node.model).length, 2)
  assert.ok(question.every(node => !node.model))
  assert.match(question[1].actor, /可选远程/)
  for (const node of [...question, ...extraction]) {
    assert.ok(node.detail && !node.detail.includes('undefined'))
    for (const field of ['elapsedMs', 'outcome', 'state', 'count']) assert.ok(!(field in node))
  }
})
