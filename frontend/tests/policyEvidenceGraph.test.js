import test from 'node:test'
import assert from 'node:assert/strict'
import { buildEvidenceGraph, projectEvidenceGraph } from '../src/components/assistant/policyEvidenceGraph.js'

const first = {
  index: 1,
  logicalPath: 'household-residence',
  title: '业务指南',
  section: '适用条件',
  sourceType: 'PROJECT_GUIDE',
  version: 'V1',
  summary: '引用片段原文',
}

test('证据图按文件及版本合并实际引用，保留原接口编号和内容', () => {
  const second = { ...first, index: 2, section: '申请材料' }
  const third = { ...first, index: 3, version: 'V2' }
  const graph = buildEvidenceGraph({ intentLabel: '户籍迁入', citations: [first, second, third] })

  assert.equal(graph.rootId, 'query')
  assert.equal(graph.nodes[0].label, '户籍迁入')
  assert.equal(graph.nodes.filter(node => node.type === 'document').length, 2)
  assert.equal(graph.edges.length, 5)
  assert.deepEqual(graph.nodes.filter(node => node.type === 'citation').map(node => node.citation), [first, second, third])
  assert.equal(graph.edges.find(edge => edge.to === 'citation-2').from, 'document-1')
  assert.equal(graph.edges.find(edge => edge.to === 'citation-3').from, 'document-2')
  assert.equal(graph.statusOnly, false)
})

test('文件时效作为独立说明展示，拒答和没有引用时为空', () => {
  const notice = { ...first, sourceType: 'POLICY_STATUS', section: '文件时效', summary: '原文有效期截至 2025-12-31' }
  const graph = buildEvidenceGraph({ evidenceStatus: 'INSUFFICIENT', citations: [notice] })
  assert.equal(graph.statusOnly, true)
  assert.ok(graph.nodes.find(node => node.id === 'citation-1').isStatus)
  assert.deepEqual(graph.edges.map(edge => edge.label), ['时效说明', '文件时效'])
  assert.deepEqual(buildEvidenceGraph({ mode: 'SAFE_REFUSAL', citations: [first] }).nodes, [])
  assert.deepEqual(buildEvidenceGraph({ citations: [] }).edges, [])
  assert.deepEqual(buildEvidenceGraph({ citations: [null, { index: 1, title: ' ' }] }).nodes, [])
})

const references = [
  { ...first, section: '第二条第二项 · 租房落户', summary: '租房需居住登记和合同备案，可落入社区集体户。' },
  { ...first, index: 2, version: 'V2', section: '第四条 · 稳定就业落户', summary: '就业须有居住登记，就业期间提交。' },
]
const paths = [
  { citationIndex: 1, subject: '租房落户', relation: '要求', object: '居住登记', quote: '租房需居住登记' },
  { citationIndex: 2, subject: '稳定就业落户', relation: '要求', object: '居住登记', quote: '就业须有居住登记' },
  { citationIndex: 1, subject: '租房落户', relation: '可落入', object: '社区集体户', quote: '可落入社区集体户' },
  { citationIndex: 2, subject: '稳定就业落户', relation: '申请时段', object: '就业期间', quote: '就业期间提交' },
]
const graph = buildEvidenceGraph({ citations: references, graphPaths: paths })

test('多条款同一条件共用节点，每条关系保留自己的摘要、编号和版本', () => {
  assert.equal(graph.isPathGraph, true)
  assert.equal(graph.nodes.length, 7)
  assert.equal(graph.edges.length, 6)
  const shared = graph.nodes.filter(node => node.label === '居住登记')
  assert.equal(shared.length, 1)
  const incoming = graph.edges.filter(edge => edge.to === shared[0].id)
  assert.deepEqual(incoming.map(edge => edge.citation), references)
  assert.deepEqual(incoming.map(edge => edge.quote), paths.slice(0, 2).map(path => path.quote))
  assert.equal(graph.nodes.find(node => node.type === 'period').label, '就业期间')
  assert.equal(graph.nodes.find(node => node.type === 'destination').label, '社区集体户')
})

test('选条件沿全部有效路径追溯，选连线只追溯其自身引用', () => {
  const nodeId = graph.nodes.find(node => node.label === '居住登记').id
  const all = projectEvidenceGraph(graph, { nodeId, view: 'path' })
  assert.equal(all.edges.length, 4)
  assert.equal(all.nodes.length, 5)
  assert.ok(all.edges.every(edge => all.activeEdgeIds.includes(edge.id)))
  for (const incoming of graph.edges.filter(edge => edge.to === nodeId)) {
    const current = projectEvidenceGraph(graph, { nodeId, edgeId: incoming.id, view: 'path' })
    assert.equal(current.edges.length, 2)
    assert.equal(current.nodes.length, 3)
    assert.ok(current.edges.every(edge => edge.citation === incoming.citation))
    const overview = projectEvidenceGraph(graph, { nodeId, edgeId: incoming.id, view: 'overview' })
    assert.deepEqual(overview.activeEdgeIds, current.activeEdgeIds)
    assert.equal(overview.edges.length, 6)
  }
})

test('选渠道或条款只高亮该分支，折叠条款仍保留其他条款的共享条件', () => {
  for (const nodeId of ['channel-1', 'clause-1']) {
    const branch = projectEvidenceGraph(graph, { nodeId, view: 'path' })
    assert.equal(branch.edges.length, 3)
    assert.ok(branch.edges.every(edge => edge.citationIndex === 1))
  }
  const collapsed = new Set(['clause-1'])
  const partial = projectEvidenceGraph(graph, { view: 'layers', collapsed })
  assert.ok(partial.nodes.some(node => node.label === '居住登记'))
  assert.ok(!partial.nodes.some(node => node.label === '社区集体户'))
  assert.ok(!partial.edges.some(edge => edge.from === 'clause-1'))
  collapsed.add('clause-2')
  assert.equal(projectEvidenceGraph(graph, { view: 'layers', collapsed }).nodes.length, 4)
})

test('拒绝展示无对应条款、摘要不匹配或不受支持的关系，空路径兼容普通检索', () => {
  for (const invalid of [{ citationIndex: 42 }, { subject: '错误渠道' }, { quote: '未引用的内容' },
    { relation: '未知' }, { object: '' }]) {
    const broken = buildEvidenceGraph({ citations: references, graphPaths: [paths[1], { ...paths[0], ...invalid }] })
    assert.deepEqual(broken.nodes, [])
  }
  for (const status of [{ mode: 'SAFE_REFUSAL' }, { mode: 'SERVICE_ERROR' }, { evidenceStatus: 'INSUFFICIENT' }]) {
    assert.deepEqual(buildEvidenceGraph({ ...status, citations: references, graphPaths: paths }).nodes, [])
  }
  const legacy = buildEvidenceGraph({ citations: references, graphPaths: [] })
  assert.deepEqual(legacy, buildEvidenceGraph({ citations: references }))
  const branch = projectEvidenceGraph(legacy, { nodeId: 'citation-2', view: 'path' })
  assert.deepEqual(branch.nodes.map(node => node.id), ['query', 'document-2', 'citation-2'])
})

test('私库材料与后续同名事项共用节点，跨文件沿两条原文追溯', () => {
  const citations = [
    { index: 1, title: '迁入.md', section: '申请材料', location: '第 5 行', summary: '需提交居住证明。' },
    { index: 2, title: '指南.pdf', section: '服务窗口', location: '第 3 页', summary: '办理地点为街道服务中心。' },
  ].map(item => ({ ...item, sourceType: 'PRIVATE_DOCUMENT' }))
  const graphPaths = [
    { citationIndex: 1, subject: '户籍迁入', relation: '需要材料', object: '居住证明', quote: '需提交居住证明。' },
    { citationIndex: 2, subject: '居住证明', relation: '办理地点', object: '街道服务中心', quote: '办理地点为街道服务中心。' },
  ]
  const model = buildEvidenceGraph({ citations, graphPaths })
  assert.equal(model.nodes.filter(n => n.label === '居住证明').length, 1)
  assert.equal(model.nodes.length, 5)
  const link = model.nodes.find(n => n.label === '街道服务中心')
  const chain = projectEvidenceGraph(model, { nodeId: link.id, view: 'path' })
  assert.equal(chain.edges.length, 4)
  assert.deepEqual(chain.edges.filter(e => e.quote).map(e => e.citation.title), ['迁入.md', '指南.pdf'])
  assert.equal(buildEvidenceGraph({ citations, graphPaths: [graphPaths[0], { ...graphPaths[1], quote: '未知句' }] }).nodes.length, 0)
  assert.equal(buildEvidenceGraph({ citations: citations.map(c => ({ ...c, sourceType: 'OFFICIAL_POLICY' })), graphPaths }).nodes.length, 0)
})

test('无业务关系时按页组织片段，结构图不充当检索依据', () => {
  const contents = ['雨水', '绿地', '气温'].map((excerpt, i) => ({
    ordinal: i + 1, excerpt, location: i === 2 ? '第 3 页' : '第 1 页', section: '环境调查',
  }))
  const model = buildEvidenceGraph({ structure: true, title: '报告.pdf', version: 2, contents })
  assert.equal(model.nodes.length, 6)
  assert.equal(model.nodes.filter(n => n.type === 'document').length, 2)
  assert.equal(model.nodes.at(-1).citation.ordinal, 3)
  assert.equal(model.nodes.at(-1).citation.version, 'V2')
  assert.ok(model.edges.every(e => ['包含', '片段'].includes(e.label)))
  assert.ok(!model.isPathGraph)
})
