/**
 * Structured DOM rendering helpers for the P2-D.4 Face Auth Development Test Console.
 * Uses textContent-only DOM construction (no unsafe innerHTML) and strict allowlist display.
 */

import {
  DIAGNOSTIC_RULE_VERSIONS, GATE_KEYS, IDENTITY_TEST_TYPES, LEGACY_DIAGNOSTIC_RULE, PAD_MODEL_STATUSES,
  SAMPLE_CATEGORIES, TEST_TYPES, expectedFramesForTestType, usesPoseDiagnostics,
} from './diag-stats.mjs';

const GATE_LABELS = Object.freeze({
  quality: '质量检查',
  directionAndAction: '方向与主动动作',
  continuity: '身份与几何连续性',
  passivePad: '被动活体检测',
  alignmentAndEmbedding: '对齐与特征检查',
});

const ACTION_LABELS = Object.freeze({
  TURN_LEFT: '向左转头（左肩）',
  TURN_RIGHT: '向右转头（右肩）',
  NONE: '保持正脸（无转头动作）',
});

const MODULE_LABELS = Object.freeze({
  A_POSE_CAPTURE: 'A. 姿态与采集',
  B_LIVENESS: 'B. 活体检测',
  C_ENROLL_VERIFY: 'C. 登记与核验',
  D_FULL_AUTH_FLOW: 'D. 业务链路',
});

const TEST_LABELS = Object.freeze({
  A_POSE_CAPTURE: 'A 姿态与采集',
  B1_FULL_LIVENESS: 'B1 完整活体',
  B2_PASSIVE_PAD_ONLY: 'B2 仅被动活体',
  B3_ACTIVE_CONTINUITY: 'B3 主动动作与连续性',
  C1_TEMPORARY_ENROLL: 'C1 临时登记',
  C2_IDENTITY_VERIFY: 'C2 1:1 身份核验',
});

const SAMPLE_LABELS = Object.freeze({
  SYNTHETIC_FIXTURE: '合成样本',
  LIVE_HUMAN: '本人真人样本',
  APPROVED_NON_LIVE_SAMPLE: '已批准非活体样本',
});

const SCOPE_NOTES = Object.freeze({
  B1_FULL_LIVENESS: '覆盖完整活体推理诊断，结果不用于生产认证。',
  B2_PASSIVE_PAD_ONLY: '仅检查质量和被动活体。未执行主动动作、连续性与特征提取；专项通过不等于通过完整活体或业务认证。',
  B3_ACTIVE_CONTINUITY: '仅检查质量、主动动作与连续性。未执行被动 PAD 与最终特征验收；专项通过不等于通过完整活体或业务认证。',
  C1_TEMPORARY_ENROLL: '通过完整活体门禁后仅在当前隔离进程内存登记临时模板，登记成功不绑定正式账号。',
  C2_IDENTITY_VERIFY: '通过完整活体门禁后才可与当前临时模板执行 1:1 比较。MATCH ≠ 正式登录；门禁拒绝时不执行身份比较。',
});

const SKIPPED_GATES = Object.freeze({
  B2_PASSIVE_PAD_ONLY: ['directionAndAction', 'continuity', 'alignmentAndEmbedding'],
  B3_ACTIVE_CONTINUITY: ['passivePad', 'alignmentAndEmbedding'],
});

const COMPARISON_AXES = Object.freeze([
  ['faceCount', '脸数'],
  ['stageClass', '阶段类别'],
  ['directionSign', '方向符号'],
]);

const RESULT_BADGE = Object.freeze({
  PASS: { text: 'PASS 通过', cls: 'badge badge-pass' },
  REJECT: { text: 'REJECT 拒绝', cls: 'badge badge-reject' },
  ABORTED: { text: 'ABORTED 中止', cls: 'badge badge-aborted' },
  INTERRUPTED: { text: 'INTERRUPTED 中断', cls: 'badge badge-interrupted' },
  UNKNOWN_RESULT: { text: 'UNKNOWN_RESULT 未确认', cls: 'badge badge-unknown' },
});

const STOP_SOURCE_LABELS = Object.freeze({
  OPERATOR: '人工操作',
  CLIENT_AUTOMATIC: '客户端自动检测',
  BRIDGE: '本地 Bridge',
  UPSTREAM: '诊断服务端',
  SECURITY: '安全边界策略',
});

export const PLACEHOLDER_MODULES = Object.freeze({
  B_LIVENESS: {
    title: '模块 B：主动与被动活体检测',
    badgeText: '当前模式不可用',
    statusText: 'PREREGISTERED 模式仅开放模块 A；模块 B 专项只在 EXPLORATORY 模式下运行。',
    scope: '本页只读。正式预注册的采集顺序、门禁、回执和验收统计继续由模块 A 独立处理。',
  },
  C_ENROLL_VERIFY: {
    title: '模块 C：人脸登记与 1:1 身份核验',
    badgeText: '仅自由调试',
    statusText: 'PREREGISTERED 模式仅开放模块 A；临时登记与身份核验只在 EXPLORATORY 模式下运行。',
    scope: '本页只读。临时模板、身份核验和清除记录不会进入正式预注册验收。',
  },
  D_FULL_AUTH_FLOW: {
    title: '模块 D：完整认证业务链路测试',
    statusText: '待开发（本轮不启动 Java / MySQL 或业务联调）',
    scope: '仅连接明确授权的隔离测试环境，覆盖冻结契约 FAPI-01～FAPI-07 完整认证链路验证，严禁接入真实人口库。',
    plannedItems: [
      'FAPI-01 本人绑定状态 / FAPI-02 密码复验 / FAPI-03 登记 / FAPI-04 更新 / FAPI-05 撤销',
      'FAPI-06 公开防枚举登录挑战 / FAPI-07 1:1 人脸登录与统一 JWT 签发',
      'AES-256-GCM 模板加密存储、一次性挑战消耗与 RBAC 会话状态核验',
      '密码登录回退独立性、推理服务故障隔离与全链路脱敏审计验证',
    ],
    extensionPoints: [
      '在隔离 Bridge 增加受控业务代理配置（仅指向授权测试后端），严格隔离生产域名',
      '复用公共采集与编码模块对接 FAPI-03/04/07 multipart 提交与局部 401 处理',
      '记录脱敏业务链路步骤状态与审计追踪 ID，不向浏览器持久化 JWT 或凭据',
    ],
  },
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

const VERSION_FIELDS = Object.freeze([
  ['modelVersion', '模型响应版本'],
  ['modelBundleVersion', '运行模型包版本'],
  ['preprocessVersion', '预处理版本'],
  ['policyVersion', '策略版本'],
]);

function renderKeyValues(items) {
  const grid = el('div', 'kv-grid');
  for (const [label, value] of items) {
    const box = el('div', 'kv-item');
    box.append(el('span', 'kv-label', label), el('span', 'kv-value', value ?? '—'));
    grid.append(box);
  }
  return grid;
}

function renderVersions(trial) {
  const section = el('section', 'result-versions');
  const rule = DIAGNOSTIC_RULE_VERSIONS.includes(trial.diagnosticRuleVersion)
    ? trial.diagnosticRuleVersion : LEGACY_DIAGNOSTIC_RULE;
  section.append(el('h3', null, '试次版本'),
    renderKeyValues([
      ['工作台诊断规则 · diagnosticRuleVersion', rule],
      ...VERSION_FIELDS.map(([field, label]) => [`${label} · ${field}`, trial.versions?.[field]]),
    ]));
  return section;
}

export function renderIdentityTemplate(statusNode, metadataNode, template, pending, unavailable) {
  const status = pending ? 'CHECKING' : unavailable ? 'SERVICE_UNAVAILABLE' : (template?.status ?? 'NOT_CHECKED');
  statusNode.dataset.status = status;
  statusNode.className = `badge ${status === 'TEMPLATE_ACTIVE' ? 'badge-pass' : status === 'TEMPLATE_EXPIRED' ? 'badge-reject' : 'badge-neutral'}`;
  statusNode.textContent = ({
    TEMPLATE_ACTIVE: '有效模板', TEMPLATE_EXPIRED: '模板已过期', NO_TEMPLATE: '无临时模板',
    CHECKING: '正在查询或清除', SERVICE_UNAVAILABLE: '模板状态暂不可用', NOT_CHECKED: '尚未查询',
  })[status] ?? '模板状态暂不可用';
  metadataNode.replaceChildren();
  metadataNode.hidden = status !== 'TEMPLATE_ACTIVE';
  if (metadataNode.hidden) return;
  const grid = renderKeyValues([
    ['不透明临时 ID', template.templateId], ['样本模式', template.sampleMode],
    ['创建时间 (UTC)', template.createdAtUtc], ['过期时间 (UTC)', template.expiresAtUtc],
    ['查询时剩余有效期', Number.isFinite(template.remainingTtlSec) ? `${template.remainingTtlSec} 秒` : '—'],
    ...VERSION_FIELDS.map(([field, label]) => [`${label} · ${field}`, template.versions?.[field]]),
  ]);
  metadataNode.replaceChildren(...grid.children);
}

export function formatMs(value) {
  return Number.isFinite(value) ? `${Math.round(value)} ms` : '—';
}

export function formatRatio(numerator, denominator) {
  if (!denominator) return '— (0 / 0)';
  return `${((numerator / denominator) * 100).toFixed(1)}% (${numerator} / ${denominator})`;
}

export function formatAction(action) {
  return ACTION_LABELS[action] ?? action ?? '—';
}

export function renderResultBadge(node, overallResult) {
  const spec = RESULT_BADGE[overallResult] ?? { text: '尚未运行', cls: 'badge badge-neutral' };
  node.className = spec.cls;
  node.textContent = spec.text;
}

export function formatDiagnosticFailure(trial) {
  if (trial.outcome === 'SAME_FRAME_DISAGREEMENT') {
    return '失败类别：SAME_FRAME_DISAGREEMENT（工作台同帧对照未通过；推理门禁结果见下方）';
  }
  return `失败类别：${trial.failureCategory ?? '—'}`;
}

function renderLivenessDetails(trial, latest) {
  const frag = document.createDocumentFragment();
  const scope = el('p', 'diagnostic-scope', `${trial.resultScope} · ${SCOPE_NOTES[trial.testType]}`);
  scope.dataset.scope = trial.resultScope;
  if (latest) scope.id = 'result-scope';
  const sample = el('p', 'sample-notice', trial.sampleCategory === 'SYNTHETIC_FIXTURE'
    ? 'SYNTHETIC_FIXTURE · 合成数据只用于验证流程，不构成真人或非活体拒绝证据。'
    : `${trial.sampleCategory} · ${SAMPLE_LABELS[trial.sampleCategory]}（仅统计分类，不代表运行授权）`);
  if (latest) sample.id = 'result-sample-category';
  sample.dataset.category = trial.sampleCategory;
  frag.append(scope, sample);
  return frag;
}

function renderBackendOutcome(trial, testType) {
  const result = el('div', 'kv-grid backend-outcome');
  const passed = trial.fullLivenessChainCompleted === true
    || (['A_POSE_CAPTURE', 'B1_FULL_LIVENESS'].includes(testType)
      && GATE_KEYS.every((key) => trial.gates?.[key] === 'PASS'));
  const outcome = ['PASS', 'REJECT', 'NOT_RUN'].includes(trial.backendGateOutcome) ? trial.backendGateOutcome
    : passed ? 'PASS'
      : Object.values(trial.gates ?? {}).includes('FAIL') ? 'REJECT' : 'NOT_RUN';
  result.dataset.gateOutcome = outcome;
  result.dataset.fullLiveness = passed && outcome === 'PASS' ? 'COMPLETED'
    : SKIPPED_GATES[testType] ? 'NOT_APPLICABLE' : outcome === 'NOT_RUN' ? 'NOT_CONFIRMED' : 'NOT_COMPLETED';
  result.append(...renderKeyValues([
    ['后端推理门禁', outcome === 'NOT_RUN' ? 'NOT_RUN · 无确认结果' : outcome],
    ['后端完整活体链', ({
      COMPLETED: '已完成', NOT_APPLICABLE: '本专项不执行完整链路', NOT_CONFIRMED: '未确认', NOT_COMPLETED: '未完成',
    })[result.dataset.fullLiveness]],
  ]).children);
  return result;
}

function renderComparison(trial, testType) {
  const section = el('section', 'comparison-section');
  const grid = el('div', 'kv-grid comparison-grid');
  const warningOnly = usesPoseDiagnostics(trial.diagnosticRuleVersion, testType);
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  section.append(el('h3', null, '工作台同帧对照'));
  for (const [field, label] of COMPARISON_AXES) {
    const isPose = field !== 'faceCount';
    const warn = isPose && warningOnly;
    const notApplicable = isPose && padOnly;
    const { match = 0, mismatch = 0 } = trial.comparison?.[field] ?? {};
    const expected = expectedFramesForTestType(testType);
    const notCompared = trial.comparison?.[field]?.notCompared ?? expected;
    const diagnosticStatus = trial.poseDiagnostic?.[`${field}Status`];
    const status = notApplicable ? 'NOT_APPLICABLE'
      : warn ? (diagnosticStatus === 'WARNING' || diagnosticStatus === 'MATCH' ? diagnosticStatus : 'NOT_COMPARED')
        : mismatch > 0 ? 'BLOCK' : notCompared > 0 ? 'NOT_COMPARED' : 'MATCH';
    const statusText = ({
      NOT_APPLICABLE: '本专项不对照', NOT_COMPARED: '未完成对照',
      WARNING: '不一致 · 仅告警', BLOCK: '不一致 · 阻断条件', MATCH: '一致',
    })[status];
    const box = el('div', 'kv-item');
    box.dataset.axis = field;
    box.dataset.status = status;
    box.append(
      el('span', 'kv-label', `${label}${notApplicable ? '' : warn ? '（仅告警）' : '（必需一致）'}`),
      el('span', 'kv-value', statusText),
    );
    if (!notApplicable) box.append(el('span', 'kv-label', `一致 ${match}/${expected} · 不一致 ${mismatch} · 未对照 ${notCompared}`));
    grid.append(box);
  }
  section.append(grid);
  return section;
}

function renderIdentityOutcome(trial, latest) {
  const result = el('div', 'identity-outcome-grid');
  const outcome = trial.identityOutcome ?? 'UNKNOWN_RESULT';
  const comparison = trial.identityComparisonStatus === 'RAN' ? 'RAN' : 'NOT_RUN';
  const outcomeNode = el('strong', null, outcome);
  const comparisonNode = el('strong', null, comparison);
  result.dataset.identityOutcome = outcome;
  result.dataset.comparisonStatus = comparison;
  if (latest) {
    outcomeNode.id = 'identity-outcome';
    comparisonNode.id = 'identity-comparison-status';
  }
  const identity = el('p', 'diagnostic-scope', '身份结果：');
  identity.append(outcomeNode);
  const ran = el('p', 'diagnostic-scope', '身份比较：');
  ran.append(comparisonNode);
  if (comparison === 'NOT_RUN') ran.append(' · 未执行 1:1 比较');
  result.append(identity, ran);
  if (trial.templateId) result.append(el('p', 'failure-note', `不透明临时 ID：${trial.templateId}`));
  return result;
}

function renderPadModels(trial, latest) {
  const detail = trial.passivePadDetail;
  const panel = el('div', 'pad-model-summary');
  if (latest) panel.id = 'pad-model-summary';
  panel.append(el('h3', null, '被动活体分项（状态 / 通过帧数）'));
  const list = el('dl', 'pad-model-grid');
  for (const [label, status, passed, evaluated] of [
    ['融合结论', detail?.fusionStatus, trial.passivePassedCount, detail?.evaluatedCount ?? trial.passiveEvaluatedCount],
    ['MiniFASNet V1SE', detail?.v1seStatus, detail?.v1sePassedCount, detail?.evaluatedCount],
    ['MiniFASNet V2', detail?.v2Status, detail?.v2PassedCount, detail?.evaluatedCount],
  ]) {
    const safeStatus = PAD_MODEL_STATUSES.includes(status) ? status : 'NOT_RUN';
    const count = Number.isInteger(passed) && Number.isInteger(evaluated) ? `${passed} / ${evaluated}` : '—';
    const box = el('div', 'kv-item');
    box.dataset.status = safeStatus;
    box.append(el('dt', 'kv-label', label), el('dd', 'kv-value', `${safeStatus} · ${count}`));
    list.append(box);
  }
  panel.append(list);
  return panel;
}

function buildTrialDetailFragment(trial, latest = false) {
  const frag = document.createDocumentFragment();
  const testType = trial.testType ?? 'A_POSE_CAPTURE';
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  if (SCOPE_NOTES[testType]) frag.append(renderLivenessDetails(trial, latest));
  if (SCOPE_NOTES[testType] || trial.outcome === 'SAME_FRAME_DISAGREEMENT') {
    const failure = el('p', 'failure-note', formatDiagnosticFailure(trial));
    if (latest) failure.id = 'result-failure-category';
    frag.append(failure);
  }
  const identityTrial = IDENTITY_TEST_TYPES.includes(testType);
  if (identityTrial) frag.append(renderIdentityOutcome(trial, latest));
  frag.append(renderVersions(trial), renderBackendOutcome(trial, testType), renderComparison(trial, testType));

  const kvGrid = el('div', 'kv-grid');
  const stopText = trial.stopReason
    ? `${trial.stopReason}${trial.stopSource ? ` (${STOP_SOURCE_LABELS[trial.stopSource] ?? trial.stopSource})` : ''}${trial.stopPhase ? ` @ ${trial.stopPhase}` : ''}`
    : '无';

  const items = [
    ['试次编号', trial.number ? `#${trial.number}` : '—'],
    ['动作方向', formatAction(trial.physicalAction)],
    ['实际采集 / 有效帧', `${trial.frameCount ?? '—'} / ${trial.validFrameCount ?? '—'}`],
    ['HTTP 状态 / 错误类别', `${trial.httpStatus ?? '—'} / ${trial.publicErrorCode ?? '无'}`],
    ['停止原因与来源', stopText],
    ['本地采集耗时', formatMs(trial.captureDurationMs)],
    ['编码后复核耗时', formatMs(trial.reviewDurationMs)],
    ['诊断往返耗时（Bridge RTT）', formatMs(trial.transportDurationMs)],
    ['服务端纯推理耗时', '未独立提供（不以 RTT 冒充）'],
  ];
  for (const [label, value] of items) {
    const box = el('div', 'kv-item');
    box.append(el('span', 'kv-label', label), el('span', 'kv-value', value));
    kvGrid.append(box);
  }
  frag.append(kvGrid);

  const gatesGrid = el('div', 'gates-grid');
  for (const key of GATE_KEYS) {
    const status = trial.gates?.[key] ?? 'NOT_RUN';
    const cardCls = status === 'PASS' ? 'gate-card gate-pass'
      : status === 'FAIL' ? 'gate-card gate-fail' : 'gate-card';
    const card = el('div', cardCls);
    card.dataset.gate = key;
    card.dataset.status = status;
    const statusText = status !== 'NOT_RUN' ? status : SKIPPED_GATES[testType]?.includes(key)
      ? 'NOT_RUN · 本专项未执行' : 'NOT_RUN · 未执行';
    card.append(
      el('span', 'gate-title', GATE_LABELS[key] ?? key),
      el('span', 'gate-status', statusText),
    );
    gatesGrid.append(card);
  }
  frag.append(gatesGrid);
  if (testType === 'B1_FULL_LIVENESS' || padOnly || identityTrial) frag.append(renderPadModels(trial, latest));

  frag.append(el(
    'p',
    'timing-note',
    '说明：采集耗时、编码后同帧复核耗时与 Bridge 诊断往返耗时分开计量；服务端未返回独立模型推理耗时，此处不将 HTTP RTT 标记为纯推理耗时。',
  ));
  return frag;
}

export function renderResultCard(container, badgeNode, trial) {
  container.replaceChildren();
  if (!trial) {
    renderResultBadge(badgeNode, null);
    container.append(el('p', 'empty-state', '完成一次试次后，这里将展示总体结论、五项推理子门禁、同帧一致计数及分阶段耗时。'));
    return;
  }
  renderResultBadge(badgeNode, trial.overallResult);
  container.append(buildTrialDetailFragment(trial, true));
}

function renderStatsBreakdown(title, label, rows) {
  const section = el('section', 'stats-breakdown');
  section.append(el('h3', null, title));
  const table = el('table', 'direction-stats-table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const text of [label, '总试次', 'PASS / REJECT', '已判定通过率']) hr.append(el('th', null, text));
  thead.append(hr);
  const tbody = document.createElement('tbody');
  for (const [name, bucket, subRow] of rows) {
    const row = el('tr', subRow ? 'stats-subrow' : null);
    row.append(
      el('td', null, name),
      el('td', null, bucket?.totalTrials ?? 0),
      el('td', null, `${bucket?.passCount ?? 0} / ${bucket?.rejectCount ?? 0}`),
      el('td', null, bucket?.mixedTestTypes || bucket?.mixedSampleCategories || bucket?.mixedDiagnosticRuleVersions
        ? '分组查看' : formatRatio(bucket?.passCount ?? 0, bucket?.decidedTrials ?? 0)),
    );
    tbody.append(row);
  }
  table.append(thead, tbody);
  section.append(table);
  return section;
}

function renderDiagnosticCounts(stats) {
  const section = el('section', 'stats-breakdown');
  section.id = 'stats-diagnostic-counts';
  section.append(el('h3', null, '诊断类别（按试次计）'));
  const grid = el('div', 'kv-grid');
  for (const [key, label] of [
    ['poseDiagnosticWarningCount', '姿态告警'],
    ['stageClassDisagreementCount', '阶段类别告警'],
    ['directionSignDisagreementCount', '方向符号告警'],
    ['sameFrameDisagreementCount', '同帧阻断'],
    ['gateFailedCount', '后端门禁失败'],
    ['identityNoMatchCount', '身份不匹配 · NO_MATCH'],
    ['protocolErrorCount', '协议异常'],
    ['upstreamUnavailableCount', '上游不可用'],
    ['unresolvedUnknownResultCount', '真实未确认结果'],
  ]) {
    const box = el('div', 'kv-item');
    box.dataset.metric = key;
    box.append(el('span', 'kv-label', label), el('span', 'kv-value', stats[key] ?? 0));
    grid.append(box);
  }
  section.append(grid);
  return section;
}

export function renderStatsCard(container, stats, includeBreakdown = false) {
  container.replaceChildren();
  if (!stats) {
    container.append(el('p', 'empty-state', '暂无统计数据。'));
    return;
  }
  const metrics = el('div', 'stats-metrics');
  const metricItems = [
    ['总试次', stats.totalTrials],
    ['已提交', stats.submittedTrials],
    ['已判定', stats.decidedTrials],
    ['PASS', stats.passCount],
    ['REJECT', stats.rejectCount],
    ['中止', stats.abortedCount],
    ['未确认', stats.unconfirmedCount],
    ['平均 RTT', formatMs(stats.avgTransportDurationMs)],
  ];
  for (const [label, val] of metricItems) {
    const box = el('div', 'metric-box');
    box.append(el('span', 'metric-num', val), el('span', 'metric-label', label));
    metrics.append(box);
  }
  container.append(metrics);

  const ratios = el('div', 'ratio-list');
  if (stats.mixedTestTypes || stats.mixedSampleCategories || stats.mixedDiagnosticRuleVersions) {
    const groups = [
      stats.mixedTestTypes ? '专项' : null,
      stats.mixedSampleCategories ? '样本类别' : null,
      stats.mixedDiagnosticRuleVersions ? '诊断规则版本' : null,
    ].filter(Boolean).join('、');
    const mixed = el('p', 'stats-disclaimer', `包含不同${groups}，不计算混合通过率；请分组查看。`);
    mixed.id = 'stats-mixed-scopes';
    container.append(mixed);
  } else if (!stats.identityStats?.enrollTotal && !stats.identityStats?.verifyTotal) {
    const decidedBox = el('div', 'kv-item');
    decidedBox.append(
      el('span', 'kv-label', '已判定试次通过率 = PASS / (PASS + REJECT)'),
      el('span', 'kv-value', formatRatio(stats.passCount, stats.decidedTrials)),
    );
    const overallBox = el('div', 'kv-item');
    overallBox.append(
      el('span', 'kv-label', '全试次成功比例 = PASS / 总试次'),
      el('span', 'kv-value', formatRatio(stats.passCount, stats.totalTrials)),
    );
    ratios.append(decidedBox, overallBox);
  }
  const medianBox = el('div', 'kv-item');
  medianBox.append(
    el('span', 'kv-label', '中位诊断往返耗时（RTT）'),
    el('span', 'kv-value', formatMs(stats.medianTransportDurationMs)),
  );
  const sampleBox = el('div', 'kv-item');
  sampleBox.append(
    el('span', 'kv-label', '有效 RTT 样本数'),
    el('span', 'kv-value', String(stats.durationSampleCount ?? 0)),
  );
  ratios.append(medianBox, sampleBox);
  container.append(ratios);

  const table = el('table', 'direction-stats-table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['方向', '总试次', 'PASS', 'REJECT', '中止', '未确认']) hr.append(el('th', null, h));
  thead.append(hr);
  const tbody = document.createElement('tbody');
  const directions = (stats.byAction?.NONE?.totalTrials ?? 0) > 0 ? ['TURN_LEFT', 'TURN_RIGHT', 'NONE'] : ['TURN_LEFT', 'TURN_RIGHT'];
  for (const action of directions) {
    const bucket = stats.byAction?.[action];
    const tr = document.createElement('tr');
    tr.append(
      el('td', null, action === 'TURN_LEFT' ? '左转' : action === 'TURN_RIGHT' ? '右转' : '正脸'),
      el('td', null, bucket?.totalTrials ?? 0),
      el('td', null, bucket?.passCount ?? 0),
      el('td', null, bucket?.rejectCount ?? 0),
      el('td', null, bucket?.abortedCount ?? 0),
      el('td', null, bucket?.unconfirmedCount ?? 0),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  container.append(table);

  if (includeBreakdown) {
    container.append(renderDiagnosticCounts(stats));
    const testRows = TEST_TYPES.filter((type) => !IDENTITY_TEST_TYPES.includes(type)).flatMap((type) => {
      const bucket = stats.byTestType?.[type];
      return [[TEST_LABELS[type], bucket], ...(bucket?.mixedDiagnosticRuleVersions
        ? Object.entries(bucket.byDiagnosticRuleVersion ?? {}).map(([version, group]) => [version, group, true]) : []),
      ...(bucket?.mixedSampleCategories
        ? SAMPLE_CATEGORIES.filter((cat) => bucket.bySampleCategory?.[cat]?.totalTrials)
          .map((cat) => [SAMPLE_LABELS[cat], bucket.bySampleCategory[cat], true]) : [])];
    });
    const byType = renderStatsBreakdown('按专项统计', '专项', testRows);
    byType.id = 'stats-by-test-type';
    const bySample = renderStatsBreakdown('按样本类别统计', '类别',
      SAMPLE_CATEGORIES.map((category) => [SAMPLE_LABELS[category], stats.bySampleCategory?.[category]]));
    bySample.id = 'stats-by-sample-category';
    container.append(byType, bySample);
    const versionRows = Object.entries(stats.byDiagnosticRuleVersion ?? {});
    if (versionRows.length) {
      const byVersion = renderStatsBreakdown('按诊断规则版本统计', 'diagnosticRuleVersion', versionRows);
      byVersion.id = 'stats-by-diagnostic-rule';
      container.append(byVersion);
    }
    if (stats.identityStats) container.append(renderIdentityStats(stats.identityStats, stats.mixedDiagnosticRuleVersions));
  }

  container.append(el(
    'p',
    'stats-disclaimer',
    stats.disclaimer ?? '开发调试统计仅供工程排障，不代表模型真实准确率、FAR、FRR 或正式独立评测指标。',
  ));
}

function renderIdentityStats(stats, mixedVersions) {
  const section = el('section', 'stats-breakdown');
  section.id = 'stats-identity';
  section.append(el('h3', null, '模块 C · 临时登记与 1:1 核验统计'));
  section.append(renderKeyValues([
    ['登记总数 / 成功', `${stats.enrollTotal} / ${stats.enrollSuccessCount}`],
    ['登记门禁拒绝 / 其他未成功', `${stats.enrollLivenessRejectedCount} / ${stats.enrollOtherFailCount}`],
    ['核验总数 / 已比较', `${stats.verifyTotal} / ${stats.verifyComparedCount}`],
    ['匹配 / 不匹配', `${stats.matchCount} / ${stats.noMatchCount}`],
    ['匹配比例（仅已比较）', mixedVersions ? '诊断规则版本混合，不计算'
      : stats.verifyMatchRate == null && stats.verifyComparedCount > 0
        ? '样本类别混合，不计算' : formatRatio(stats.matchCount, stats.verifyComparedCount)],
    ['未执行比较', stats.verifyNotRunCount],
    ['门禁拒绝 / 无模板 / 已过期 / 版本不一致',
      [stats.livenessRejectedCount, stats.noTemplateCount, stats.templateExpiredCount, stats.versionMismatchCount].join(' / ')],
    ['中止 / 中断 / 未确认 / 服务不可用',
      [stats.abortedCount, stats.interruptedCount, stats.unknownResultCount, stats.serviceUnavailableCount].join(' / ')],
    ['模板清除记录', stats.templateClearCount],
  ]));
  return section;
}

export function filterHistoryTrials(trials, filter) {
  if (!Array.isArray(trials)) return [];
  if (filter === 'TURN_LEFT' || filter === 'TURN_RIGHT') return trials.filter((t) => t.physicalAction === filter);
  if (filter === 'PASS' || filter === 'REJECT') return trials.filter((t) => t.overallResult === filter);
  if (filter === 'UNFINISHED') {
    return trials.filter((t) => ['ABORTED', 'INTERRUPTED', 'UNKNOWN_RESULT'].includes(t.overallResult));
  }
  return trials;
}

export function renderHistoryTable(tbody, detailBox, trials, filter, selectedKey, onSelect, testFilter = 'ALL', identityFilter = 'ALL') {
  tbody.replaceChildren();
  const visible = filterHistoryTrials(trials, filter).filter((trial) =>
    (testFilter === 'ALL' || (trial.testType ?? 'A_POSE_CAPTURE') === testFilter)
    && (identityFilter === 'ALL' || trial.identityOutcome === identityFilter));
  if (!visible.length) {
    const tr = document.createElement('tr');
    const td = el('td', 'empty-cell', trials.length ? '当前筛选条件下无匹配试次。' : '本次会话尚无试次记录。');
    td.colSpan = 11;
    tr.append(td);
    tbody.append(tr);
    detailBox.hidden = true;
    detailBox.replaceChildren();
    return;
  }

  let selectedTrial = null;
  for (const trial of [...visible].reverse()) {
    const rowKey = trial.trialId ?? String(trial.number);
    const tr = el('tr', `history-row${selectedKey === rowKey ? ' is-selected' : ''}`);
    tr.dataset.trialKey = rowKey;
    tr.dataset.testType = trial.testType ?? 'A_POSE_CAPTURE';
    tr.dataset.sampleCategory = trial.sampleCategory ?? 'SYNTHETIC_FIXTURE';
    tr.onclick = () => onSelect(rowKey);

    const badgeSpec = RESULT_BADGE[trial.overallResult] ?? { text: trial.overallResult ?? '—', cls: 'badge badge-neutral' };
    const badgeCell = document.createElement('td');
    badgeCell.append(el('span', badgeSpec.cls, badgeSpec.text));
    if (trial.identityOutcome) {
      tr.dataset.identityOutcome = trial.identityOutcome;
      badgeCell.append(el('span', 'identity-history-outcome', trial.identityOutcome));
    }
    if (trial.poseDiagnostic?.hasWarning) {
      badgeCell.append(el('span', 'identity-history-outcome', '姿态告警'));
    }

    const category = trial.overallResult === 'PASS' ? '—' : (
      trial.failureCategory && trial.failureCategory !== 'NONE' ? trial.failureCategory
        : (trial.publicErrorCode ?? trial.stopReason ?? trial.outcome ?? '—')
    );

    tr.append(
      el('td', null, `#${trial.number ?? '?'}`),
      el('td', null, trial.timeUtc ? trial.timeUtc.slice(11, 19) : '—'),
      el('td', null, MODULE_LABELS[trial.module] ?? trial.module ?? 'A. 姿态与采集'),
      el('td', null, TEST_LABELS[tr.dataset.testType] ?? '—'),
      el('td', null, SAMPLE_LABELS[tr.dataset.sampleCategory] ?? '—'),
      el('td', null, trial.physicalAction === 'TURN_LEFT' ? '左转' : trial.physicalAction === 'TURN_RIGHT' ? '右转'
        : trial.physicalAction === 'NONE' ? '正脸' : '—'),
      badgeCell,
      el('td', null, category),
      el('td', null, formatMs(trial.captureDurationMs)),
      el('td', null, formatMs(trial.transportDurationMs)),
      el('td', null, trial.validFrameCount !== null && trial.validFrameCount !== undefined
        ? `${trial.validFrameCount} / ${trial.frameCount ?? expectedFramesForTestType(trial.testType)}` : '—'),
    );
    tbody.append(tr);
    if (selectedKey === rowKey) selectedTrial = trial;
  }

  if (selectedTrial) {
    detailBox.hidden = false;
    detailBox.replaceChildren();
    const header = el('div', 'panel-header');
    header.append(el('h3', null, `历史试次 #${selectedTrial.number} 脱敏详情`));
    const closeBtn = el('button', 'btn btn-secondary btn-xs', '关闭详情');
    closeBtn.type = 'button';
    closeBtn.onclick = () => onSelect(null);
    header.append(closeBtn);
    detailBox.append(header, buildTrialDetailFragment(selectedTrial));
  } else {
    detailBox.hidden = true;
    detailBox.replaceChildren();
  }
}

export function renderTemplateEvents(container, events) {
  container.hidden = events.length === 0;
  container.replaceChildren();
  if (container.hidden) return;
  const details = el('details', 'details-drawer');
  details.append(el('summary', null, `模板清除记录（${events.length}）`));
  const list = el('ul', 'template-events-list');
  for (const event of [...events].reverse()) {
    list.append(el('li', null, `${event.timeUtc ?? '—'} · TEMPLATE_CLEARED${event.reason ? ` · ${event.reason}` : ''}`));
  }
  details.append(list);
  container.append(details);
}

export function renderPlaceholderModule(container, moduleKey) {
  container.replaceChildren();
  const spec = PLACEHOLDER_MODULES[moduleKey];
  if (!spec) return;
  const card = el('div', 'placeholder-card');
  const header = el('div', 'placeholder-header');
  header.append(el('h2', null, spec.title), el('span', 'badge badge-neutral', spec.badgeText ?? '待开发'));
  card.append(header);
  card.append(el('p', 'placeholder-banner', spec.statusText));
  card.append(el('p', 'empty-state', spec.scope));

  if (!spec.plannedItems || !spec.extensionPoints) {
    container.append(card);
    return;
  }

  const grid = el('div', 'placeholder-grid');
  const planBlock = el('div', 'placeholder-block');
  planBlock.append(el('h3', null, '规划验证能力（未上线，不提供虚假操作）'));
  const planList = document.createElement('ul');
  for (const item of spec.plannedItems) planList.append(el('li', null, item));
  planBlock.append(planList);

  const extBlock = el('div', 'placeholder-block');
  extBlock.append(el('h3', null, '后续接入最小扩展点'));
  const extList = document.createElement('ul');
  for (const item of spec.extensionPoints) extList.append(el('li', null, item));
  extBlock.append(extList);

  grid.append(planBlock, extBlock);
  card.append(grid);
  container.append(card);
}
