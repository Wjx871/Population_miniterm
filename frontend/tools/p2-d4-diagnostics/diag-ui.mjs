/**
 * Structured DOM rendering helpers for the P2-D.4 Face Auth Development Test Console.
 * Uses textContent-only DOM construction (no unsafe innerHTML) and strict allowlist display.
 */

import { GATE_KEYS, PAD_MODEL_STATUSES, SAMPLE_CATEGORIES, TEST_TYPES, expectedFramesForTestType } from './diag-stats.mjs';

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
});

const SKIPPED_GATES = Object.freeze({
  B2_PASSIVE_PAD_ONLY: ['directionAndAction', 'continuity', 'alignmentAndEmbedding'],
  B3_ACTIVE_CONTINUITY: ['passivePad', 'alignmentAndEmbedding'],
});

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
    statusText: '待开发（本轮不新增模板接口、不持久化模板、不接入真实身份数据）',
    scope: '验证真正的跨采集组 1:1 身份核验能力，明确区分“组内跨帧身份连续性”与“跨组 1:1 登记模板匹配”。',
    plannedItems: [
      '本人初始登记：通过完整推理门禁并提取 SFace 128 维特征，范数须在 [0.999, 1.001]',
      '在本机隔离诊断进程内存建立短生命周期临时模板（禁止明文写入磁盘、日志或浏览器）',
      '本人重新采集 1:1 核验及合理光照/距离变化回归',
      '执行 float64 余弦相似度核验，候选阈值 0.40；modelBundleVersion、preprocessVersion、policyVersion 三个版本全部精确匹配',
      '临时模板一键清除与重新登记后的状态验证',
    ],
    extensionPoints: [
      '在独立诊断服务新增内存临时模板生命周期端点（enroll / verify / clear），不落盘明文向量',
      '复用工作台试次隔离锁、同帧复核与脱敏历史统计，新增模块 C 登记状态栏',
      '结果卡片新增 1:1 匹配结论与阈值比对状态，不向浏览器回传明文 128 维向量',
      '核验行为和阈值配置参考 Java FaceLoginTxService / FaceAuthProperties',
    ],
  },
  D_FULL_AUTH_FLOW: {
    title: '模块 D：完整认证业务链路测试',
    statusText: '待开发（留待 P2-F 及 R07/R08 阶段，本轮不启动 Java / MySQL 或业务联调）',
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

function renderLivenessDetails(trial, latest) {
  const frag = document.createDocumentFragment();
  const scope = el('p', 'diagnostic-scope',
    `${trial.resultScope} · ${SCOPE_NOTES[trial.testType]} 完整活体链：${trial.fullLivenessChainCompleted === true ? '已完成' : '未完成'}`);
  scope.dataset.scope = trial.resultScope;
  if (latest) scope.id = 'result-scope';
  const sample = el('p', 'sample-notice', trial.sampleCategory === 'SYNTHETIC_FIXTURE'
    ? 'SYNTHETIC_FIXTURE · 合成数据只用于验证流程，不构成真人或非活体拒绝证据。'
    : `${trial.sampleCategory} · ${SAMPLE_LABELS[trial.sampleCategory]}`);
  if (latest) sample.id = 'result-sample-category';
  sample.dataset.category = trial.sampleCategory;
  const failure = el('p', 'failure-note', `失败类别：${trial.failureCategory ?? '—'}`);
  if (latest) failure.id = 'result-failure-category';
  frag.append(scope, sample, failure);
  return frag;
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
  const frameTarget = expectedFramesForTestType(testType);
  const matches = (key) => `${trial.comparison?.[key]?.match ?? 0}/${frameTarget}`;
  if (SCOPE_NOTES[testType]) frag.append(renderLivenessDetails(trial, latest));

  const kvGrid = el('div', 'kv-grid');
  const stopText = trial.stopReason
    ? `${trial.stopReason}${trial.stopSource ? ` (${STOP_SOURCE_LABELS[trial.stopSource] ?? trial.stopSource})` : ''}${trial.stopPhase ? ` @ ${trial.stopPhase}` : ''}`
    : '无';

  const items = [
    ['试次编号', trial.number ? `#${trial.number}` : '—'],
    ['动作方向', formatAction(trial.physicalAction)],
    ['实际采集 / 有效帧', `${trial.frameCount ?? '—'} / ${trial.validFrameCount ?? '—'}`],
    ['HTTP 状态 / 错误类别', `${trial.httpStatus ?? '—'} / ${trial.publicErrorCode ?? '无'}`],
    ['同帧一致（脸数 / 阶段 / 方向）',
      `${matches('faceCount')} · ${padOnly ? '阶段、方向未对照' : `${matches('stageClass')} · ${matches('directionSign')}`}`],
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
  if (testType === 'B1_FULL_LIVENESS' || padOnly) frag.append(renderPadModels(trial, latest));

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
      el('td', null, bucket?.mixedTestTypes || bucket?.mixedSampleCategories
        ? '分组查看' : formatRatio(bucket?.passCount ?? 0, bucket?.decidedTrials ?? 0)),
    );
    tbody.append(row);
  }
  table.append(thead, tbody);
  section.append(table);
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
  if (stats.mixedTestTypes || stats.mixedSampleCategories) {
    const mixed = el('p', 'stats-disclaimer', '不同专项或样本类别不计算混合通过率；请按专项与样本类别查看。');
    mixed.id = 'stats-mixed-scopes';
    container.append(mixed);
  } else {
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
    const testRows = TEST_TYPES.flatMap((type) => {
      const bucket = stats.byTestType?.[type];
      return [[TEST_LABELS[type], bucket], ...(bucket?.mixedSampleCategories
        ? SAMPLE_CATEGORIES.filter((cat) => bucket.bySampleCategory?.[cat]?.totalTrials)
          .map((cat) => [SAMPLE_LABELS[cat], bucket.bySampleCategory[cat], true]) : [])];
    });
    const byType = renderStatsBreakdown('按专项统计', '专项', testRows);
    byType.id = 'stats-by-test-type';
    const bySample = renderStatsBreakdown('按样本类别统计', '类别',
      SAMPLE_CATEGORIES.map((category) => [SAMPLE_LABELS[category], stats.bySampleCategory?.[category]]));
    bySample.id = 'stats-by-sample-category';
    container.append(byType, bySample);
  }

  container.append(el(
    'p',
    'stats-disclaimer',
    stats.disclaimer ?? '开发调试统计仅供工程排障，不代表模型真实准确率、FAR、FRR 或正式独立评测指标。',
  ));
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

export function renderHistoryTable(tbody, detailBox, trials, filter, selectedKey, onSelect, testFilter = 'ALL') {
  tbody.replaceChildren();
  const visible = filterHistoryTrials(trials, filter).filter((trial) =>
    testFilter === 'ALL' || (trial.testType ?? 'A_POSE_CAPTURE') === testFilter);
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
