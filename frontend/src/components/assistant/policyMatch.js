// 只评估青岛公开摘编中的三种城镇落户渠道。文字由页面展示，选择仅留在当前浏览器内存中。
const questions = {
  noHome: ['本人及配偶在青岛均无合法产权房屋', '核实本人和配偶在青岛市均无合法产权房屋。无配偶时只核对本人。'],
  registered: ['已办理居住登记', '核实是否已在青岛办理居住登记。'],
  renting: ['在青岛城镇租住且在租赁期内', '核实目前在青岛城镇租房居住，提出申请时租赁合同仍有效。'],
  filed: ['租赁合同已备案', '核实当前住所的租赁合同是否已办理备案。'],
  employed: ['在青岛城镇稳定就业', '核实本人在青岛城镇稳定就业，提出申请时仍在就业期间。'],
  relative: ['近亲属在青岛城镇有合法产权房', '确认拟落户的青岛城镇房屋为近亲属合法取得的产权房。'],
  vacant: ['拟落户房屋未登记户口', '核实该套房屋上是否已有户口登记。'],
  consent: ['产权人已书面同意', '确认产权人已经书面同意在该房屋落户。'],
}

// 将核对项绑定到原条款的句号序号、关系及取值。条款或条件变更须重新核对匹配逻辑。
const noHome = '本人及配偶在青岛均无合法产权住房'
const channels = [
  {
    id: 'rent', section: '第二条第二项 · 租房落户',
    sha256: 'f5319e6ce0ac25e8dda9a5842464d96aa7d6a971ed67818f65af993cf2991ba7',
    bindings: [
      [2, '申请时段', '租赁期内', 'renting'],
      [1, '要求', '租赁合同备案', 'filed'],
      [1, '要求', '居住登记', 'registered'],
      [2, '要求', noHome, 'noHome'],
      [3, '可落入', '城镇近亲属家庭户'],
      [3, '可落入', '租住房屋所在地的城镇社区集体户'],
    ],
  },
  {
    id: 'job', section: '第四条 · 稳定就业落户',
    sha256: 'fcb1e2461fb0de9cd2c0585e77a886a1fbde11fedb643271e340d4f4bcc82646',
    bindings: [
      [1, '要求', '稳定就业', 'employed'],
      [2, '申请时段', '就业期间', 'employed'],
      [1, '要求', '居住登记', 'registered'],
      [2, '要求', noHome, 'noHome'],
      [3, '可落入', '城镇近亲属家庭户'],
      [3, '可落入', '单位集体户'],
      [3, '可落入', '就业地的城镇社区集体户'],
    ],
  },
  {
    id: 'family', section: '第二条第一项 · 近亲属产权房落户',
    sha256: '1885c3ac2f84a20c725eaac1e75dc55c0ccf94df904f26695fcf588081dbe8a4',
    // 近亲属产权房是该条适用前提，不是额外的落户地点关系。
    prerequisite: 'relative',
    bindings: [
      [1, '要求', '拟落户房屋未登记户口', 'vacant'],
      [1, '要求', '产权人书面同意', 'consent'],
      [1, '要求', noHome, 'noHome'],
    ],
  },
]

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function applicable(graph, date) {
  return graph?.logicalPath === 'qingdao-household-reform-2023'
    && graph.sourceVersion === '青政字〔2023〕32号'
    && graph.sourceUrl === 'https://www.qingdao.gov.cn/zwgk/xxgk/bgt/gkml/gwfg/202311/t20231117_7662257.shtml'
    && Array.isArray(graph.regionCodes) && graph.regionCodes.length === 1 && graph.regionCodes[0] === '370200'
    && graph.effectiveDate === '2023-11-07' && isDate(date) && date >= graph.effectiveDate
    && (graph.expiresOn === null || (isDate(graph.expiresOn) && date <= graph.expiresOn))
    && Array.isArray(graph.sections) && graph.sections.length === channels.length
}

const priority = { matched: 0, pending: 1, blocked: 2 }
const confirmed = channel => channel.checks.filter(item => item.state === 'yes').length

export function evaluatePolicy(profile, graph, asOf = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)) {
  if (!applicable(graph, asOf)) return []
  const results = []
  for (const channel of channels) {
    const source = graph.sections.find(row => row?.section === channel.section)
    if (source?.sha256 !== channel.sha256 || !Array.isArray(source.facts)
      || source.facts.length !== channel.bindings.length) return []
    const keys = new Set(channel.prerequisite ? [channel.prerequisite] : [])
    const destinations = []
    for (const [sentence, relation, object, key] of channel.bindings) {
      const fact = source.facts.find(f => f?.sentence === sentence && f.relation === relation && f.object === object)
      if (!fact) return []
      if (fact.relation === '可落入') destinations.push(fact.object)
      else keys.add(key)
    }
    const checks = Array.from(keys, key => {
      const [label, advice] = questions[key]
      const value = profile?.[key]
      const state = value === 'yes' || value === 'no' ? value : 'unknown'
      return { key, label, state, advice }
    })
    const status = checks.some(c => c.state === 'no') ? 'blocked'
      : checks.every(c => c.state === 'yes') ? 'matched' : 'pending'
    results.push({ id: channel.id, section: source.section, title: source.section.split(' · ')[1], status, checks, destinations })
  }
  return results.sort((a, b) => priority[a.status] - priority[b.status] || confirmed(b) - confirmed(a))
}
