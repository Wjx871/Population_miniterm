const names = {
  COORDINATOR: '任务调度', DOCUMENT: '文档理解', EXTRACTOR: '知识抽取',
  RETRIEVER: '知识检索', VERIFIER: '证据核验', ANSWER: '回答生成', MERGE: '结果比对',
}
const states = { BLOCKED: '已拦截', EMPTY: '无结果', FALLBACK: '已回退' }
const counts = ['count', 'elapsedMs', 'startUs', 'endUs', 'proposed', 'invalid', 'duplicate', 'expanded']
const measures = ['scopeCount', 'candidateCount', 'denseCount', 'cachedCount', 'rerankedCount']
const numbers = (obj, keys) => Object.fromEntries(keys.filter(key =>
  Number.isFinite(obj[key]) && obj[key] >= 0).map(key => [key, obj[key]]))

// 仅用于流程说明，对应 private_agents.PLANS。MERGE 表示同一调度器再次比对。
const plans = {
  EXTRACTION: [['COORDINATOR'], ['DOCUMENT'], ['EXTRACTOR', 'VERIFIER'], ['MERGE']],
  QUESTION: [['COORDINATOR'], ['RETRIEVER'], ['VERIFIER'], ['ANSWER']],
}

export function planPhases(plan) {
  const extraction = plan === 'EXTRACTION'
  return (plans[plan] || []).map(phase => phase.map(kind => {
    const model = extraction && ['EXTRACTOR', 'VERIFIER'].includes(kind)
    const node = {
      kind, role: kind === 'MERGE' ? 'COORDINATOR' : kind, name: names[kind], model,
      actor: model ? '模型请求' : kind === 'RETRIEVER' ? '本地 / 可选远程' : '本地程序',
    }
    node.detail = explain(node, extraction)
    return node
  }))
}

// 只在页面内传递执行元数据。原句、问题、关键词改写和分歧明细留在本次答复或文档中。
export function runRecord({ run, retrieval, audit, label }) {
  const steps = run.steps.map(step => ({
    role: step.role, state: step.state, ...numbers(step, counts),
  }))
  const record = {
    label,
    run: { task: run.task || (audit ? 'EXTRACTION' : 'QUESTION'), ...numbers(run, ['elapsedUs', 'elapsedMs']), steps },
  }
  if (retrieval) {
    const { strategy, requested, fallback, reranker } = retrieval
    record.retrieval = { strategy, requested, fallback, reranker, ...numbers(retrieval, measures) }
  }
  if (audit) record.audit = {
    agreed: audit.agreed, added: audit.added, differences: audit.outcomes.length - audit.agreed,
  }
  return record
}

export function elapsed(ms) {
  if (!Number.isFinite(ms)) return '未计时'
  if (ms < 1) return '小于 1 ms'
  return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' 秒'
}

export function microseconds(us) {
  if (us < 1000) return us + ' μs'
  if (us < 1000000) return Number((us / 1000).toFixed(2)) + ' ms'
  return (us / 1000000).toFixed(2) + ' 秒'
}

// 所有阶段必须使用同一时钟。旧版记录仅有持续时长，不能假定并行任务同时开始。
export function timing(phases, run) {
  if (!run) return null
  const steps = phases.flat()
  const exact = Number.isSafeInteger(run.elapsedUs) && run.elapsedUs > 0 && steps.every(s =>
    Number.isSafeInteger(s.startUs) && Number.isSafeInteger(s.endUs) &&
    s.startUs >= 0 && s.endUs >= s.startUs && s.endUs <= run.elapsedUs)
  const scale = exact ? run.elapsedUs : Math.max(1, ...steps.map(s => s.elapsedMs || 0))
  const rows = steps.map(s => {
    const duration = exact ? s.endUs - s.startUs : s.elapsedMs
    return {
      ...s, start: exact ? s.startUs / scale : 0, fraction: (duration || 0) / scale,
      display: exact ? microseconds(duration) : elapsed(duration),
    }
  })
  const pair = phases.find(group => group.length === 2)
  const overlapUs = exact && pair
    ? Math.max(0, Math.min(...pair.map(s => s.endUs)) - Math.max(...pair.map(s => s.startUs))) : 0
  return { rows, exact, overlapUs, end: exact ? microseconds(scale) : elapsed(scale) }
}

function explain(step, extraction, trace, audit) {
  const { kind, count, state } = step
  if (state === 'BLOCKED') return kind === 'COORDINATOR'
    ? '请求超出文档问答范围，已在检索前停止。'
    : '引用与原文不一致，本组依据未用于回答。'
  if (kind === 'COORDINATOR') return extraction
    ? '核对本次授权与模型配置。抽取方和核验方分别读取同一片段，互相看不到对方的结果。'
    : '检查问题范围，排除不可见或不适用的片段。'
  if (kind === 'DOCUMENT') return '检查文档版本、标题和片段边界，只选取本次授权的完整原文。'
  if (step.model) {
    const stats = Number.isFinite(step.proposed)
      ? '返回 ' + step.proposed + ' 条，原文校验过滤 ' + (step.invalid || 0) + ' 条，去重 ' + (step.duplicate || 0) + ' 条。' : ''
    return (kind === 'EXTRACTOR' ? '从事项出发，提取关系、取值与原句。' : '独立阅读原文，从原句反查可直接证明的事项和关系。') + stats
  }
  if (kind === 'MERGE') {
    if (!audit) return '调度器比对事项、关系、取值和完整原句。证据一致的新增关系进入待核对列表，由人工决定是否入图。'
    const diff = audit.differences ?? audit.outcomes.length - audit.agreed
    return '双方一致 ' + audit.agreed + ' 条，分歧 ' + diff + ' 条，新增 ' + audit.added + ' 条待核对。新增关系需人工采纳后才会入图。'
  }
  if (kind === 'RETRIEVER') {
    if (!trace) return '从授权文档中查找段落或图谱路径。经单独确认，可对当前文档的候选片段进行远程向量检索和重排。'
    if (trace.strategy === 'REMOTE') {
      const ranking = trace.rerankedCount ? '重排 ' + trace.rerankedCount + ' 段。' : '采用本地字段排序。'
      return '向量检索 ' + trace.denseCount + ' 段，复用缓存 ' + (trace.cachedCount || 0) + ' 段。' + ranking
    }
    if (trace.fallback) return '远程检索不可用，改用本地增强检索。'
    if (trace.requested === 'REMOTE' && !trace.candidateCount) return '本地初筛没有找到候选，未向远程服务发送数据。'
    return (trace.strategy === 'LEXICAL' ? '按问题原词查找。' : '结合问题表达、标题和关系查找。') +
      (Number.isFinite(trace.candidateCount) ? '初筛得到 ' + trace.candidateCount + ' 段。' : '')
  }
  if (kind === 'VERIFIER') return count === 0
    ? '没有可供核对的证据。' : '依据可见原文逐条核对来源、版本、引用位置和涉及的图谱关系。'
  if (kind === 'ANSWER') return count === 0
    ? '缺少可采用的完整依据，未给出确定结论。' : '根据通过核验的原句和出处组织回答。依据不足时提示补充信息。'
}

export function runPhases(run, trace = {}, audit) {
  const extraction = run.task === 'EXTRACTION' || !!audit
  const phases = []
  let readers
  for (const step of run.steps) {
    const parallel = extraction && ['EXTRACTOR', 'VERIFIER'].includes(step.role)
    // 同一个调度器在双读完成后再次运行，负责合并结果。
    const kind = extraction && step.role === 'COORDINATOR' && readers ? 'MERGE' : step.role
    const remote = kind === 'RETRIEVER' && trace.strategy === 'REMOTE'
    const node = {
      ...step, kind, name: names[kind], model: parallel,
      actor: parallel ? '模型请求' : remote ? '远程语义' : '本地程序',
    }
    const unit = kind === 'ANSWER' ? '处引用' : kind === 'MERGE' ? '条一致' :
      kind === 'COORDINATOR' && extraction ? '个任务' :
        ['COORDINATOR', 'DOCUMENT'].includes(kind) ? '段' : '条'
    node.outcome = kind === 'MERGE' ? step.count + ' ' + unit : states[step.state] || step.count + ' ' + unit
    node.detail = explain(node, extraction, trace, audit)
    if (parallel) {
      if (!readers) {
        readers = []
        phases.push(readers)
      }
      // 后端按完成时间返回两个独立请求。布局顺序固定，不代表串行执行。
      if (kind === 'EXTRACTOR') readers.unshift(node)
      else readers.push(node)
    } else {
      phases.push([node])
    }
  }
  return phases
}
