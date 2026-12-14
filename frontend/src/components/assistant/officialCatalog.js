// 明确列出允许随前端发布的文件，避免将内部指南、用户文件或未审核草稿打入构建。
export const officialTitles = {
  'qingdao-household-reform-2023': '青岛落户政策摘编',
  'qingdao-guide-rental-2024': '租房落户办理指南',
  'qingdao-guide-property-2023': '产权房与投资创业落户',
  'qingdao-guide-transfer-2024': '跨省迁移、亲属投靠与出生登记',
  'qingdao-guide-residence-2023': '流动人口登记与居住证',
  'qingdao-guide-online-application-2024': '电子居住证网上申领',
  'qingdao-guide-online-display-2024': '电子居住证关联与亮证',
  'qingdao-guide-idcard-2025': '居民身份证办理指南',
  'qingdao-guide-lost-idcard-2026': '身份证丢失补领指南',
  'qingdao-guide-temp-idcard-2024': '临时居民身份证申领指南',
}

// 项目内政策为单层字段 + 二级标题。只读纯文本，原件保持逐字节一致，便于后端按摘要去重。
export function officialEntry(id, raw) {
  const header = raw.replaceAll('\r\n', '\n').split('---\n', 2)
  if (header[0] || !header[1]) throw new Error('缺少政策元数据 ' + id)
  const meta = Object.fromEntries(header[1].trim().split('\n').map(line => {
    const split = line.indexOf(':')
    return [line.slice(0, split), line.slice(split + 1).trim()]
  }))
  const { authority, title, category, publishedDate, version, sourceUrl, expiresOn } = meta
  if (!Object.hasOwn(officialTitles, id) || id !== meta.logicalPath || meta.sourceType !== 'OFFICIAL_POLICY'
    || meta.regionCodes !== '370200' || !sourceUrl?.startsWith('https://www.qingdao.gov.cn/')
    || !authority || !title || !category || !publishedDate || !version || !sectionsOf(raw).length) {
    throw new Error('请核对青岛官方文件的来源及摘要 ' + id)
  }
  const label = officialTitles[id]
  return {
    id, raw, label, filename: label + '.md', size: new TextEncoder().encode(raw).length,
    authority, title, category, publishedDate, version, sourceUrl, expiresOn,
  }
}

export function sectionsOf(raw) {
  return raw.replaceAll('\r\n', '\n').split(/^## /m).slice(1).map(section => {
    const [title, ...lines] = section.trim().split('\n')
    return { title, text: lines.join('\n').trim() }
  })
}

const statuses = { QUEUED: '等待入库', PARSING: '解析中', INDEXING: '建立索引中', FAILED: '入库失败', READY: '已入库' }

export function entryState(entry, documents) {
  const matches = name => name?.normalize('NFC').toLowerCase() === entry.filename.toLowerCase()
  const existing = documents.find(doc => matches(doc.name) && doc.version)
    || documents.find(doc => matches(doc.name) || matches(doc.pendingName))
  if (!existing) return { selectable: true }
  // 私库只返回名称、大小与状态。同名而内容不明时只允许查看，绝不从目录覆盖或重试换版。
  const conflict = existing.pendingName && existing.version || existing.size !== entry.size
  if (conflict) return { doc: existing, label: '有同名文件' }
  const retry = existing.status === 'FAILED' && !existing.version
  return { doc: existing, label: statuses[existing.status], retry, selectable: retry }
}
