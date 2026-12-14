function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function shortDocumentTitle(title) {
  return title.replace(/^.{2,24}?(?:人民政府办公厅|人民政府办公室|人民政府|公安局)关于(?:进一步)?/, '')
    .replace(/的(?:通知|意见|公告)$/, '') || title
}

const objectTypes = new Map([['要求', 'condition'], ['申请时段', 'period'], ['可落入', 'destination']])

const privateTypes = new Map([...objectTypes,
  ['需要材料', 'material'], ['办理时限', 'period'], ['办理地点', 'destination'],
  ['适用对象', 'audience'], ['办理部门', 'department'],
])

// 只认本次答案引用的条款。渠道和条件可共享，条款及其摘录始终跟随各自的引用编号。
function buildPolicyPaths(citations, paths) {
  const references = new Map(citations.map(item => [item?.index, item]))
  if (references.size !== citations.length) return null
  const channels = new Map()
  // 只在私库中把材料全称和后一条同名事项接起来，保留两份各自的引用。
  const continuing = new Map()
  for (const path of paths) {
    const index = path?.citationIndex
    const subject = text(path?.subject)
    if (references.get(index)?.sourceType === 'PRIVATE_DOCUMENT' && subject && !continuing.has(subject)) {
      continuing.set(subject, `channel-${index}`)
    }
  }
  const clauses = new Map()
  const targets = new Map()
  const edges = new Map()
  for (const path of paths) {
    const index = path?.citationIndex
    const citation = references.get(index)
    const section = text(citation?.section)
    const subject = text(path?.subject)
    const object = text(path?.object)
    const personal = citation?.sourceType === 'PRIVATE_DOCUMENT'
    const type = (personal ? privateTypes : objectTypes).get(path?.relation)
    const quote = text(path?.quote)
    if (!Number.isInteger(index) || index < 1 || !text(citation?.title) || citation.sourceType === 'POLICY_STATUS'
      || !subject || (personal ? !text(citation.location) : section.split(' · ').at(-1) !== subject) || !object || !type
      || !quote || !text(citation.summary).includes(quote)) return null

    if (clauses.has(index) && clauses.get(index).subject !== subject) return null
    if (!channels.has(subject)) {
      channels.set(subject, { id: `channel-${index}`, type: 'channel', label: subject, depth: 0 })
    }
    const channel = channels.get(subject)
    if (!clauses.has(index)) {
      const id = `clause-${index}`
      const shortLabel = personal ? citation.location.replace(/\s/g, '') : section.includes(' · ') ? section.split(' · ')[0] : `条款 [${index}]`
      clauses.set(index, { id, subject, type: 'clause', label: section, shortLabel, depth: 1, citationIndex: index, citation })
      const link = `${channel.id}/${id}`
      edges.set(link, { id: link, from: channel.id, to: id, label: '依据', citationIndex: index, citation })
    }
    const key = `${personal ? path.relation : type}/${object}`
    const continuation = personal && path.relation === '需要材料' && object !== subject && continuing.get(object)
    if (!continuation && !targets.has(key)) {
      targets.set(key, { id: `${type}-${targets.size + 1}`, type, label: object, depth: 2 })
    }
    const from = clauses.get(index).id
    const to = continuation || targets.get(key).id
    const id = `${from}/${to}`
    edges.set(id, { id, from, to, label: path.relation, quote, subject, citationIndex: index, citation })
  }
  if (clauses.size !== references.size) return null
  // 共享项排在所属渠道之间，减小初始布局的交叉。后续仍由力导向或层级视图排布。
  const rank = new Map([...clauses.values()].map((node, i) => [node.id, i]))
  const positions = new Map()
  for (const target of targets.values()) {
    const links = [...edges.values()].filter(edge => edge.to === target.id)
    positions.set(target.id, links.reduce((sum, edge) => sum + rank.get(edge.from), 0) / links.length)
  }
  const ordered = [...targets.values()].sort((a, b) => positions.get(a.id) - positions.get(b.id))
  return {
    isPathGraph: true, rootId: null, statusOnly: false,
    nodes: [...channels.values(), ...clauses.values(), ...ordered], edges: [...edges.values()],
  }
}

// 结构图只表达页、节和段落的包含关系，不参与问答或补造事实。
function buildStructure(response) {
  const rootId = 'file'
  const nodes = [{ id: rootId, type: 'matter', label: response.title, depth: 0 }]
  const edges = []
  const groups = new Map()
  for (const item of response.contents) {
    const { ordinal, section, location, excerpt } = item
    const name = location.endsWith('页') ? location : section
    const citation = { title: response.title, sourceType: 'PRIVATE_DOCUMENT', version: 'V' + response.version,
      section, location, ordinal, index: ordinal, summary: excerpt }
    if (!groups.has(name)) {
      const id = 'section-' + ordinal
      groups.set(name, id)
      nodes.push({ id, type: 'document', label: name, shortLabel: name.replace(/\s/g, ''), depth: 1 })
      edges.push({ id: rootId + '/' + id, from: rootId, to: id, label: '包含' })
    }
    const from = groups.get(name)
    const id = 'segment-' + ordinal
    nodes.push({ id, type: 'citation', label: excerpt, depth: 2, citation, citationIndex: ordinal })
    edges.push({ id: from + '/' + id, from, to: id, label: '片段', citation, citationIndex: ordinal })
  }
  return { nodes, edges, rootId, statusOnly: false }
}

export function buildEvidenceGraph(response) {
  const empty = { rootId: null, nodes: [], edges: [], statusOnly: false }
  if (response?.structure && Array.isArray(response.contents) && response.contents.length
    && response.contents.length <= 8 && text(response.title)) return buildStructure(response)
  if (!Array.isArray(response?.citations) || ['SAFE_REFUSAL', 'SERVICE_ERROR'].includes(response.mode)
    || response.evidenceStatus === 'REFUSED') {
    return empty
  }
  if (response.graphPaths != null && (!Array.isArray(response.graphPaths) || response.graphPaths.length > 32)) return empty
  if (response.graphPaths?.length) {
    if (response.evidenceStatus === 'INSUFFICIENT') return empty
    return buildPolicyPaths(response.citations, response.graphPaths) ?? empty
  }

  const rootId = 'query'
  const documents = new Map()
  const seenIndexes = new Set()
  const nodes = [{ id: rootId, label: text(response.intentLabel) || '本次检索', type: 'matter', depth: 0 }]
  const edges = []
  let statusOnly = true

  for (const citation of response.citations) {
    const title = text(citation?.title)
    const index = citation?.index
    if (!title || !Number.isInteger(index) || index < 1 || seenIndexes.has(index)) continue
    seenIndexes.add(index)

    const isStatus = citation.sourceType === 'POLICY_STATUS'
    statusOnly &&= isStatus
    const key = JSON.stringify([isStatus, text(citation.logicalPath) || title, text(citation.version)])
    let document = documents.get(key)
    if (!document) {
      document = { id: `document-${documents.size + 1}`, label: title, shortLabel: shortDocumentTitle(title),
        type: 'document', depth: 1, citationIndex: index, citation, isStatus }
      documents.set(key, document)
      nodes.push(document)
      edges.push({ id: `${rootId}/${document.id}`, from: rootId, to: document.id, label: isStatus ? '时效说明' : '引用来源', citationIndex: index, citation })
    }

    const citationId = `citation-${index}`
    const section = text(citation.section) || (isStatus ? '文件时效' : `引用 ${index}`)
    const shortLabel = section.split(' · ').at(-1)
    nodes.push({ id: citationId, label: section, shortLabel, type: 'citation', depth: 2, citationIndex: index, citation, isStatus })
    edges.push({ id: `${document.id}/${citationId}`, from: document.id, to: citationId, label: isStatus ? '文件时效' : '引用片段', citationIndex: index, citation })
  }

  return edges.length ? { rootId, nodes, edges, statusOnly } : empty
}

// 共享条件可有多个父条款。选节点时保留所有上游，选连线时从该边两端分别向前、向后追踪。
export function projectEvidenceGraph(model, { nodeId, edgeId, view, collapsed = new Set() }) {
  const pathView = view === 'path'
  const edges = pathView ? model.edges : model.edges.filter(edge => !collapsed.has(edge.from))
  const selected = edges.find(edge => edge.id === edgeId)
  const active = new Set(selected ? [selected.id] : [])
  function trace(id, from, to) {
    for (const edge of edges) {
      if (edge[from] !== id || active.has(edge.id)) continue
      active.add(edge.id)
      trace(edge[to], from, to)
    }
  }
  if (nodeId && nodeId !== model.rootId) {
    trace(selected?.from ?? nodeId, 'to', 'from')
    if (model.isPathGraph || (pathView && !selected)) trace(selected?.to ?? nodeId, 'from', 'to')
  }
  const shown = pathView ? edges.filter(edge => active.has(edge.id)) : edges
  const ids = new Set(shown.flatMap(edge => [edge.from, edge.to]))
  const nodes = model.nodes.filter(node => ids.has(node.id) || node.id === model.rootId || node.id === nodeId)
  return { nodes, edges: shown, activeEdgeIds: [...active] }
}
