import {
  CANDIDATE_CAPTURE_CONFIG as GUIDE,
  createCaptureState,
  reduceCapture,
  validateCapturePolicy,
  deriveChallengeDeadline,
  createSyntheticFrameSource,
  createCameraFrameSource,
  createFrameScheduler,
  createMediaPipeWorkerAdapter,
  createPoseSmoother,
  encodeFrozenFrameJpeg,
  validateJpegBudget,
} from '/core/index.js';
import { renderYawFrame } from '/d2/render-yaw.mjs';
import { imageYawForSyntheticAction, toImageAxisObservation } from './diag-direction.mjs';
import {
  computeWorkbenchStats, DIAGNOSTIC_RULE_POSE, DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_VERSIONS,
  expectedFramesForTestType, IDENTITY_TEST_TYPES, RESULT_SCOPE_BY_TEST_TYPE,
} from './diag-stats.mjs';
import { createPadCaptureReducer } from './pad-capture-machine.mjs';
import { createBusinessConsole } from './diag-business-app.mjs';
import {
  formatAction,
  renderHistoryTable,
  renderIdentityTemplate,
  renderPlaceholderModule,
  renderResultCard,
  renderStatsCard,
  renderTemplateEvents,
} from './diag-ui.mjs';

const $ = (id) => document.getElementById(id);
const now = () => performance.now();
const pageId = crypto.randomUUID();
const resumeWithoutInterrupt = window.location.hash === '#resume';
const draw = $('canvas').getContext('2d');

const POLICY = Object.freeze({
  targetFrames: 6,
  captureIntervalMs: 500,
  maxFrames: 8,
  maxWidth: 640,
  maxHeight: 480,
  maxFrameBytes: 204800,
  maxRequestBytes: 3145728,
});
const reducePadCapture = createPadCaptureReducer({ createCaptureState, reduceCapture, validateCapturePolicy, deriveChallengeDeadline });

const TEST_SCOPE_NOTE = Object.freeze({
  B1_FULL_LIVENESS: '采集 6 帧，依次检查质量、主动动作、连续性、被动活体和对齐特征。结果仅用于隔离诊断。',
  B2_PASSIVE_PAD_ONLY: '不需要转头；保持居中正脸，稳定采集 3 帧（间隔至少 500 ms）。本专项只查质量与被动活体。',
  B3_ACTIVE_CONTINUITY: '采集 6 帧，检查质量、指定动作、身份与几何连续性。本专项不运行被动活体或最终对齐特征门禁。',
});
const IDENTITY_API = '/bridge/diag/identity/template/';

const LIVE = ['LOAD_CAMERA', 'WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD', 'RETURN_STABLE', 'READY', 'CONFIRM', 'SUBMIT'];

const HINT = {
  IDLE: '请选择动作并开始本次测试。',
  PAD_IDLE: '开始后请保持正脸居中，达标时自动采集。',
  LOAD_CAMERA: '正在准备姿态适配器和帧源。',
  FACE_FORWARD: '请正视镜头。',
  TURN_LEFT: '向自己左肩方向轻转；非镜像画面里鼻尖往画面右侧。',
  TURN_RIGHT: '向自己右肩方向轻转；非镜像画面里鼻尖往画面左侧。',
  RETURN_FORWARD: '请缓慢回正。',
  HOLD: '保持当前姿态不动。',
  TRACK_BROKEN: '单脸追踪中断，已清除当前序列，请重新正视。',
  NO_FACE: '请进入取景框。',
  MULTIPLE_FACES: '检测到多张人脸，请保持单人出镜。',
  TOO_CLOSE: '距离过近，请稍微远离摄像头。',
  TOO_FAR: '距离过远，请稍微靠近摄像头。',
  OUT_OF_BOUNDS: '面部接近画面边缘，请移回取景框内。',
  OFF_CENTER: '请将面部移至椭圆框中央。',
  LOW_LIGHT: '画面偏暗，请增加正面光线。',
  TOO_BRIGHT: '画面过曝，请减少强光直射。',
  POOR_LIGHTING: '请调整环境光照。',
  BLURRY: '画面偏模糊，请保持稳定清晰。',
  TURN_TOO_FAR: '转头幅度过大，请稍微回一点。',
  WRONG_LEFT: '检测方向与左转指令不符。',
  WRONG_RIGHT: '检测方向与右转指令不符。',
  LOW_QUALITY: '请调整光照、姿势与清晰度。',
  ANALYSIS_GAP: '帧分析断档，请重新正视。',
  FACE_LOST: '持续失脸，请重新正视。',
  SOURCE_CHANGED: '帧源尺寸发生变化，请重新采集。',
  STREAM_ENDED: '帧流已结束，本组已清除。',
  STREAM_INTERRUPTED: '帧流中断，本组已清除。',
  PAGE_HIDDEN: '页面离开前台，本组已清除。',
  ENCODE_RETRY: '当前帧无法编码，等待下一达标帧。',
  CONFIRM: '已释放帧源，确认前不会发送图片。',
  SUBMIT: '正在对最终 JPEG 执行同帧复核并提交诊断。',
  RESULT: '诊断完成，请查看结构化结果卡片与五项子门禁。',
  CANCEL: '本次试次已取消并清除本地内存数据。',
  USE_PASSWORD: '已清除当前采集数据，请使用密码入口。',
  CHALLENGE_OR_CAPTURE_BUDGET: '本次采集已超时，请重新开始新试次。',
  CAMERA_PERMISSION_DENIED: '未取得摄像头权限或未勾选书面放行确认。',
  CAPTURE_UNAVAILABLE: '采集帧源不可用。',
  MODEL_UNAVAILABLE: '客户端姿态引导 Worker 不可用。',
  NO_PROGRESS: '长时间无采集进展，请调整位置与光照。',
  STAGE_SOFT_LIMIT: '当前阶段耗时较长，可取消后发起新试次。',
  DIAGNOSTIC_UNAVAILABLE: '诊断服务不可用，或上游模式与当前运行模式不匹配。',
  AWAIT_CAMERA: '重拍已清除旧序列，请再次点击开启真实摄像头。',
  CLIENT_REVIEW_FAILED: '本地编码后 JPEG 复核失败，已结束本次试次（未上传）。',
  UPSTREAM_BUSY: '上一笔上游推理请求尚未完全退出，请稍候后再开始新试次。',
  UPSTREAM_RECOVERY_REQUIRED: '上次提交异常中断，请先确认诊断上游健康恢复后再开始新试次。',
  EVIDENCE_WRITE_FAILED: '本地脱敏记录写入失败，已停止提交并锁定会话。',
  SESSION_LOCKED: '当前测试会话已锁定或结束，不可继续发起试次。',
};

const STOP_HINTS = {
  CLIENT_AUTO_DIRECTION_CONTRADICTION: '本地引导检测到方向与指令不符，本轮已停止。',
  OPERATOR_DIRECTION_MISMATCH: '已记录操作者报告的方向不一致，本轮已停止。',
  CLIENT_GATE_FAILED: '本地采集门禁未通过，本轮已停止。',
  CLIENT_REVIEW_FAILED: '编码后同帧复核异常，已结束本次试次（未上传）。',
  CLIENT_INTERRUPTED: '采集或诊断中断，本轮已停止。',
  BRIDGE_INTERRUPTED: '页面已更换或采集连接已中断，本轮已停止。',
  OPERATOR_STOPPED: '已手动停止本轮。',
  SAME_FRAME_DISAGREEMENT: '同帧对照未全数一致，本轮已停止。',
  GATE_FAILED: '诊断门禁未通过，本轮已停止。',
  EVIDENCE_WRITE_FAILED: '无法写入脱敏回执，本轮已停止。',
  BYSTANDER_OR_UNAUTHORIZED_SUBJECT: '检测到旁人入镜 / 多人画面，已清理样本并安全锁定会话。',
  COMPLETED: '两组均已完成，请关闭页面。',
};

const SECURITY_LOCK_REASONS = new Set([
  'BYSTANDER_OR_UNAUTHORIZED_SUBJECT',
  'SECURITY_BOUNDARY_VIOLATION',
  'ASSET_INTEGRITY_MISMATCH',
  'EVIDENCE_WRITE_FAILED',
]);

const TERMINAL_WORKBENCH_STATUSES = new Set(['LOCKED', 'CLOSED', 'EXPIRED']);

const QUALITY_TEXT = {
  OK: '画质正常',
  NO_FACE: '未检测到人脸',
  MULTI_FACE: '检测到多人',
  TOO_CLOSE: '过近',
  TOO_FAR: '过远',
  OUT_OF_BOUNDS: '越界',
  OFF_CENTER: '偏心',
  LOW_LIGHT: '偏暗',
  TOO_BRIGHT: '过曝',
  BLURRY: '模糊',
  LOW_QUALITY: '画质不足',
};

let state = createCaptureState();
let runMode = 'PREREGISTERED';
let activeModule = 'A_POSE_CAPTURE';
let livenessTestType = 'B1_FULL_LIVENESS';
let identityTestType = 'C1_TEMPORARY_ENROLL';
let identityTemplate = null;
let identityRequest = null;
let identityStatusUnavailable = false;
let displayedPlaceholder = null;
let session = null;
let cameraArmed = false;
let awaitingCamera = false;
let allowCamera = false;
let calibration = null;
let workbench = null;
let upstreamGate = { inFlight: 0, busy: false, recoveryRequired: false, lastFaultCode: null };
let operatorScope = null;
let bridgeSecurityLocked = false;
let bridgeShuttingDown = false;
let sessionAuthorityUnavailable = false;
let sessionOperation = null;
let expiryRefreshSessionId = null;
let exploratoryPreview = null;
let exploratoryPreviewError = null;
let preregHistory = { stats: computeWorkbenchStats([]), trials: [] };
let evidenceId = null;
let lastHealth = null;
let configuredDiagnosticRule = null;
let upstreamDiagnosticRuleMismatch = false;
let healthCall = null;
let healthSeq = 0;
let configSeq = 0;
let lastAppliedConfigSeq = 0;
let pendingAbort = null;
let resources = null;
let activeReview = null;
let previewUrl = null;
let frameId = 0;
let trackResets = 0;
let lastResetRetained = 0;
let lastResetFrames = 0;
let disposed = false;

let activeTrialToken = 0;
let activeTrialId = null;
let trialPhase = 'IDLE'; // IDLE | STARTING | CAPTURING | REVIEWING | CONFIRMING | SUBMITTING | RESULT | ABORTED | INTERRUPTED | UNKNOWN_RESULT
let captureStartedAt = null;
let captureDurationMs = null;
let lastObservationSummary = { faceCount: null, qualityCode: null, yaw: null };
let latestTrialResult = null;
let historyFilter = 'ALL';
let historyTestFilter = 'ALL';
let historyIdentityFilter = 'ALL';
let selectedHistoryKey = null;
let businessAuth = { enabled: false, profile: null, reason: 'PREREGISTERED_MODE_LOCKED' };
const business = createBusinessConsole({ pageId, onChange: paint,
  onBystander: (alreadyReported) => {
    if (!alreadyReported) return abortExploratoryTrial('BYSTANDER_OR_UNAUTHORIZED_SUBJECT', state, { phaseOverride: 'CAPTURE' });
    bridgeSecurityLocked = true;
    workbench = { ...workbench, status: 'LOCKED', lockReason: 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT', activeTrial: null };
    paint();
    return refreshConfig();
  },
});

function isExploratory() {
  return runMode === 'EXPLORATORY';
}

function testTypeSelected() {
  if (isExploratory()) {
    if (activeModule === 'B_LIVENESS') return livenessTestType;
    if (activeModule === 'C_ENROLL_VERIFY') return identityTestType;
  }
  return 'A_POSE_CAPTURE';
}

function hasCapturePanel() {
  return activeModule === 'A_POSE_CAPTURE'
    || (isExploratory() && ['B_LIVENESS', 'C_ENROLL_VERIFY'].includes(activeModule));
}

function trialBusy() {
  return !!identityRequest || !!healthCall || !!activeTrialId || LIVE.includes(state.status) || business.busy;
}

function canStartIdentityTrial(testType) {
  if (testType !== 'C1_TEMPORARY_ENROLL') return true;
  if (!identityTemplate || identityStatusUnavailable) return false;
  return identityTemplate.status !== 'TEMPLATE_ACTIVE' || $('identity-replace').checked;
}

function isSessionLocked() {
  if (isExploratory()) {
    return workbench?.status !== 'ACTIVE' || exploratorySessionExpired() || bridgeSecurityLocked || bridgeShuttingDown;
  }
  return !!calibration?.stopped;
}

function exploratorySessionExpired() {
  return Date.parse(workbench?.expiresAtUtc) <= Date.now();
}

function upstreamUnavailable() {
  return upstreamGate.busy === true || upstreamGate.recoveryRequired === true
    || upstreamGate.remoteCompletionUnverified === true || sessionAuthorityUnavailable;
}

function canRenewSession() {
  const ordinaryEnd = ['CLOSED', 'EXPIRED'].includes(workbench?.status)
    || (workbench?.status === 'LOCKED' && workbench.lockReason === 'MAX_TRIALS_REACHED');
  return isExploratory() && ordinaryEnd && !bridgeSecurityLocked && !bridgeShuttingDown
    && !SECURITY_LOCK_REASONS.has(workbench?.lockReason) && !upstreamUnavailable()
    && !disposed && !sessionOperation && !pendingAbort && !trialBusy();
}

function cameraScopeConfirmed() {
  return operatorScope?.subjectScope === 'SELF_ONLY' && operatorScope.confirmed === true;
}

function canUseExploratoryCamera() {
  return isExploratory() && allowCamera && cameraScopeConfirmed() && hasCapturePanel() && !document.hidden
    && !disposed && !sessionOperation && !isSessionLocked() && !upstreamUnavailable();
}

function sessionSettings(report = false) {
  const ttl = $('session-ttl-min');
  const max = $('session-max-trials');
  const sessionTtlMin = ttl.valueAsNumber;
  const maxTrials = max.valueAsNumber;
  if (!Number.isInteger(sessionTtlMin) || sessionTtlMin < 5 || sessionTtlMin > 720) {
    if (report) ttl.reportValidity();
    return null;
  }
  if (!Number.isInteger(maxTrials) || maxTrials < 1 || maxTrials > 500) {
    if (report) max.reportValidity();
    return null;
  }
  return { sessionTtlMin, maxTrials };
}

function currentTrials() {
  return isExploratory() ? (workbench?.trials ?? []) : (preregHistory?.trials ?? []);
}

function currentStats() {
  return isExploratory() ? (workbench?.stats ?? computeWorkbenchStats([])) : (preregHistory?.stats ?? computeWorkbenchStats([]));
}

function updateStepper(padOnly) {
  $('stage-stepper').hidden = padOnly;
  $('pad-stepper').hidden = !padOnly;
  const steps = document.querySelectorAll(padOnly ? '#pad-stepper .stage-step' : '#stage-stepper .stage-step');
  const stageOrder = ['FRONT', 'TURN', 'RETURN'];
  const currentIdx = stageOrder.indexOf(state.stage);
  const doneAll = ['READY', 'CONFIRM', 'SUBMIT', 'RESULT'].includes(state.status);
  const activeRun = LIVE.includes(state.status) && !doneAll;
  for (const node of steps) {
    const idx = stageOrder.indexOf(node.dataset.step);
    node.classList.remove('is-active', 'is-done');
    if (doneAll) node.classList.add('is-done');
    else if (activeRun && idx < currentIdx) node.classList.add('is-done');
    else if (activeRun && idx === currentIdx) node.classList.add('is-active');
  }
}

function updateHud(padOnly) {
  const fc = lastObservationSummary.faceCount;
  $('hud-face-badge').textContent = fc === null ? '单脸：待检测'
    : fc === 1 ? '单脸：正常 (1)' : fc === 0 ? '单脸：未检出 (0)' : `警告：多人 (${fc})`;
  const q = lastObservationSummary.qualityCode;
  $('hud-quality-badge').textContent = `画质：${QUALITY_TEXT[q] ?? (q ?? '待检测')}`;
  $('hud-action-badge').textContent = `目标：${formatAction(padOnly ? 'NONE' : $('action').value)}`;
}

function syncDirectionButtons(disabled) {
  const selected = $('action').value;
  for (const id of ['dir-left', 'dir-right']) {
    const btn = $(id);
    btn.classList.toggle('is-selected', btn.dataset.action === selected);
    btn.disabled = disabled;
  }
}

function paintModeAndSession() {
  const badge = $('mode-badge');
  const notice = $('mode-notice');
  const sessionBadge = $('session-status-badge');
  $('session-controls').hidden = !isExploratory();
  $('meta-diagnostic-rule').textContent = configuredDiagnosticRule ?? '未确认';
  const ruleStatus = $('diagnostic-rule-status');
  const healthRule = lastHealth?.diagnosticRuleVersion;
  const ruleMismatch = upstreamDiagnosticRuleMismatch || (lastHealth && configuredDiagnosticRule
    && (healthRule != null || configuredDiagnosticRule === DIAGNOSTIC_RULE_POSE)
    && configuredDiagnosticRule !== healthRule);
  ruleStatus.hidden = !ruleMismatch && configuredDiagnosticRule !== DIAGNOSTIC_RULE_POSE;
  ruleStatus.dataset.status = ruleMismatch ? 'MISMATCH' : 'CONFIGURED';
  ruleStatus.textContent = ruleMismatch
    ? '诊断规则版本不一致（DIAGNOSTIC_RULE_VERSION_MISMATCH）。请核对 Bridge 和诊断服务的启动配置。'
    : 'B1、B3、C1、C2 的同帧阶段类别和方向符号差异仅告警；脸数需一致。A 保持严格对照；B2 不对照阶段和方向。';

  if (isExploratory()) {
    badge.className = 'badge badge-exploratory';
    badge.textContent = 'EXPLORATORY 自由调试模式';
    const status = workbench?.status === 'ACTIVE' && exploratorySessionExpired() ? 'EXPIRED' : workbench?.status ?? 'UNKNOWN';
    const lockReason = workbench?.lockReason ?? (status === 'EXPIRED' ? 'SESSION_EXPIRED' : null);
    const usedTrials = Math.max(workbench?.trialCount ?? 0, workbench?.activeTrial?.number ?? 0);
    $('session-status').textContent = `${status}${lockReason ? ` · ${lockReason}` : ''}（已使用 ${usedTrials} / ${workbench?.maxTrials ?? '—'} 试次）`;
    sessionBadge.className = status === 'ACTIVE' ? 'badge badge-pass'
      : status === 'CLOSED' ? 'badge badge-neutral' : 'badge badge-reject';
    sessionBadge.textContent = `会话 ${status}`;
    notice.className = status === 'ACTIVE' ? 'mode-notice is-exploratory' : 'mode-notice is-locked';
    notice.textContent = status === 'ACTIVE'
      ? '自由调试模式：支持任意顺序与连续独立试次；自由调试结果仅供开发定位，不计入正式检查点（CP）、预注册统计或最终验收。运行模式由 Bridge 启动参数锁定。'
      : canRenewSession() ? '当前会话已结束。可设置时长与试次数并手动创建新会话。'
        : '当前会话无法继续；请检查会话的安全锁和上游状态。';
    $('session-short-id').textContent = workbench?.sessionId?.slice(0, 8) ?? '—';
    $('session-expiry').textContent = workbench?.expiresAtUtc ?? '—';
    $('session-lock-status').textContent = bridgeSecurityLocked || SECURITY_LOCK_REASONS.has(lockReason)
      ? `安全锁定${lockReason ? ` · ${lockReason}` : ''}` : '无安全锁';
    $('session-upstream-status').textContent = [
      sessionAuthorityUnavailable ? '会话状态暂无法确认' : upstreamGate.busy ? '有请求尚未退出' : '桥接无在途请求',
      upstreamGate.recoveryRequired ? '需要恢复检查' : null,
      upstreamGate.remoteCompletionUnverified ? 'remoteCompletionUnverified：是（远端完成未确认）' : 'remoteCompletionUnverified：否',
      upstreamGate.healthUpDoesNotConfirmRemoteIdle ? '健康 UP 不代表远端已退出' : null,
      bridgeShuttingDown ? 'Bridge 正在关闭' : null,
    ].filter(Boolean).join(' · ');
    $('new-session').disabled = !canRenewSession() || !sessionSettings();
    const mayConfirm = allowCamera && !cameraScopeConfirmed() && !isSessionLocked() && !upstreamUnavailable()
      && !disposed && !sessionOperation && !trialBusy();
    const settingsEditable = mayConfirm || canRenewSession();
    $('session-ttl-min').disabled = !settingsEditable;
    $('session-max-trials').disabled = !settingsEditable;
    $('session-scope-controls').hidden = !allowCamera;
    if (cameraScopeConfirmed() && !isSessionLocked()) $('scope-self-only').checked = true;
    $('scope-self-only').disabled = !mayConfirm;
    $('confirm-scope').disabled = !mayConfirm || !$('scope-self-only').checked || !sessionSettings();
    $('session-scope-status').textContent = isSessionLocked() ? '当前会话不可采集。' : cameraScopeConfirmed()
      ? `本人采集范围已确认${operatorScope.confirmedAtUtc ? ` · ${operatorScope.confirmedAtUtc}` : ''}`
      : '尚未确认，无法打开摄像头';
  } else {
    badge.className = 'badge badge-prereg';
    badge.textContent = 'PREREGISTERED 正式预注册验收';
    const stopped = calibration?.stopped;
    const statusText = allowCamera
      ? (stopped ? `已停止 (${stopped})` : calibration?.captureInProgress ? '本组采集锁定中' : `待执行 ${calibration?.nextAction ?? '完成'}`)
      : '合成离线验证（不写正式回执）';
    $('session-status').textContent = statusText;
    sessionBadge.className = stopped ? (stopped === 'COMPLETED' ? 'badge badge-pass' : 'badge badge-reject') : 'badge badge-prereg';
    sessionBadge.textContent = allowCamera ? (stopped ? '验收已停' : '严格受控') : '离线合成';
    notice.className = stopped && stopped !== 'COMPLETED' ? 'mode-notice is-locked' : 'mode-notice';
    notice.textContent = allowCamera
      ? '正式预注册验收模式（v3-capture-lock）：固定先左后右、每组 6 帧、最多两组；左转五项门禁与同帧对照全通过才开放右转，异常或换页即硬停。'
      : '默认预注册兼容模式（当前为无相机合成验证）：未启用 --allow-camera，不会触发真实摄像头或写入正式校准回执。';
  }
}

function paint() {
  const busy = trialBusy();
  const locked = isSessionLocked();
  const exploratoryCamera = isExploratory() && allowCamera;
  const upstreamBusy = isExploratory() && upstreamGate?.busy === true;
  const testType = testTypeSelected();
  const moduleB = isExploratory() && activeModule === 'B_LIVENESS';
  const moduleC = isExploratory() && activeModule === 'C_ENROLL_VERIFY';
  const moduleD = activeModule === 'D_FULL_AUTH_FLOW';
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  const frameTarget = expectedFramesForTestType(testType);
  const capturePanelVisible = hasCapturePanel();
  $('module-a-panel').hidden = !capturePanelVisible;
  $('module-placeholder-panel').hidden = capturePanelVisible || moduleD;
  if (capturePanelVisible || moduleD) displayedPlaceholder = null;
  else if (displayedPlaceholder !== activeModule) {
    renderPlaceholderModule($('module-placeholder-panel'), activeModule);
    displayedPlaceholder = activeModule;
  }
  for (const name of ['module-b-tag', 'module-c-tag']) {
    $(name).className = `nav-tag ${isExploratory() ? 'tag-ready' : 'tag-pending'}`;
    $(name).textContent = isExploratory() ? '已启用' : '仅自由调试';
  }
  $('module-d-tag').className = `nav-tag ${businessAuth.enabled ? 'tag-ready' : 'tag-pending'}`;
  $('module-d-tag').textContent = businessAuth.enabled ? `业务链路 · ${businessAuth.profile}`
    : isExploratory() ? '业务后端未配置' : '仅自由调试';
  business.update({ ...businessAuth, visible: moduleD, allowCamera, cameraConfirmed: cameraScopeConfirmed(),
    locked: locked || disposed || sessionAuthorityUnavailable || !!activeTrialId || !!workbench?.activeTrial || !!sessionOperation });
  $('module-b-controls').hidden = !moduleB;
  $('test-type').disabled = !moduleB || busy || disposed || locked;
  $('test-scope-note').textContent = TEST_SCOPE_NOTE[testType] ?? '';
  $('b-sample-notice').textContent = allowCamera
    ? 'LIVE_HUMAN · 样本类别仅用于统计。真人运行需使用隔离模型、获得书面授权并确认本人采集范围。'
    : 'SYNTHETIC_FIXTURE · 离线仅允许合成样本，结果仅供流程验证。样本类别不代表运行授权。';
  $('module-c-controls').hidden = !moduleC;
  $('c-sample-notice').textContent = $('b-sample-notice').textContent;
  $('identity-test-type').disabled = !moduleC || busy || disposed || locked;
  $('identity-template-refresh').disabled = !moduleC || busy || disposed || locked;
  $('identity-template-clear').disabled = $('identity-template-refresh').disabled
    || upstreamBusy || identityTemplate?.status !== 'TEMPLATE_ACTIVE';
  $('identity-replace-wrap').hidden = !moduleC || testType !== 'C1_TEMPORARY_ENROLL' || locked
    || identityTemplate?.status !== 'TEMPLATE_ACTIVE';
  $('identity-replace').disabled = busy || disposed || $('identity-replace-wrap').hidden;
  renderIdentityTemplate($('identity-template-status'), $('identity-template-meta'), locked ? null : identityTemplate,
    !locked && !!identityRequest, !locked && identityStatusUnavailable);
  $('capture-title').textContent = moduleB ? '模块 B：活体诊断专项' : moduleC
    ? '模块 C：临时登记与 1:1 身份核验' : '模块 A：实时姿态检测与自适应采集';
  $('state').textContent = healthCall ? 'CHECKING_DIAGNOSTIC' : state.status;
  Object.assign($('state').dataset, {
    epoch: String(state.epoch),
    stage: state.stage,
    captureActive: String(!!resources),
    trackResets: String(trackResets),
    lastResetRetained: String(lastResetRetained),
    lastResetFrames: String(lastResetFrames),
  });
  $('trial-state').textContent = trialPhase;
  $('hint').dataset.code = awaitingCamera ? 'AWAIT_CAMERA' : (padOnly && state.hint === 'IDLE' ? 'PAD_IDLE' : state.hint);
  $('hint').textContent = [HINT[$('hint').dataset.code] ?? state.hint, HINT[state.attention]].filter(Boolean).join(' ');
  $('progress').dataset.count = String(state.frames.length);
  $('progress').textContent = `${state.frames.length} / ${frameTarget}`;
  $('confirmation').hidden = state.status !== 'CONFIRM';
  $('confirmation-note').textContent = `已释放摄像头/帧源。点击「确认提交」后会重新解码并分析每一张最终 JPEG，再将同一组 ${frameTarget} 帧 JPEG 送往诊断服务。`;

  const canChangeDirection = capturePanelVisible && !padOnly && !busy && !disposed && !locked && (isExploratory() || !allowCamera);
  $('direction-controls').hidden = padOnly;
  $('action').disabled = !canChangeDirection;
  syncDirectionButtons(!canChangeDirection);
  const defaultScenario = moduleC ? 'identity-a' : padOnly ? 'frontal-normal' : 'normal';
  for (const option of $('scenario').options) {
    const allowed = option.value === 'multi-face' || option.value === defaultScenario
      || (moduleC ? option.value === 'identity-b' : !padOnly && option.value === 'track-break');
    option.hidden = option.disabled = !allowed;
  }
  if (!$('scenario').value || $('scenario').selectedOptions[0]?.disabled) {
    $('scenario').value = defaultScenario;
  }
  $('scenario').disabled = busy || disposed || allowCamera || locked;
  $('scenario-row').hidden = allowCamera;

  if (!isExploratory() && allowCamera && !busy && calibration?.nextAction) {
    $('action').value = calibration.nextAction;
    syncDirectionButtons(true);
  }

  $('start').hidden = allowCamera;
  const identityReady = !moduleC || (awaitingCamera && !!activeTrialId) || canStartIdentityTrial(testType);
  $('start').disabled = !capturePanelVisible || busy || disposed || allowCamera || locked || upstreamBusy || !!sessionOperation || !identityReady;

  $('camera-controls').hidden = !allowCamera || isExploratory();
  $('camera').hidden = $('camera-controls').hidden;
  const cameraAllowedNow = !isExploratory() && capturePanelVisible && allowCamera && $('approval').checked && (!busy || awaitingCamera)
    && !disposed && !locked && !upstreamBusy && identityReady && !!calibration?.nextAction;
  $('camera').disabled = !cameraAllowedNow;
  $('approval').disabled = busy && !awaitingCamera;

  $('exploratory-camera-controls').hidden = !exploratoryCamera;
  $('open-preview').disabled = !canUseExploratoryCamera() || !!exploratoryPreview || busy || !!workbench?.activeTrial;
  $('close-preview').disabled = !exploratoryPreview || disposed;
  $('start-camera-trial').hidden = !exploratoryCamera;
  $('start-camera-trial').disabled = !canUseExploratoryCamera() || busy || !!workbench?.activeTrial
    || exploratoryPreview?.status !== 'OPEN' || !identityReady;
  $('camera-preview-status').dataset.state = exploratoryPreview?.status ?? 'CLOSED';
  $('camera-preview-status').textContent = exploratoryPreview?.status === 'OPEN' ? '非镜像预览已开启'
    : exploratoryPreview?.status === 'OPENING' ? '正在等待摄像头权限或画面' : (exploratoryPreviewError ?? '预览已关闭');
  $('recapture').textContent = exploratoryCamera ? '放弃这组，重新准备' : '本地重拍';
  $('recapture').disabled = allowCamera && !isExploratory();
  $('cancel').disabled = (!busy && state.status === 'IDLE' && !exploratoryPreview) || disposed;
  $('password').disabled = $('cancel').disabled;

  $('stop-calibration').disabled = isExploratory()
    ? (!busy && !activeTrialId) || locked || disposed
    : (!allowCamera || !!calibration?.stopped || disposed);
  $('stop-calibration').textContent = padOnly ? '停止本次试次' : '实际方向与提示不一致';

  $('security-lock').hidden = !isExploratory();
  $('security-lock').disabled = !isExploratory() || locked || disposed;

  $('close-session').hidden = !isExploratory();
  $('close-session').disabled = !isExploratory() || locked || disposed || !!sessionOperation;

  $('check-health').disabled = busy || disposed || !!sessionOperation;

  for (const tab of document.querySelectorAll('.module-nav .nav-tab')) {
    tab.disabled = busy || disposed || !!sessionOperation;
    const active = tab.dataset.module === activeModule;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }

  if (evidenceId) {
    const statusTail = isExploratory()
      ? (workbench?.status ?? 'ACTIVE')
      : (calibration?.stopped ?? (calibration?.captureInProgress ? '本组已锁定' : '待操作'));
    $('evidence').textContent = `脱敏回执：${evidenceId}。状态：${statusTail}。`;
  } else {
    $('evidence').textContent = '仅内存（合成演示，未写盘）';
  }

  if (!isExploratory() && calibration?.stopped) {
    $('hint').textContent = STOP_HINTS[calibration.stopped] ?? '本轮已停止。';
  } else if (isExploratory() && locked) {
    $('hint').textContent = STOP_HINTS[workbench?.lockReason] ?? HINT.SESSION_LOCKED;
  } else if (upstreamBusy) {
    $('hint').textContent = HINT.UPSTREAM_BUSY;
  } else if (isExploratory() && (upstreamGate?.recoveryRequired || upstreamGate?.remoteCompletionUnverified) && !busy) {
    $('hint').textContent = HINT.UPSTREAM_RECOVERY_REQUIRED;
  }

  updateStepper(padOnly);
  updateHud(padOnly);
  paintModeAndSession();
  $('history-test-filter-wrap').hidden = !isExploratory();
  $('history-identity-filter-wrap').hidden = !isExploratory();
  const resultForTest = (latestTrialResult?.testType ?? 'A_POSE_CAPTURE') === testType ? latestTrialResult : null;
  renderResultCard($('result-card'), $('result-overall-badge'), resultForTest);
  renderStatsCard($('stats-card'), currentStats(), isExploratory());
  renderHistoryTable(
    $('history-tbody'),
    $('history-detail'),
    currentTrials(),
    historyFilter,
    selectedHistoryKey,
    (key) => {
      selectedHistoryKey = key;
      paint();
    },
    historyTestFilter,
    historyIdentityFilter,
  );
  renderTemplateEvents($('history-template-events'), isExploratory() ? (workbench?.templateEvents ?? []) : []);
}

function clearPreview() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  $('preview').removeAttribute('src');
}

function clearReports() {
  $('client-summary').textContent = '';
  $('result').textContent = '';
}

function closeExploratoryPreview(message = null) {
  const previous = exploratoryPreview;
  exploratoryPreview = null;
  if (previous || message) exploratoryPreviewError = message;
  if (!previous) return;
  previous.authorityCheck?.abort();
  previous.source.stop();
  $('video').hidden = true;
  $('canvas').hidden = false;
}

async function openExploratoryPreview() {
  if ($('open-preview').disabled || !canUseExploratoryCamera() || exploratoryPreview || trialBusy()) return;
  const video = $('video');
  const source = createCameraFrameSource({ facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } }, { video });
  const opening = { source, status: 'OPENING', onFrame: null, onDiscontinuity: null,
    authorityCheck: null, nextAuthorityCheckAt: now() };
  exploratoryPreview = opening;
  exploratoryPreviewError = null;
  paint();
  try {
    // The source is requested only here, in the trusted preview click handler. While
    // previewing, decoded video reaches the screen without any trial or analysis.
    await source.start((frame) => opening.onFrame?.(frame), (reason) => {
      if (exploratoryPreview !== opening) return;
      if (opening.onDiscontinuity) {
        opening.onDiscontinuity(reason);
      } else if (['PAGE_HIDDEN', 'STREAM_ENDED', 'STREAM_INTERRUPTED'].includes(reason)) {
        if (healthCall || activeTrialId) void abortExploratoryTrial('CLIENT_INTERRUPTED');
        else {
          closeExploratoryPreview();
          paint();
        }
      }
    });
    if (exploratoryPreview !== opening) return;
    if (!canUseExploratoryCamera() || !video.srcObject) {
      closeExploratoryPreview();
    } else {
      opening.status = 'OPEN';
      video.hidden = false;
      $('canvas').hidden = true;
    }
  } catch (error) {
    if (exploratoryPreview !== opening) return;
    closeExploratoryPreview(error?.name === 'NotAllowedError' ? '没有取得摄像头权限' : '摄像头预览不可用');
  }
  paint();
}

async function watchExploratoryPreview() {
  const preview = exploratoryPreview;
  if (!preview || preview.authorityCheck || now() < preview.nextAuthorityCheckAt) return;
  const controller = new AbortController();
  preview.authorityCheck = controller;
  preview.nextAuthorityCheckAt = now() + 1000;
  const timeout = setTimeout(() => controller.abort(), 1000);
  let message;
  try {
    const response = await fetch('/bridge/config', {
      cache: 'no-store', redirect: 'error', signal: controller.signal, headers: { 'X-D4-Page': pageId },
    });
    if (!response.ok) throw new Error('D4_CONFIG_UNAVAILABLE');
    const config = await response.json();
    if (exploratoryPreview !== preview || disposed) return;
    if (config.mode !== 'EXPLORATORY' || config.workbench?.sessionId !== workbench?.sessionId) {
      sessionAuthorityUnavailable = true;
      message = '会话已变更，已关闭摄像头。';
    } else if (config.workbench.status !== 'ACTIVE' || config.bridgeSecurityLocked || config.shuttingDown
      || config.upstreamGate?.remoteCompletionUnverified || config.upstreamGate?.recoveryRequired || config.upstreamGate?.busy) {
      // Adopt terminal or blocking state, never a normal poll response that
      // could race a trial's start acknowledgement.
      applyConfig(config);
      message = '会话或上游已停止，已关闭摄像头。';
    } else if (config.pageAuthority !== true || config.operatorScope?.confirmed !== true) {
      sessionAuthorityUnavailable = true;
      message = '当前页面的采集授权已失效，已关闭摄像头。';
    } else return;
  } catch {
    if (exploratoryPreview !== preview || disposed) return;
    sessionAuthorityUnavailable = true;
    message = '与本地 Bridge 的连接已断开，已关闭摄像头。';
  } finally {
    clearTimeout(timeout);
    preview.authorityCheck = null;
  }
  if (exploratoryPreview === preview) closeExploratoryPreview(message);
  else exploratoryPreviewError = message;
  if (healthCall || activeTrialId || LIVE.includes(state.status)) void abortExploratoryTrial('CLIENT_INTERRUPTED');
  else paint();
}

function stopCapture() {
  const old = resources;
  resources = null;
  if (old) {
    clearTimeout(old.timer);
    old.scheduler?.stop();
    old.source.stop();
    void old.adapter?.dispose();
    old.smoother.reset();
  }
  closeExploratoryPreview();
  draw.clearRect(0, 0, draw.canvas.width, draw.canvas.height);
  $('video').hidden = true;
  $('canvas').hidden = false;
  lastObservationSummary = { faceCount: null, qualityCode: null, yaw: null };
}

function abortReview() {
  const r = activeReview;
  activeReview = null;
  r?.controller.abort();
  void r?.adapter?.dispose();
}

function derivePhase(at = state) {
  if (healthCall || at.status === 'LOAD_CAMERA') return 'STARTING';
  if (trialPhase === 'REVIEWING') return 'REVIEWING';
  if (['CONFIRM', 'SUBMIT'].includes(at.status)) return at.status;
  if (resources || LIVE.includes(at.status) || ['CANCELLED', 'TIMEOUT', 'ERROR'].includes(at.status)) {
    return at.stage || 'CAPTURE';
  }
  return 'IDLE';
}

function dispatch(type, data = {}, frozen = null) {
  const previous = state;
  const reducer = session?.testType === 'B2_PASSIVE_PAD_ONLY' ? reducePadCapture : reduceCapture;
  const step = reducer(state, { type, nowMs: now(), ...data });
  state = step.state;
  if (state.hint === 'TRACK_BROKEN' && state.epoch !== previous.epoch) {
    trackResets++;
    lastResetRetained = previous.frames.length;
    lastResetFrames = state.frames.length;
  }
  if (state.status === 'CONFIRM' && previous.status !== 'CONFIRM') {
    captureDurationMs = captureStartedAt !== null ? Math.max(0, Math.round(now() - captureStartedAt)) : null;
    trialPhase = 'CONFIRMING';
  } else if (state.status === 'SUBMIT') {
    trialPhase = 'SUBMITTING';
  } else if (['WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD', 'RETURN_STABLE'].includes(state.status)) {
    trialPhase = 'CAPTURING';
  }

  // PREREGISTERED camera mode: preserve exact v3-capture-lock auto hard-stop behavior.
  if (!isExploratory() && session?.mode === 'camera') {
    if (type === 'DISCONTINUITY') {
      stopCalibration('CLIENT_INTERRUPTED', previous);
      return;
    }
    if (type === 'OBSERVATION' && ['WRONG_LEFT', 'WRONG_RIGHT', 'MULTIPLE_FACES', 'TRACK_BROKEN', 'SOURCE_CHANGED', 'ANALYSIS_GAP', 'FACE_LOST'].includes(state.hint)) {
      stopCalibration(state.hint.startsWith('WRONG_') ? 'CLIENT_AUTO_DIRECTION_CONTRADICTION' : 'CLIENT_GATE_FAILED', previous);
      return;
    }
    if (['CANCELLED', 'TIMEOUT', 'ERROR'].includes(state.status) && !['CANCEL', 'USE_PASSWORD'].includes(type)) {
      stopCalibration('CLIENT_INTERRUPTED', previous);
      return;
    }
  }

  // EXPLORATORY mode:
  // - R01: MULTIPLE_FACES / bystander detection triggers security session lock immediately (both camera and synthetic).
  // - Ordinary failures end only the current trial and preserve the session for the next trial.
  if (isExploratory() && activeTrialId) {
    if (type === 'OBSERVATION' && (state.hint === 'MULTIPLE_FACES' || (data.observation?.faceCount ?? 0) > 1)) {
      void abortExploratoryTrial('BYSTANDER_OR_UNAUTHORIZED_SUBJECT', previous);
      return;
    }
    if (session?.mode === 'camera' && type === 'DISCONTINUITY') {
      void abortExploratoryTrial('CLIENT_INTERRUPTED', previous);
      return;
    }
    if (session?.mode === 'camera' && type === 'OBSERVATION' &&
      ['WRONG_LEFT', 'WRONG_RIGHT', 'TRACK_BROKEN', 'SOURCE_CHANGED', 'ANALYSIS_GAP', 'FACE_LOST'].includes(state.hint)) {
      const reason = state.hint.startsWith('WRONG_') ? 'CLIENT_AUTO_DIRECTION_CONTRADICTION' : 'CLIENT_GATE_FAILED';
      void abortExploratoryTrial(reason, previous);
      return;
    }
    if (['TIMEOUT', 'ERROR'].includes(state.status) && !['CANCEL', 'USE_PASSWORD'].includes(type)) {
      const reason = state.status === 'TIMEOUT' ? 'CLIENT_TIMEOUT' : 'CLIENT_INTERRUPTED';
      void abortExploratoryTrial(reason, previous);
      return;
    }
  }

  if (['CANCELLED', 'TIMEOUT', 'ERROR'].includes(state.status)) {
    awaitingCamera = cameraArmed = false;
    if (!isExploratory()) $('approval').checked = false;
    clearReports();
  }
  paint();
  for (const job of step.effects) {
    switch (job.type) {
      case 'START_CAPTURE_RESOURCES':
        if (session?.mode === 'camera' && !cameraArmed) { awaitingCamera = true; paint(); }
        else startCapture();
        break;
      case 'STOP_CAPTURE_RESOURCES': stopCapture(); paint(); break;
      case 'RESET_SMOOTHER': resources?.smoother.reset({ preserveTrack: job.preserveTrack === true }); break;
      case 'CLEAR_PREVIEW': clearPreview(); break;
      case 'SHOW_PREVIEW': previewUrl = URL.createObjectURL(job.blob); $('preview').src = previewUrl; break;
      case 'CAPTURE_FRAME': return encode(job, frozen, state.policy, activeTrialToken);
      case 'ADVANCE_READY': dispatch(job.type, { epoch: job.epoch }); break;
      case 'SUBMIT': void reviewAndSubmit(job, activeTrialToken); break;
      case 'ABORT_SUBMISSION': abortReview(); break;
      default: throw new Error('DIAG_UNKNOWN_EFFECT');
    }
  }
}

async function encode({ epoch, frameId: id, stage }, frozen, policy, token) {
  try {
    if (token !== activeTrialToken || frozen?.epoch !== epoch || frozen.frameId !== id) {
      throw new Error('DIAG_FRAME_BINDING');
    }
    const blob = await encodeFrozenFrameJpeg(frozen, policy);
    if (token !== activeTrialToken) return;
    dispatch('FRAME_ENCODED', { epoch, frameId: id, stage, blob });
  } catch {
    if (token === activeTrialToken) dispatch('FRAME_ENCODE_FAILED', { epoch, frameId: id, stage });
  }
}

function onResourceError(job, reason = 'MODEL_UNAVAILABLE') {
  if (resources === job) dispatch('RESOURCE_ERROR', { reason, epoch: state.epoch });
}

async function generate(job) {
  if (resources !== job) return;
  const start = now();
  const epoch = state.epoch;
  if (session.scenario === 'track-break' && state.stage === 'FRONT' && state.frames.length === 1) session.shifted = true;
  const shift = session.scenario === 'track-break' ? (session.shifted ? 64 : -64) : 0;
  const faces = session.scenario === 'multi-face' ? 2 : 1;
  const yaw = faces === 1 && state.stage === 'TURN' ? imageYawForSyntheticAction(session.action) : 0;
  const image = await renderYawFrame(faces, job.variant++, yaw);
  try {
    if (resources !== job) return;
    if (epoch === state.epoch) {
      const canvas = new OffscreenCanvas(image.width, image.height);
      const identityTint = session.scenario === 'identity-a' ? 1 : session.scenario === 'identity-b' ? -1 : 0;
      const ctx = canvas.getContext('2d', { willReadFrequently: identityTint !== 0 });
      ctx.fillStyle = '#7c8589';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, shift, 0);
      if (identityTint) tintSyntheticIdentity(ctx, canvas.width, canvas.height, identityTint);
      draw.drawImage(canvas, 0, 0, draw.canvas.width, draw.canvas.height);
      const ts = now();
      job.source.push({ source: canvas, mediaTimeMs: ts, timestampMs: ts });
    }
  } finally { image.close(); }
  if (resources === job) {
    job.timer = setTimeout(
      () => void generate(job).catch(() => onResourceError(job)),
      Math.max(0, 1000 / GUIDE.analysisHz - (now() - start)),
    );
  }
}

function tintSyntheticIdentity(ctx, width, height, direction) {
  const image = ctx.getImageData(0, 0, width, height);
  const pixels = image.data;
  for (let i = 0; i < pixels.length; i += 4) {
    // Opposite low-intensity RGB tints with essentially unchanged BT.601 luma.
    // Start from a common luma so the original procedural skin colour is not a hidden identity input.
    const y = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
    const k = direction * Math.min(1, y / 9, (255 - y) / 9);
    pixels[i] = y + 9 * k;
    pixels[i + 1] = y - 3 * k;
    pixels[i + 2] = y - 8 * k;
  }
  ctx.putImageData(image, 0, 0);
}

function startCapture() {
  const mode = session.mode;
  const fromCamera = mode === 'camera';
  const preview = isExploratory() && fromCamera ? session.cameraPreview : null;
  if (!preview) stopCapture();
  const permitted = !fromCamera || (
    allowCamera && cameraArmed && !isSessionLocked() && (isExploratory()
      ? !!activeTrialId && canUseExploratoryCamera() && exploratoryPreview === preview && preview?.status === 'OPEN'
      : $('approval').checked && !!calibration?.captureInProgress)
  );
  cameraArmed = awaitingCamera = false;
  if (!permitted) { dispatch('RESOURCE_ERROR', { reason: 'CAMERA_PERMISSION_DENIED' }); return; }
  const source = preview ? {
    start(onFrame, onDiscontinuity) {
      if (exploratoryPreview !== preview) throw new Error('CAPTURE_UNAVAILABLE');
      preview.onFrame = onFrame;
      preview.onDiscontinuity = onDiscontinuity;
    },
    stop() {
      if (exploratoryPreview === preview) closeExploratoryPreview();
    },
  } : fromCamera
    ? createCameraFrameSource({ facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } }, { video: $('video') })
    : createSyntheticFrameSource();
  const job = { source, smoother: createPoseSmoother(), variant: 0, timer: null };
  resources = job;
  captureStartedAt = now();
  captureDurationMs = null;
  trialPhase = 'CAPTURING';
  $('video').hidden = !fromCamera;
  $('canvas').hidden = fromCamera;
  paint();
  void (async () => {
    job.adapter = createMediaPipeWorkerAdapter({ quality: GUIDE.quality });
    await job.adapter.ready();
    if (resources !== job) return;
    job.scheduler = createFrameScheduler({
      frameSource: source,
      getEpoch: () => state.epoch,
      allocateFrameId: () => ++frameId,
      minIntervalMs: fromCamera ? 1000 / GUIDE.analysisHz : 0,
      analyze: (frame) => job.adapter.analyze(frame),
      onResult: (observation, frozen) => {
        if (resources !== job) return;
        const smoothed = job.smoother.update(toImageAxisObservation(observation), now());
        lastObservationSummary = {
          faceCount: smoothed.faceCount,
          qualityCode: smoothed.quality?.code ?? null,
          yaw: smoothed.rawPose?.yaw ?? null,
        };
        dispatch('OBSERVATION', { epoch: frozen.epoch, observation: smoothed }, frozen);
      },
      onDiscontinuity: (reason) => { if (resources === job) dispatch('DISCONTINUITY', { reason }); },
      onError: () => onResourceError(job),
    });
    await job.scheduler.start();
    if (resources !== job) return;
    dispatch('SOURCE_READY', { epoch: state.epoch });
    if (!fromCamera) await generate(job);
  })().catch((err) => onResourceError(
    job,
    err?.name === 'NotAllowedError' ? 'CAMERA_PERMISSION_DENIED'
      : job.scheduler && fromCamera ? 'CAPTURE_UNAVAILABLE' : 'MODEL_UNAVAILABLE',
  ));
}

function stageOf(faceCount, rawPose, action) {
  if (faceCount !== 1 || !rawPose || !Number.isFinite(rawPose.yaw)) return 'INTERMEDIATE';
  if (action === 'NONE') return Math.abs(rawPose.yaw) <= GUIDE.frontYawEnter ? 'FRONTAL' : 'INTERMEDIATE';
  const yaw = rawPose.yaw * GUIDE.yawSignForTurnLeft * (action === 'TURN_LEFT' ? 1 : -1);
  if (Math.abs(yaw) <= GUIDE.frontYawEnter) return 'FRONTAL';
  if (yaw <= -GUIDE.turnYawEnterMin) return 'REVERSE_TURN';
  if (yaw >= GUIDE.turnYawEnterMin && yaw <= GUIDE.turnYawEnterMax) return 'TARGET_TURN';
  return 'INTERMEDIATE';
}

function activeTrialScope() {
  const testType = session?.testType ?? 'A_POSE_CAPTURE';
  return {
    module: session?.module ?? 'A_POSE_CAPTURE', testType,
    sampleCategory: session?.sampleCategory ?? 'SYNTHETIC_FIXTURE',
    resultScope: RESULT_SCOPE_BY_TEST_TYPE[testType],
  };
}

function buildFallbackResultCard(action, receipt, httpStatus, reviewMs, transportMs) {
  const scope = activeTrialScope();
  const frameTarget = expectedFramesForTestType(scope.testType);
  const pad = receipt?.gates?.passivePad;
  const gates = Object.fromEntries(
    ['quality', 'directionAndAction', 'continuity', 'passivePad', 'alignmentAndEmbedding']
      .map((k) => [k, receipt?.gates?.[k]?.status ?? 'NOT_RUN']),
  );
  const stat = (key) => {
    const rows = receipt?.sameFrameComparison?.frames;
    const out = { match: 0, mismatch: 0, notCompared: frameTarget };
    if (!Array.isArray(rows) || rows.length !== frameTarget) return out;
    for (const row of rows) {
      if (row[key] === true) { out.match++; out.notCompared--; }
      if (row[key] === false) { out.mismatch++; out.notCompared--; }
    }
    return out;
  };
  return {
    ...scope,
    diagnosticRuleVersion: DIAGNOSTIC_RULE_STRICT,
    backendGateOutcome: ['PASS', 'REJECT'].includes(receipt?.overallStatus) ? receipt.overallStatus : 'NOT_RUN',
    fullLivenessChainCompleted: receipt?.fullLivenessChainCompleted === true
      || Object.values(gates).every((status) => status === 'PASS'),
    failureCategory: receipt?.failureCategory ?? null,
    versions: receipt?.versions ?? null,
    passivePassedCount: pad?.fusion?.passedCount ?? pad?.passedCount,
    passivePadDetail: {
      fusionStatus: pad?.fusion?.status ?? pad?.status,
      v1seStatus: pad?.minifasnetV1se?.status,
      v2Status: pad?.minifasnetV2?.status,
      v1sePassedCount: pad?.minifasnetV1se?.passedCount,
      v2PassedCount: pad?.minifasnetV2?.passedCount,
      evaluatedCount: pad?.fusion?.evaluatedCount ?? pad?.evaluatedCount,
    },
    trialId: activeTrialId,
    number: currentTrials().length + 1,
    physicalAction: action,
    overallResult: receipt?.overallStatus === 'PASS' ? 'PASS' : receipt?.overallStatus === 'REJECT' ? 'REJECT' : 'UNKNOWN_RESULT',
    httpStatus,
    publicErrorCode: receipt?.publicErrorCode ?? null,
    captureDurationMs,
    reviewDurationMs: reviewMs,
    transportDurationMs: transportMs,
    frameCount: receipt?.gates?.quality?.totalFrameCount ?? frameTarget,
    validFrameCount: receipt?.gates?.quality?.validFrameCount ?? null,
    gates,
    comparison: {
      faceCount: stat('faceCountMatches'),
      stageClass: stat('stageClassMatches'),
      directionSign: stat('directionSignMatches'),
    },
    stopReason: receipt?.overallStatus === 'PASS' ? null : (receipt?.publicErrorCode ?? 'UNKNOWN_RESULT'),
    stopSource: receipt?.overallStatus === 'PASS' ? null : 'UPSTREAM',
    stopPhase: receipt?.overallStatus === 'PASS' ? null : 'SUBMIT',
  };
}

async function reviewAndSubmit({ epoch, frames, policy }, token) {
  const { action, testType, module, replaceExisting, mode: sourceMode } = session;
  const isLiveness = module === 'B_LIVENESS';
  const isIdentity = module === 'C_ENROLL_VERIFY';
  const enroll = testType === 'C1_TEMPORARY_ENROLL';
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  const frameTarget = expectedFramesForTestType(testType);
  const scope = activeTrialScope();
  const trialIdForSubmit = activeTrialId;
  const r = { controller: new AbortController(), adapter: null };
  activeReview = r;
  const live = () => activeReview === r && token === activeTrialToken && state.epoch === epoch && state.status === 'SUBMIT';
  trialPhase = 'REVIEWING';
  paint();
  const reviewStart = now();
  let reviewDurationMs = null;
  let uploadStarted = false;
  try {
    if (frames.length !== frameTarget || (padOnly && frames.some(({ stage }) => stage !== 'FRONT'))) {
      throw new Error('DIAG_FRAME_SEQUENCE_INVALID');
    }
    r.adapter = createMediaPipeWorkerAdapter({ quality: GUIDE.quality });
    await r.adapter.ready();
    const rows = [];
    for (const [frameIndex, { blob }] of frames.entries()) {
      if (!live()) return;
      const bitmap = await createImageBitmap(blob);
      try {
        if (!live()) return;
        const ts = now();
        const obs = toImageAxisObservation(await r.adapter.analyze({
          frameId: ++frameId, epoch, timestampMs: ts, mediaTimeMs: ts, source: bitmap,
        }));
        if (!live()) return;
        // R01: Re-check multi-face on the encoded JPEG before any upload. Refuse upload, clear frames, lock session.
        if (obs.faceCount > 1) {
          reviewDurationMs = Math.max(0, Math.round(now() - reviewStart));
          await r.adapter.dispose();
          r.adapter = null;
          if (!live()) return;
          if (isExploratory()) {
            void abortExploratoryTrial('BYSTANDER_OR_UNAUTHORIZED_SUBJECT', state, {
              phaseOverride: 'REVIEWING',
              reviewDurationMs,
              explicitTrialId: trialIdForSubmit,
            });
          } else if (session?.mode === 'camera') {
            stopCalibration('CLIENT_GATE_FAILED', state);
          } else {
            trialPhase = 'ABORTED';
            leave('CANCEL');
            state = { ...state, hint: 'MULTIPLE_FACES' };
            paint();
          }
          return;
        }
        rows.push({
          frameIndex,
          width: bitmap.width,
          height: bitmap.height,
          bytes: blob.size,
          faceCount: obs.faceCount,
          bbox: obs.bbox,
          rawPose: obs.rawPose,
          quality: { code: obs.quality.code },
          stageClass: stageOf(obs.faceCount, obs.rawPose, action),
        });
      } finally { bitmap.close(); }
    }
    await r.adapter.dispose();
    r.adapter = null;
    if (!live()) return;
    reviewDurationMs = Math.max(0, Math.round(now() - reviewStart));
    trialPhase = 'SUBMITTING';
    paint();

    const summary = JSON.stringify(rows);
    const metaBytes = new TextEncoder().encode(summary).length;
    const estimated = validateJpegBudget(frames, policy, { challengeId: action }) + 256 + metaBytes
      + (isLiveness ? 256 + testType.length : 0);
    if (estimated > policy.maxRequestBytes) throw new Error('DIAG_REQUEST_LIMIT');
    const body = new FormData();
    if (isLiveness) body.append('testType', testType);
    body.append('expectedAction', action);
    body.append('clientSummary', summary);
    frames.forEach(({ blob }, n) => body.append('frames', blob, `frame-${String(n).padStart(3, '0')}.jpg`));

    const reqHeaders = {};
    if (sourceMode === 'camera' || isExploratory()) reqHeaders['X-D4-Page'] = pageId;
    if (isExploratory() && trialIdForSubmit) reqHeaders['X-D4-Trial-Id'] = trialIdForSubmit;
    if (captureDurationMs !== null) reqHeaders['X-D4-Capture-Ms'] = String(captureDurationMs);
    if (reviewDurationMs !== null) reqHeaders['X-D4-Review-Ms'] = String(reviewDurationMs);
    if (isIdentity && enroll) reqHeaders['X-D4-Replace-Existing'] = String(replaceExisting);

    uploadStarted = true;
    const netStart = now();
    const endpoint = isIdentity ? IDENTITY_API + (enroll ? 'enroll' : 'verify')
      : isLiveness ? '/bridge/diag/liveness/analyze' : '/bridge/diag/analyze';
    const response = await fetch(endpoint, {
      method: 'POST',
      body,
      cache: 'no-store',
      redirect: 'error',
      signal: r.controller.signal,
      headers: reqHeaders,
    });
    const transportMs = Math.max(0, Math.round(now() - netStart));
    const receipt = await response.json();
    if (!live()) return;
    if (isIdentity ? (receipt.workbenchTrial?.trialId !== trialIdForSubmit || receipt.workbenchTrial?.testType !== testType)
      : (!['PASS', 'REJECT'].includes(receipt.overallStatus) || !receipt.gates)) throw new Error('DIAG_RESPONSE_INVALID');

    $('client-summary').textContent = JSON.stringify(rows, null, 2);
    $('result').textContent = JSON.stringify(receipt, null, 2);

    latestTrialResult = receipt.workbenchTrial ?? buildFallbackResultCard(action, receipt, response.status, reviewDurationMs, transportMs);
    trialPhase = latestTrialResult.overallResult === 'UNKNOWN_RESULT' ? 'UNKNOWN_RESULT' : 'RESULT';
    activeTrialId = null;
    // An enroll may have changed the template. Do not enable another enroll from cached status
    // while the response and asynchronous status refresh are being applied.
    if (isIdentity && enroll) identityTemplate = null;

    if (!isExploratory() && session?.mode === 'camera') {
      calibration = { ...calibration, nextAction: null };
    }
    dispatch('SUBMIT_RESULT', { epoch, result: { httpStatus: response.status, code: receipt.publicErrorCode } });
    await refreshConfig(false, token);
    if (isIdentity && token === activeTrialToken) void runIdentityTemplateOperation('status');
  } catch {
    if (!live()) return;
    if (!uploadStarted) {
      // R03-3: Pre-upload review failure must abort and release the active trial (ABORTED), never report post-submit UNKNOWN_RESULT.
      reviewDurationMs ??= Math.max(0, Math.round(now() - reviewStart));
      if (isExploratory()) {
        void abortExploratoryTrial('CLIENT_REVIEW_FAILED', state, {
          phaseOverride: 'REVIEWING',
          reviewDurationMs,
          explicitTrialId: trialIdForSubmit,
        });
      } else if (session?.mode === 'camera') {
        stopCalibration('CLIENT_INTERRUPTED', state);
      } else {
        trialPhase = 'ABORTED';
        latestTrialResult = {
          ...scope,
          trialId: trialIdForSubmit,
          number: currentTrials().length + 1,
          physicalAction: action,
          overallResult: 'ABORTED',
          outcome: 'ABORTED',
          httpStatus: null,
          publicErrorCode: null,
          captureDurationMs,
          reviewDurationMs,
          transportDurationMs: null,
          frameCount: null,
          validFrameCount: null,
          gates: {
            quality: 'NOT_RUN', directionAndAction: 'NOT_RUN', continuity: 'NOT_RUN',
            passivePad: 'NOT_RUN', alignmentAndEmbedding: 'NOT_RUN',
          },
          comparison: {
            faceCount: { match: 0, mismatch: 0, notCompared: 6 },
            stageClass: { match: 0, mismatch: 0, notCompared: 6 },
            directionSign: { match: 0, mismatch: 0, notCompared: 6 },
          },
          stopReason: 'CLIENT_REVIEW_FAILED',
          stopSource: 'CLIENT_AUTOMATIC',
          stopPhase: 'REVIEWING',
        };
        leave('CANCEL');
        state = { ...state, hint: 'CLIENT_REVIEW_FAILED' };
        paint();
      }
      return;
    }
    clearReports();
    $('result').textContent = 'DIAGNOSTIC_UNAVAILABLE';
    latestTrialResult = {
      ...scope,
      trialId: trialIdForSubmit,
      number: currentTrials().length + 1,
      physicalAction: action,
      overallResult: 'UNKNOWN_RESULT',
      outcome: 'UPSTREAM_UNAVAILABLE',
      ...(isIdentity ? { identityOutcome: 'SERVICE_UNAVAILABLE', identityComparisonStatus: 'NOT_RUN' } : {}),
      httpStatus: 0,
      publicErrorCode: 'D4_DIAGNOSTIC_UNAVAILABLE',
      captureDurationMs,
      reviewDurationMs,
      transportDurationMs: null,
      frameCount: frameTarget,
      validFrameCount: null,
      gates: {
        quality: 'NOT_RUN', directionAndAction: 'NOT_RUN', continuity: 'NOT_RUN',
        passivePad: 'NOT_RUN', alignmentAndEmbedding: 'NOT_RUN',
      },
      comparison: {
        faceCount: { match: 0, mismatch: 0, notCompared: frameTarget },
        stageClass: { match: 0, mismatch: 0, notCompared: frameTarget },
        directionSign: { match: 0, mismatch: 0, notCompared: frameTarget },
      },
      stopReason: 'UPSTREAM_UNREACHABLE',
      stopSource: 'UPSTREAM',
      stopPhase: 'SUBMIT',
    };
    trialPhase = 'UNKNOWN_RESULT';
    activeTrialId = null;
    if (isIdentity && enroll) identityTemplate = null;
    dispatch('SUBMIT_RESULT', { epoch, result: { httpStatus: 0, code: 'DIAGNOSTIC_UNAVAILABLE' } });
    if (!isExploratory() && session?.mode === 'camera') stopCalibration('CLIENT_INTERRUPTED');
    else {
      await refreshConfig(false, token);
      if (isIdentity && token === activeTrialToken) {
        const recorded = currentTrials().find((trial) => trial.trialId === trialIdForSubmit);
        if (recorded) latestTrialResult = recorded;
        paint();
        void runIdentityTemplateOperation('status');
      }
    }
  } finally {
    if (activeReview === r) activeReview = null;
    await r.adapter?.dispose();
  }
}

async function checkUpstreamHealth(signal) {
  const seq = ++healthSeq;
  let response, health;
  try {
    response = await fetch('/bridge/diag/health', { cache: 'no-store', redirect: 'error', signal });
    health = await response.json();
  } catch (error) {
    if (seq === healthSeq && !signal?.aborted) {
      upstreamDiagnosticRuleMismatch = false;
      lastHealth = null;
    }
    throw error;
  }
  if (seq !== healthSeq) return null;
  upstreamDiagnosticRuleMismatch = health.publicErrorCode === 'DIAGNOSTIC_RULE_VERSION_MISMATCH';
  lastHealth = response.ok && health.status === 'UP' ? health : null;
  if (!response.ok || health.status !== 'UP') throw new Error('DIAG_MODE_UNAVAILABLE');
  if (isExploratory()) {
    upstreamGate = {
      ...upstreamGate,
      busy: health.upstreamBusy === true,
      recoveryRequired: health.recoveryRequired === true,
      remoteCompletionUnverified: health.remoteCompletionUnverified ?? upstreamGate.remoteCompletionUnverified,
      healthUpDoesNotConfirmRemoteIdle: health.healthUpDoesNotConfirmRemoteIdle ?? upstreamGate.healthUpDoesNotConfirmRemoteIdle,
    };
  }
  $('upstream').textContent = health.upstreamBusy
    ? `${health.status} (${health.mode} · 旧请求退出中)`
    : `${health.status} (${health.mode})`;
  return health;
}

async function startSession(mode) {
  if (disposed || trialBusy() || sessionOperation || isSessionLocked() || !hasCapturePanel()) return;
  if (isExploratory() && upstreamUnavailable()) return;
  const cameraPreview = isExploratory() && mode === 'camera' ? exploratoryPreview : null;
  if (mode === 'camera' && (!allowCamera || (isExploratory()
    ? !canUseExploratoryCamera() || cameraPreview?.status !== 'OPEN'
    : !$('approval').checked || !calibration?.nextAction))) return;
  if (mode === 'synthetic' && allowCamera) return;
  const testType = testTypeSelected();
  if (!canStartIdentityTrial(testType)) return;
  const replaceExisting = testType === 'C1_TEMPORARY_ENROLL' && !$('identity-replace').disabled && $('identity-replace').checked;
  $('identity-replace').checked = false;

  const token = ++activeTrialToken;
  const controller = new AbortController();
  healthCall = controller;
  trialPhase = 'STARTING';
  clearReports();
  clearPreview();
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  const module = activeModule;
  const sampleCategory = mode === 'camera' ? 'LIVE_HUMAN' : 'SYNTHETIC_FIXTURE';
  const action = padOnly ? 'NONE'
    : !isExploratory() && mode === 'camera' ? calibration.nextAction : $('action').value;
  session = { action, mode, module, testType, sampleCategory, replaceExisting, cameraPreview,
    scenario: mode === 'camera' ? 'normal' : $('scenario').value, shifted: false };
  trackResets = lastResetRetained = lastResetFrames = 0;
  captureStartedAt = null;
  captureDurationMs = null;
  $('upstream').textContent = '检测中...';
  paint();

  try {
    // R03-2: Wait for any in-flight abort from a just-cancelled trial to finish releasing Bridge state.
    if (pendingAbort) {
      await pendingAbort.catch(() => {});
      if (healthCall !== controller || token !== activeTrialToken || disposed || isSessionLocked()) {
        if (healthCall === controller) { healthCall = null; trialPhase = 'IDLE'; paint(); }
        return;
      }
    }

    const health = await checkUpstreamHealth(controller.signal);
    if (healthCall !== controller || token !== activeTrialToken) return;
    const expectedUpstream = mode === 'camera' ? 'ISOLATED_MODELS' : 'SYNTHETIC_FIXTURE';
    if (!health || health.mode !== expectedUpstream) throw new Error('DIAG_MODE_UNAVAILABLE');
    if (isExploratory() && upstreamUnavailable()) {
      throw new Error('DIAG_UPSTREAM_BUSY');
    }

    if (isExploratory()) {
      const startSeq = ++configSeq;
      const reserved = await postWorkbench('trial/start', {
        'X-D4-Action': action,
        'X-D4-Module': module,
        ...(module === 'A_POSE_CAPTURE' ? {} : { 'X-D4-Test-Type': testType, 'X-D4-Sample-Category': sampleCategory }),
      }, { signal: controller.signal });
      const reservedTrialId = reserved?.workbench?.activeTrial?.trialId ?? null;
      // R03-5: If user cancelled before start acknowledgement arrived, explicitly release the orphaned Bridge trial.
      if (healthCall !== controller || token !== activeTrialToken || disposed) {
        if (reservedTrialId && !disposed) {
          void postWorkbench('trial/abort', {
            'X-D4-Trial-Id': reservedTrialId,
            'X-D4-Stop-Reason': 'OPERATOR_STOPPED',
            'X-D4-Stop-Phase': 'STARTING',
          }, { keepalive: true }).catch(() => {});
        }
        return;
      }
      if (!reservedTrialId || reserved.workbench.status !== 'ACTIVE') {
        throw new Error('DIAG_CAPTURE_NOT_RESERVED');
      }
      if (!applyConfig(reserved, startSeq) || healthCall !== controller || token !== activeTrialToken) {
        void postWorkbench('trial/abort', {
          'X-D4-Trial-Id': reservedTrialId,
          'X-D4-Stop-Reason': 'OPERATOR_STOPPED',
          'X-D4-Stop-Phase': 'STARTING',
        }, { keepalive: true }).catch(() => {});
        if (healthCall !== controller || token !== activeTrialToken) return;
        throw new Error('DIAG_CAPTURE_NOT_RESERVED');
      }
      activeTrialId = reservedTrialId;
    } else if (mode === 'camera') {
      const startSeq = ++configSeq;
      const reserved = await postCalibration('start', { 'X-D4-Action': action }, { signal: controller.signal });
      if (healthCall !== controller || token !== activeTrialToken || calibration?.stopped || disposed) return;
      if (!reserved?.calibration?.captureInProgress || reserved.calibration.stopped) throw new Error('DIAG_CAPTURE_NOT_RESERVED');
      applyConfig(reserved, startSeq);
    }

    healthCall = null;
    $('upstream').textContent = health.mode;
    cameraArmed = mode === 'camera';
    const wall = Date.now();
    dispatch('START', {
      challenge: {
        challengeId: crypto.randomUUID(),
        purpose: 'ENROLL',
        action,
        expiresAt: wall + 120_000,
        capturePolicy: padOnly ? { ...POLICY, targetFrames: 3, maxFrames: 3 } : POLICY,
      },
      serverTimestamp: wall,
    });
  } catch (err) {
    if (controller.signal.aborted || token !== activeTrialToken) return;
    healthCall = null;
    activeTrialId = null;
    if (cameraPreview) closeExploratoryPreview();
    trialPhase = 'IDLE';
    if (!isExploratory()) $('approval').checked = false;
    state = {
      ...state,
      status: 'ERROR',
      hint: err?.message === 'DIAG_UPSTREAM_BUSY' ? 'UPSTREAM_BUSY' : 'DIAGNOSTIC_UNAVAILABLE',
    };
    paint();
    if (!isExploratory() && mode === 'camera') stopCalibration('CLIENT_INTERRUPTED');
    else await refreshConfig(false, token);
  }
}

function leave(type) {
  activeTrialToken++;
  healthCall?.abort();
  healthCall = null;
  awaitingCamera = cameraArmed = false;
  stopCapture();
  abortReview();
  clearPreview();
  clearReports();
  if (!isExploratory()) $('upstream').textContent = '';
  if (LIVE.includes(state.status)) dispatch(type);
  else {
    state = { ...createCaptureState(), epoch: state.epoch + 1, status: 'CANCELLED', hint: type };
    paint();
  }
  if (!isExploratory()) $('approval').checked = false;
  paint();
}

function applyConfig(value, seq = ++configSeq, replacesSessionId = null) {
  if (disposed || seq < lastAppliedConfigSeq) return false;
  const incomingMode = value?.mode === 'EXPLORATORY' ? 'EXPLORATORY' : 'PREREGISTERED';
  if (incomingMode === 'PREREGISTERED' && calibration?.stopped) return false;
  if (incomingMode === 'EXPLORATORY') {
    const incoming = value?.workbench;
    if (!incoming?.sessionId) return false;
    const differentSession = workbench?.sessionId && incoming.sessionId !== workbench.sessionId;
    const replacement = differentSession && workbench.sessionId === replacesSessionId && incoming.status === 'ACTIVE';
    // A terminal session cannot be rearmed by a late ACTIVE response. Only our
    // explicit new-session request may replace its ID and reset the browser view.
    if (differentSession && !replacement) {
      sessionAuthorityUnavailable = true;
      if (healthCall || activeTrialId || LIVE.includes(state.status)) {
        activeTrialId = null;
        leave('CANCEL');
      } else {
        closeExploratoryPreview();
        paint();
      }
      return false;
    }
    if (!replacement && TERMINAL_WORKBENCH_STATUSES.has(workbench?.status) && incoming.status === 'ACTIVE') return false;
    if (replacement) resetExploratorySessionView();
    workbench = incoming;
    operatorScope = value.operatorScope ?? null;
    bridgeSecurityLocked = value.bridgeSecurityLocked === true;
    bridgeShuttingDown = value.shuttingDown === true;
    sessionAuthorityUnavailable = incoming.status === 'ACTIVE' && value.pageAuthority === false;
  } else {
    calibration = value?.calibration ?? null;
    if (value?.history) preregHistory = value.history;
  }
  if (value?.upstreamGate) upstreamGate = value.upstreamGate;
  lastAppliedConfigSeq = seq;
  runMode = incomingMode;
  allowCamera = value?.allowCamera === true;
  const enabledBusiness = isExploratory() && value?.businessAuth?.enabled === true
    && ['ISOLATED_H2', 'ISOLATED_MYSQL'].includes(value.businessAuth.profile);
  businessAuth = enabledBusiness ? { enabled: true, profile: value.businessAuth.profile, reason: null,
    ...(value.businessAuth.profile === 'ISOLATED_MYSQL'
      ? { recoveryStateConfigured: value.businessAuth.recoveryStateConfigured === true } : {}) }
    : { enabled: false, profile: null, reason: isExploratory() ? 'BUSINESS_UPSTREAM_NOT_CONFIGURED' : 'PREREGISTERED_MODE_LOCKED' };
  if (value && Object.hasOwn(value, 'diagnosticRuleVersion')) {
    configuredDiagnosticRule = DIAGNOSTIC_RULE_VERSIONS.includes(value.diagnosticRuleVersion)
      ? value.diagnosticRuleVersion : null;
  }
  if (value?.clientAssets) {
    $('meta-client-model').textContent = `MediaPipe ${value.clientAssets.mediaPipeVersion} / ${value.clientAssets.faceLandmarker}`;
  }
  if (value?.serverModels) {
    const modelLabel = isExploratory() && value.serverModels.modelVersion ? `${value.serverModels.modelVersion} · ` : '';
    $('meta-server-model').textContent = `${modelLabel}${value.serverModels.modelBundleVersion} / ${value.serverModels.policyVersion}`;
  }
  evidenceId = value?.evidenceId ?? null;
  if (isExploratory() && isSessionLocked()) {
    const wasRunning = healthCall || activeTrialId || LIVE.includes(state.status);
    activeTrialId = null;
    identityTemplate = null;
    $('identity-replace').checked = false;
    $('scope-self-only').checked = false;
    if (wasRunning) {
      trialPhase = 'ABORTED';
      leave('CANCEL');
    } else closeExploratoryPreview();
  } else if (exploratoryPreview && !canUseExploratoryCamera()) {
    closeExploratoryPreview();
  }
  paint();
  return true;
}

async function postCalibration(operation, headers = {}, options = {}) {
  const r = await fetch(`/bridge/calibration/${operation}`, {
    method: 'POST', cache: 'no-store', redirect: 'error',
    ...options,
    headers: { ...headers, 'X-D4-Page': pageId },
  });
  return r.ok ? r.json() : null;
}

async function postWorkbench(operation, headers = {}, options = {}) {
  const r = await fetch(`/bridge/workbench/${operation}`, {
    method: 'POST', cache: 'no-store', redirect: 'error',
    ...options,
    headers: { ...headers, 'X-D4-Page': pageId },
  });
  return r.ok ? r.json() : null;
}

async function runIdentityTemplateOperation(operation) {
  if (disposed || trialBusy() || isSessionLocked() || workbench?.status !== 'ACTIVE'
    || !isExploratory() || activeModule !== 'C_ENROLL_VERIFY') return;
  const clear = operation === 'clear';
  if (clear && $('identity-template-clear').disabled) return;

  const request = new AbortController();
  identityRequest = request;
  identityStatusUnavailable = false;
  $('identity-replace').checked = false;
  paint();
  try {
    const response = await fetch(IDENTITY_API + operation, {
      method: clear ? 'POST' : 'GET',
      headers: { 'X-D4-Page': pageId },
      cache: 'no-store',
      redirect: 'error',
      signal: request.signal,
    });
    if (!response.ok) throw new Error('D4_TEMPLATE_STATUS_UNAVAILABLE');
    const value = await response.json();
    if (!['TEMPLATE_ACTIVE', 'NO_TEMPLATE', 'TEMPLATE_EXPIRED'].includes(value?.status)) {
      throw new Error('D4_TEMPLATE_STATUS_UNAVAILABLE');
    }
    if (!disposed && !isSessionLocked() && activeModule === 'C_ENROLL_VERIFY') identityTemplate = value;
    if (clear) await refreshConfig();
  } catch {
    identityTemplate = null;
    identityStatusUnavailable = true;
    await refreshConfig();
  } finally {
    if (identityRequest === request) identityRequest = null;
    if (!disposed) paint();
  }
}

async function refreshConfig(initial = false, expectedToken = null, replacesSessionId = null) {
  const reqSeq = ++configSeq;
  try {
    const r = await fetch('/bridge/config', {
      cache: 'no-store', redirect: 'error',
      ...(isExploratory() && allowCamera ? { headers: { 'X-D4-Page': pageId } } : {}),
    });
    if (!r.ok || disposed) return;
    const config = await r.json();
    if (disposed) return;
    if (expectedToken !== null && expectedToken !== activeTrialToken && !TERMINAL_WORKBENCH_STATUSES.has(config?.workbench?.status)) {
      return;
    }
    if (initial && resumeWithoutInterrupt) {
      if (config.mode !== 'EXPLORATORY') return false;
      const value = await postWorkbench('page/resume').catch(() => null);
      if (value) return applyConfig(value, reqSeq, replacesSessionId);
      applyConfig({ ...config, pageAuthority: false }, reqSeq, replacesSessionId);
      $('session-action-status').textContent = '未能安全恢复工作台。请先检查原页面，等待试次与在途请求结束后再刷新。';
      return false;
    }
    if (config.mode === 'EXPLORATORY') {
      const value = initial ? await postWorkbench('page') : config;
      return !!value && applyConfig(value, reqSeq, replacesSessionId);
    }
    if (calibration?.stopped) return;
    const value = initial && config.allowCamera ? await postCalibration('page') : config;
    return !!value && applyConfig(value, reqSeq);
  } catch { /* No live camera can start without the initial Bridge plan. */ }
  return false;
}

function stopCalibration(reason, at = state) {
  if (!calibration || calibration.stopped) return;
  const phase = derivePhase(at);
  calibration = { ...calibration, nextAction: null, stopped: reason };
  trialPhase = 'ABORTED';
  leave('CANCEL');
  void postCalibration('stop', { 'X-D4-Stop-Reason': reason, 'X-D4-Stop-Phase': phase }, { keepalive: true }).catch(() => {});
}

async function abortExploratoryTrial(reason, at = state, {
  keepalive = false, phaseOverride = null, reviewDurationMs = null, explicitTrialId = null,
} = {}) {
  if (!isExploratory()) return;
  const phase = phaseOverride ?? derivePhase(at);
  const trialId = explicitTrialId ?? activeTrialId;
  const elapsedCapture = captureDurationMs ?? (captureStartedAt !== null ? Math.max(0, Math.round(now() - captureStartedAt)) : null);
  const isSecurityLock = SECURITY_LOCK_REASONS.has(reason);

  activeTrialId = null;
  trialPhase = 'ABORTED';
  if (isSecurityLock) {
    workbench = { ...(workbench ?? {}), status: 'LOCKED', lockReason: reason, activeTrial: null };
  }
  leave('CANCEL');
  const abortToken = activeTrialToken;
  const reqSeq = ++configSeq;

  const headers = {
    'X-D4-Stop-Reason': reason,
    'X-D4-Stop-Phase': phase,
    ...(trialId ? { 'X-D4-Trial-Id': trialId } : {}),
    ...(elapsedCapture !== null ? { 'X-D4-Capture-Ms': String(elapsedCapture) } : {}),
    ...(reviewDurationMs !== null ? { 'X-D4-Review-Ms': String(reviewDurationMs) } : {}),
  };

  const task = (async () => {
    try {
      const updated = await postWorkbench('trial/abort', headers, { keepalive });
      if (!updated || disposed) return;
      const incomingTerminal = TERMINAL_WORKBENCH_STATUSES.has(updated.workbench?.status);
      // R03-2: If a newer trial has already started, never let a stale abort response overwrite its phase/result.
      if (abortToken !== activeTrialToken && !incomingTerminal) return;
      applyConfig(updated, reqSeq);
      if (abortToken === activeTrialToken || incomingTerminal) {
        const last = updated.workbench?.trials?.at(-1);
        if (last && (!trialId || last.trialId === trialId)) latestTrialResult = last;
        trialPhase = updated.workbench?.status === 'ACTIVE' ? 'IDLE' : 'ABORTED';
        paint();
      }
    } catch { /* Bridge records disconnect/lock independently if unreachable */ }
  })();
  pendingAbort = task;
  try { await task; }
  finally {
    if (pendingAbort === task) {
      pendingAbort = null;
      if (!disposed) paint();
    }
  }
}

async function closeExploratorySession() {
  if (!isExploratory() || isSessionLocked() || disposed || sessionOperation) return;
  business.cancel();
  sessionOperation = 'CLOSE';
  activeTrialId = null;
  trialPhase = 'IDLE';
  workbench = { ...(workbench ?? {}), status: 'CLOSED', lockReason: 'OPERATOR_CLOSED_SESSION', activeTrial: null };
  identityTemplate = null;
  $('scope-self-only').checked = false;
  leave('CANCEL');
  const reqSeq = ++configSeq;
  try {
    const updated = await postWorkbench('session/close');
    if (!updated || !applyConfig(updated, reqSeq)) throw new Error('SESSION_CLOSE_UNCONFIRMED');
    $('session-action-status').textContent = '已结束会话。';
  } catch {
    sessionAuthorityUnavailable = true;
    await refreshConfig();
    $('session-action-status').textContent = sessionAuthorityUnavailable ? '无法确认会话是否已结束。' : '会话状态已刷新。';
  } finally {
    sessionOperation = null;
    if (!disposed) paint();
  }
}

function resetExploratorySessionView() {
  business.resetView();
  activeTrialToken++;
  activeTrialId = null;
  identityRequest?.abort();
  identityRequest = null;
  identityTemplate = null;
  identityStatusUnavailable = false;
  captureStartedAt = captureDurationMs = null;
  historyFilter = historyTestFilter = historyIdentityFilter = 'ALL';
  selectedHistoryKey = null;
  $('history-test-filter').value = 'ALL';
  $('history-identity-filter').value = 'ALL';
  for (const button of document.querySelectorAll('#history-filters .filter-btn')) {
    button.classList.toggle('is-active', button.dataset.filter === 'ALL');
  }
  $('raw-details').open = false;
  $('scope-self-only').checked = false;
  exploratoryPreviewError = null;
  activeModule = 'A_POSE_CAPTURE';
  resetCaptureSelection();
  stopCapture();
}

async function updateExploratorySession(operation) {
  const confirming = operation === 'confirm-scope';
  if (!isExploratory() || sessionOperation || disposed || (confirming
    ? $('confirm-scope').disabled || !$('scope-self-only').checked || cameraScopeConfirmed()
    : !canRenewSession())) return;
  const settings = sessionSettings(true);
  if (!settings) return;
  const previousSessionId = workbench.sessionId;
  const reqSeq = ++configSeq;
  sessionOperation = operation;
  closeExploratoryPreview();
  $('session-action-status').textContent = confirming ? '正在确认采集范围…' : '正在创建会话…';
  paint();
  try {
    const updated = await postWorkbench('session/' + operation, { 'Content-Type': 'application/json' }, {
      body: JSON.stringify(confirming ? { subjectScope: 'SELF_ONLY', ...settings } : settings),
    });
    if (!updated || (!confirming && updated.workbench?.sessionId === previousSessionId)
      || !applyConfig(updated, reqSeq, confirming ? null : previousSessionId)) throw new Error('SESSION_CHANGE_UNCONFIRMED');
    if (confirming) await refreshConfig();
    $('session-action-status').textContent = confirming ? '已确认。可以手动打开非镜像预览。' : '新会话已建立。';
  } catch {
    sessionAuthorityUnavailable = true;
    await refreshConfig(false, null, confirming ? null : previousSessionId);
    const changed = !sessionAuthorityUnavailable && (confirming ? cameraScopeConfirmed() : workbench.sessionId !== previousSessionId);
    $('session-action-status').textContent = changed ? '会话状态已刷新。'
      : confirming ? '未确认本人采集范围，请检查会话和上游状态。' : '未创建新会话，请检查会话和上游状态。';
  } finally {
    sessionOperation = null;
    if (!disposed) paint();
  }
}

function enforceExploratoryExpiry() {
  if (!isExploratory() || workbench?.status !== 'ACTIVE' || !exploratorySessionExpired()
    || expiryRefreshSessionId === workbench.sessionId) return;
  expiryRefreshSessionId = workbench.sessionId;
  if (healthCall || activeTrialId || LIVE.includes(state.status)) {
    activeTrialId = null;
    trialPhase = 'ABORTED';
    leave('CANCEL');
  } else {
    closeExploratoryPreview();
    paint();
  }
  void refreshConfig();
}

async function exportSummary(format) {
  const response = await fetch(`/bridge/workbench/export?format=${format}`, { cache: 'no-store', redirect: 'error' });
  if (!response.ok) return;
  const text = await response.text();
  const blob = new Blob([text], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `yixun-face-console-${runMode.toLowerCase()}-summary.${format}`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function selectAction(action) {
  if ($('action').disabled) return;
  $('action').value = action;
  paint();
}

function resetCaptureSelection() {
  state = { ...createCaptureState(), epoch: state.epoch + 1 };
  session = null;
  trialPhase = 'IDLE';
  latestTrialResult = null;
  $('identity-replace').checked = false;
  trackResets = lastResetRetained = lastResetFrames = 0;
  clearPreview();
  clearReports();
}

function switchModule(moduleKey) {
  if (trialBusy() || disposed || sessionOperation) return;
  const previousTest = testTypeSelected();
  activeModule = moduleKey;
  if (!hasCapturePanel()) closeExploratoryPreview();
  if (testTypeSelected() !== previousTest) resetCaptureSelection();
  paint();
  if (activeModule === 'C_ENROLL_VERIFY') void runIdentityTemplateOperation('status');
}

// Wire controls
$('test-type').onchange = (event) => {
  const selected = event.target.value;
  if (!event.target.disabled && !trialBusy() && Object.hasOwn(TEST_SCOPE_NOTE, selected) && selected !== livenessTestType) {
    livenessTestType = selected;
    resetCaptureSelection();
  }
  event.target.value = livenessTestType;
  paint();
};
$('identity-test-type').onchange = (event) => {
  const selected = event.target.value;
  if (!event.target.disabled && !trialBusy() && IDENTITY_TEST_TYPES.includes(selected) && selected !== identityTestType) {
    identityTestType = selected;
    resetCaptureSelection();
  }
  event.target.value = identityTestType;
  paint();
};
$('identity-replace').onchange = paint;
$('identity-template-refresh').onclick = () => void runIdentityTemplateOperation('status');
$('identity-template-clear').onclick = () => void runIdentityTemplateOperation('clear');
$('dir-left').onclick = () => selectAction('TURN_LEFT');
$('dir-right').onclick = () => selectAction('TURN_RIGHT');
$('action').onchange = paint;
$('approval').onchange = paint;
$('scope-self-only').onchange = paint;
$('session-ttl-min').oninput = paint;
$('session-max-trials').oninput = paint;
$('confirm-scope').onclick = (event) => {
  if (event.isTrusted) void updateExploratorySession('confirm-scope');
};
$('new-session').onclick = (event) => {
  if (event.isTrusted) void updateExploratorySession('new');
};
$('open-preview').onclick = (event) => {
  if (event.isTrusted) void openExploratoryPreview();
};
$('close-preview').onclick = (event) => {
  if (!event.isTrusted || !exploratoryPreview) return;
  if (healthCall || activeTrialId || LIVE.includes(state.status)) void abortExploratoryTrial('OPERATOR_STOPPED');
  else {
    closeExploratoryPreview();
    paint();
  }
};
$('start-camera-trial').onclick = (event) => {
  if (event.isTrusted && !$('start-camera-trial').disabled) void startSession('camera');
};

$('start').onclick = () => void startSession('synthetic');
$('camera').onclick = (event) => {
  if (!event.isTrusted || isExploratory() || !allowCamera || isSessionLocked() || !$('approval').checked) return;
  if (awaitingCamera) { cameraArmed = true; startCapture(); }
  else void startSession('camera');
};
$('confirm').onclick = (event) => {
  if (isExploratory() && allowCamera && (!event.isTrusted || isSessionLocked() || upstreamUnavailable())) return;
  dispatch('CONFIRM_SUBMIT');
};
$('recapture').onclick = (event) => {
  if (isExploratory() && allowCamera) {
    if (event.isTrusted) void abortExploratoryTrial('OPERATOR_STOPPED');
  } else if (!allowCamera) {
    captureStartedAt = now();
    captureDurationMs = null;
    dispatch('RECAPTURE');
  }
};
$('cancel').onclick = () => {
  if (isExploratory()) void abortExploratoryTrial('OPERATOR_STOPPED');
  else if (allowCamera) stopCalibration('OPERATOR_STOPPED');
  else { trialPhase = 'IDLE'; leave('CANCEL'); }
};
$('password').onclick = () => {
  if (isExploratory()) void abortExploratoryTrial('OPERATOR_STOPPED');
  else if (allowCamera) stopCalibration('OPERATOR_STOPPED');
  else { trialPhase = 'IDLE'; leave('USE_PASSWORD'); }
};
$('stop-calibration').onclick = (event) => {
  if (!event.isTrusted) return;
  if (isExploratory()) void abortExploratoryTrial(testTypeSelected() === 'B2_PASSIVE_PAD_ONLY' ? 'OPERATOR_STOPPED' : 'OPERATOR_DIRECTION_MISMATCH');
  else stopCalibration('OPERATOR_DIRECTION_MISMATCH');
};
$('security-lock').onclick = (event) => {
  if (!event.isTrusted || !isExploratory()) return;
  void abortExploratoryTrial('BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
};
$('close-session').onclick = (event) => {
  if (event.isTrusted) void closeExploratorySession();
};
$('check-health').onclick = async () => {
  $('upstream').textContent = '检测中...';
  try {
    await checkUpstreamHealth();
    paint();
  } catch {
    $('upstream').textContent = '不可用 (DISCONNECTED)';
    closeExploratoryPreview();
    paint();
  }
  if (isExploratory()) await refreshConfig();
};
$('export-json').onclick = () => void exportSummary('json');
$('export-csv').onclick = () => void exportSummary('csv');

for (const tab of document.querySelectorAll('.module-nav .nav-tab')) {
  tab.onclick = () => switchModule(tab.dataset.module);
}
for (const btn of document.querySelectorAll('#history-filters .filter-btn')) {
  btn.onclick = () => {
    historyFilter = btn.dataset.filter;
    for (const other of document.querySelectorAll('#history-filters .filter-btn')) {
      other.classList.toggle('is-active', other === btn);
    }
    paint();
  };
}
$('history-test-filter').onchange = (event) => {
  historyTestFilter = event.target.value;
  selectedHistoryKey = null;
  paint();
};
$('history-identity-filter').onchange = (event) => {
  historyIdentityFilter = event.target.value;
  selectedHistoryKey = null;
  paint();
};

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (isExploratory() && !disposed) paint();
    return;
  }
  business.cancel();
  if (isExploratory() && (healthCall || LIVE.includes(state.status) || activeTrialId)) {
    void abortExploratoryTrial('CLIENT_INTERRUPTED');
  } else if (allowCamera && (healthCall || LIVE.includes(state.status))) {
    stopCalibration('CLIENT_INTERRUPTED');
  } else {
    leave('CANCEL');
  }
});

const ticker = setInterval(() => {
  enforceExploratoryExpiry();
  if (exploratoryPreview) void watchExploratoryPreview();
  if (LIVE.includes(state.status)) dispatch('TICK');
}, 100);

window.addEventListener('pagehide', () => {
  disposed = true;
  business.cancel();
  identityRequest?.abort();
  clearInterval(ticker);
  if (isExploratory() && activeTrialId) {
    void abortExploratoryTrial('CLIENT_INTERRUPTED', state, { keepalive: true });
  } else if (allowCamera && calibration && !calibration.stopped) {
    stopCalibration('CLIENT_INTERRUPTED');
  } else {
    leave('CANCEL');
  }
}, { once: true });

void refreshConfig(true);
paint();
