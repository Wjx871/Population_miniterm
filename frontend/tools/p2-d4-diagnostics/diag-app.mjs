import {
  CANDIDATE_CAPTURE_CONFIG as GUIDE, createCaptureState, reduceCapture, createSyntheticFrameSource,
  createCameraFrameSource, createFrameScheduler, createMediaPipeWorkerAdapter, createPoseSmoother,
  encodeFrozenFrameJpeg, validateJpegBudget,
} from '/core/index.js';
import { renderYawFrame } from '/d2/render-yaw.mjs';
import { imageYawForSyntheticAction, toImageAxisObservation } from './diag-direction.mjs';

const $ = id => document.getElementById(id);
const now = () => performance.now();
const calibrationPage = crypto.randomUUID();
const draw = $('canvas').getContext('2d');
const POLICY = Object.freeze({ targetFrames: 6, captureIntervalMs: 500, maxFrames: 8, maxWidth: 640,
  maxHeight: 480, maxFrameBytes: 204800, maxRequestBytes: 3145728 });
const LIVE = ['LOAD_CAMERA', 'WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD', 'RETURN_STABLE', 'READY', 'CONFIRM', 'SUBMIT'];
const HINT = {
  IDLE: '请选择动作。', LOAD_CAMERA: '准备姿态适配器和帧源。', FACE_FORWARD: '请正视镜头。',
  TURN_LEFT: '向自己左肩方向轻转；非镜像画面里鼻尖往画面右侧。', TURN_RIGHT: '向自己右肩方向轻转；非镜像画面里鼻尖往画面左侧。', RETURN_FORWARD: '请回正。', HOLD: '保持不动。',
  TRACK_BROKEN: '单脸追踪中断，已清除这一组，请重新正视。', NO_FACE: '请进入取景框。', MULTIPLE_FACES: '请保持单人出镜。',
  TOO_CLOSE: '请稍微远离摄像头。', TOO_FAR: '请稍微靠近摄像头。', OUT_OF_BOUNDS: '请移回取景框内。', OFF_CENTER: '请居中。',
  LOW_LIGHT: '请增加光线。', TOO_BRIGHT: '请减少直射光。', POOR_LIGHTING: '请调整光照。', BLURRY: '请保持清晰。',
  TURN_TOO_FAR: '转头幅度过大，请稍微回一点。', WRONG_LEFT: '检测方向与左转指令不符。',
  WRONG_RIGHT: '检测方向与右转指令不符。', LOW_QUALITY: '请调整光照、姿势和清晰度。',
  ANALYSIS_GAP: '帧分析断档，请重新正视。', FACE_LOST: '持续失脸，请重新正视。', SOURCE_CHANGED: '帧源发生变化，请重新采集。',
  STREAM_ENDED: '帧流结束，本组已清除。', STREAM_INTERRUPTED: '帧流中断，本组已清除。', PAGE_HIDDEN: '页面离开前台，本组已清除。',
  ENCODE_RETRY: '本帧不能编码，等待下一新帧。', CONFIRM: '确认前不会发送图片。', SUBMIT: '正在复核编码后 JPEG 并运行诊断。',
  RESULT: '请查看逐帧结果和子门禁。', CANCEL: '已取消并清除。', USE_PASSWORD: '已清除，请使用密码入口。',
  CHALLENGE_OR_CAPTURE_BUDGET: '本轮已超时，请重新开始。', CAMERA_PERMISSION_DENIED: '未取得相机权限。',
  CAPTURE_UNAVAILABLE: '采集帧源不可用。', MODEL_UNAVAILABLE: '引导 Worker 不可用。',
  NO_PROGRESS: '尚未有采集进展。', STAGE_SOFT_LIMIT: '长时间未达标，可以取消后重试。',
  DIAGNOSTIC_UNAVAILABLE: '诊断服务不可用，或与所选采集模式不匹配。',
  AWAIT_CAMERA: '重拍已经清除旧序列。请再次点击「开启真实摄像头」。',
};

let state = createCaptureState();
let session = null;
let cameraArmed = false;
let awaitingCamera = false;
let allowCamera = false;
let calibration = null;
let evidenceId = null;
let healthCall = null;
let resources = null;
let activeReview = null;
let previewUrl = null;
let frameId = 0;
let trackResets = 0;
let lastResetRetained = 0;
let lastResetFrames = 0;
let disposed = false;

function paint() {
  const busy = !!healthCall || LIVE.includes(state.status);
  $('state').textContent = healthCall ? 'CHECKING_DIAGNOSTIC' : state.status;
  Object.assign($('state').dataset, { epoch: String(state.epoch), stage: state.stage, captureActive: String(!!resources),
    trackResets: String(trackResets), lastResetRetained: String(lastResetRetained), lastResetFrames: String(lastResetFrames) });
  $('hint').dataset.code = awaitingCamera ? 'AWAIT_CAMERA' : state.hint;
  $('hint').textContent = [HINT[$('hint').dataset.code] ?? state.hint, HINT[state.attention]].filter(Boolean).join(' ');
  $('progress').dataset.count = String(state.frames.length);
  $('progress').textContent = `${state.frames.length} / ${state.policy?.targetFrames ?? 0}`;
  $('confirmation').hidden = state.status !== 'CONFIRM';
  for (const id of ['action', 'scenario', 'start']) $(id).disabled = busy || disposed;
  if (allowCamera) {
    $('action').disabled = true;
    $('scenario').disabled = true;
    $('start').hidden = true;
    $('recapture').disabled = true;
    if (!busy && calibration?.nextAction) $('action').value = calibration.nextAction;
  }
  $('cancel').disabled = !busy && state.status === 'IDLE';
  $('password').disabled = $('cancel').disabled;
  $('camera-controls').hidden = !allowCamera;
  $('camera').disabled = !allowCamera || !calibration?.nextAction || !$('approval').checked || busy || disposed;
  $('stop-calibration').disabled = !allowCamera || !!calibration?.stopped || disposed;
  $('approval').disabled = busy && !awaitingCamera;
  $('evidence').textContent = evidenceId ? `脱敏回执：${evidenceId}。状态：${calibration?.stopped ?? (calibration?.captureInProgress ? '本组已锁定' : '待操作')}。` : '';
  if (calibration?.stopped) $('hint').textContent = STOP_HINTS[calibration.stopped] ?? '本轮已停止。';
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
  draw.clearRect(0, 0, draw.canvas.width, draw.canvas.height);
  $('video').hidden = true;
  $('canvas').hidden = false;
}

function dispatch(type, data = {}, frozen = null) {
  const previous = state;
  const step = reduceCapture(state, { type, nowMs: now(), ...data });
  state = step.state;
  if (state.hint === 'TRACK_BROKEN' && state.epoch !== previous.epoch) {
    trackResets++;
    lastResetRetained = previous.frames.length;
    lastResetFrames = state.frames.length;
  }
  if (session?.mode === 'camera' && type === 'DISCONTINUITY') {
    stopCalibration('CLIENT_INTERRUPTED', previous);
    return;
  }
  if (session?.mode === 'camera' && type === 'OBSERVATION' &&
    ['WRONG_LEFT', 'WRONG_RIGHT', 'MULTIPLE_FACES', 'TRACK_BROKEN', 'SOURCE_CHANGED', 'ANALYSIS_GAP', 'FACE_LOST'].includes(state.hint)) {
    stopCalibration(state.hint.startsWith('WRONG_') ? 'CLIENT_AUTO_DIRECTION_CONTRADICTION' : 'CLIENT_GATE_FAILED', previous);
    return;
  }
  if (session?.mode === 'camera' && ['CANCELLED', 'TIMEOUT', 'ERROR'].includes(state.status) &&
    !['CANCEL', 'USE_PASSWORD'].includes(type)) {
    stopCalibration('CLIENT_INTERRUPTED', previous);
    return;
  }
  if (['CANCELLED', 'TIMEOUT', 'ERROR'].includes(state.status)) {
    awaitingCamera = cameraArmed = false;
    $('approval').checked = false;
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
      case 'CAPTURE_FRAME': return encode(job, frozen, state.policy);
      case 'ADVANCE_READY': dispatch(job.type, { epoch: job.epoch }); break;
      case 'SUBMIT': void reviewAndSubmit(job); break;
      case 'ABORT_SUBMISSION': abortReview(); break;
      default: throw new Error('DIAG_UNKNOWN_EFFECT');
    }
  }
}

async function encode({ epoch, frameId: id, stage }, frozen, policy) {
  try {
    if (frozen?.epoch !== epoch || frozen.frameId !== id) throw new Error('DIAG_FRAME_BINDING');
    const blob = await encodeFrozenFrameJpeg(frozen, policy);
    dispatch('FRAME_ENCODED', { epoch, frameId: id, stage, blob });
  } catch { dispatch('FRAME_ENCODE_FAILED', { epoch, frameId: id, stage }); }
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
  const yaw = state.stage === 'TURN' ? imageYawForSyntheticAction(session.action) : 0;
  const image = await renderYawFrame(1, job.variant++, yaw);
  try {
    if (resources !== job) return;
    if (epoch === state.epoch) {
      // A fresh unmirrored canvas owns each synthetic source image until the scheduler freezes it.
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#7c8589'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, shift, 0);
      draw.drawImage(canvas, 0, 0, draw.canvas.width, draw.canvas.height);
      const ts = now();
      job.source.push({ source: canvas, mediaTimeMs: ts, timestampMs: ts });
    }
  } finally { image.close(); }
  if (resources === job) job.timer = setTimeout(() => void generate(job).catch(() => onResourceError(job)),
    Math.max(0, 1000 / GUIDE.analysisHz - (now() - start)));
}

function startCapture() {
  stopCapture();
  const mode = session.mode;
  const fromCamera = mode === 'camera';
  const permitted = !fromCamera || (allowCamera && cameraArmed && calibration?.captureInProgress && !calibration.stopped && $('approval').checked);
  cameraArmed = awaitingCamera = false;
  if (!permitted) { dispatch('RESOURCE_ERROR', { reason: 'CAMERA_PERMISSION_DENIED' }); return; }
  const source = fromCamera
    ? createCameraFrameSource({ facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } }, { video: $('video') })
    : createSyntheticFrameSource();
  const job = { source, smoother: createPoseSmoother(), variant: 0, timer: null };
  resources = job;
  $('video').hidden = !fromCamera;
  $('canvas').hidden = fromCamera;
  paint();
  void (async () => {
    job.adapter = createMediaPipeWorkerAdapter({ quality: GUIDE.quality });
    await job.adapter.ready();
    if (resources !== job) return;
    job.scheduler = createFrameScheduler({ frameSource: source, getEpoch: () => state.epoch, allocateFrameId: () => ++frameId,
      minIntervalMs: fromCamera ? 1000 / GUIDE.analysisHz : 0, analyze: frame => job.adapter.analyze(frame),
      onResult: (observation, frozen) => resources === job && dispatch('OBSERVATION', {
        epoch: frozen.epoch, observation: job.smoother.update(toImageAxisObservation(observation), now()),
      }, frozen),
      onDiscontinuity: reason => { if (resources === job) dispatch('DISCONTINUITY', { reason }); }, onError: () => onResourceError(job),
    });
    await job.scheduler.start();
    if (resources !== job) return;
    dispatch('SOURCE_READY', { epoch: state.epoch });
    if (!fromCamera) await generate(job);
  })().catch(err => onResourceError(job, err?.name === 'NotAllowedError' ? 'CAMERA_PERMISSION_DENIED'
    : job.scheduler && fromCamera ? 'CAPTURE_UNAVAILABLE' : 'MODEL_UNAVAILABLE'));
}

function stageOf(faceCount, rawPose, action) {
  if (faceCount !== 1 || !rawPose || !Number.isFinite(rawPose.yaw)) return 'INTERMEDIATE';
  const yaw = rawPose.yaw * GUIDE.yawSignForTurnLeft * (action === 'TURN_LEFT' ? 1 : -1);
  if (Math.abs(yaw) <= GUIDE.frontYawEnter) return 'FRONTAL';
  if (yaw <= -GUIDE.turnYawEnterMin) return 'REVERSE_TURN';
  if (yaw >= GUIDE.turnYawEnterMin && yaw <= GUIDE.turnYawEnterMax) return 'TARGET_TURN';
  return 'INTERMEDIATE';
}

function abortReview() {
  const r = activeReview;
  activeReview = null;
  r?.controller.abort();
  void r?.adapter?.dispose();
}

async function reviewAndSubmit({ epoch, frames, policy }) {
  const action = session.action;
  const r = { controller: new AbortController(), adapter: null };
  activeReview = r;
  const live = () => activeReview === r && state.epoch === epoch && state.status === 'SUBMIT';
  try {
    r.adapter = createMediaPipeWorkerAdapter({ quality: GUIDE.quality });
    await r.adapter.ready();
    const rows = [];
    for (const [frameIndex, { blob }] of frames.entries()) {
      if (!live()) return;
      // Decode the exact encoded payload. Never read a live video frame or reuse an earlier observation here.
      const bitmap = await createImageBitmap(blob);
      try {
        if (!live()) return;
        const ts = now();
        const obs = toImageAxisObservation(await r.adapter.analyze({ frameId: ++frameId, epoch, timestampMs: ts, mediaTimeMs: ts, source: bitmap }));
        if (!live()) return;
        rows.push({ frameIndex, width: bitmap.width, height: bitmap.height, bytes: blob.size, faceCount: obs.faceCount,
          bbox: obs.bbox, rawPose: obs.rawPose, quality: { code: obs.quality.code }, stageClass: stageOf(obs.faceCount, obs.rawPose, action) });
      } finally { bitmap.close(); }
    }
    await r.adapter.dispose();
    if (!live()) return;
    const summary = JSON.stringify(rows);
    // Include conservative header/summary overhead for this separate diagnostic-only wire format.
    const estimated = validateJpegBudget(frames, policy, { challengeId: action }) + 256 + new TextEncoder().encode(summary).length;
    if (estimated > policy.maxRequestBytes) throw new Error('DIAG_REQUEST_LIMIT');
    const body = new FormData();
    body.append('expectedAction', action);
    body.append('clientSummary', summary);
    frames.forEach(({ blob }, n) => body.append('frames', blob, `frame-${String(n).padStart(3, '0')}.jpg`));
    const response = await fetch('/bridge/diag/analyze', { method: 'POST', body, cache: 'no-store', redirect: 'error', signal: r.controller.signal,
      ...(session.mode === 'camera' ? { headers: { 'X-D4-Page': calibrationPage } } : {}) });
    const receipt = await response.json();
    if (!live()) return;
    if (!['PASS', 'REJECT'].includes(receipt.overallStatus) || !receipt.gates) throw new Error('DIAG_RESPONSE_INVALID');
    $('client-summary').textContent = JSON.stringify(rows, null, 2);
    $('result').textContent = JSON.stringify(receipt, null, 2);
    if (session?.mode === 'camera') calibration = { ...calibration, nextAction: null };
    dispatch('SUBMIT_RESULT', { epoch, result: { httpStatus: response.status, code: receipt.publicErrorCode } });
    if (session?.mode === 'camera') await refreshConfig();
  } catch {
    if (live()) {
      clearReports();
      $('result').textContent = 'DIAGNOSTIC_UNAVAILABLE';
      dispatch('SUBMIT_RESULT', { epoch, result: { httpStatus: 0, code: 'DIAGNOSTIC_UNAVAILABLE' } });
      if (session?.mode === 'camera') stopCalibration('CLIENT_INTERRUPTED');
    }
  } finally {
    if (activeReview === r) activeReview = null;
    await r.adapter?.dispose();
  }
}

async function startSession(mode) {
  if (disposed || healthCall || LIVE.includes(state.status)) return;
  if (mode === 'camera' && (!allowCamera || !calibration?.nextAction || !$('approval').checked)) return;
  if (mode === 'synthetic' && allowCamera) return;
  const controller = new AbortController();
  healthCall = controller;
  clearReports(); clearPreview();
  const action = mode === 'camera' ? calibration.nextAction : $('action').value;
  session = { action, mode, scenario: mode === 'camera' ? 'normal' : $('scenario').value, shifted: false };
  trackResets = lastResetRetained = lastResetFrames = 0;
  $('upstream').textContent = '';
  paint();
  try {
    const response = await fetch('/bridge/diag/health', { cache: 'no-store', redirect: 'error', signal: controller.signal });
    const health = await response.json();
    if (healthCall !== controller) return;
    if (!response.ok || health.status !== 'UP' || health.mode !== (mode === 'camera' ? 'ISOLATED_MODELS' : 'SYNTHETIC_FIXTURE')) {
      throw new Error('DIAG_MODE_UNAVAILABLE');
    }
    if (mode === 'camera') {
      const reserved = await postCalibration('start', { 'X-D4-Action': action }, { signal: controller.signal });
      if (healthCall !== controller || calibration?.stopped || disposed) return;
      if (!reserved?.calibration?.captureInProgress || reserved.calibration.stopped) throw new Error('DIAG_CAPTURE_NOT_RESERVED');
      applyConfig(reserved);
    }
    healthCall = null;
    $('upstream').textContent = health.mode;
    cameraArmed = mode === 'camera';
    const wall = Date.now();
    // A local, disposable timing envelope, never a production challenge or a shipped identity claim.
    dispatch('START', { challenge: { challengeId: crypto.randomUUID(), purpose: 'ENROLL', action,
      expiresAt: wall + 120000, capturePolicy: POLICY }, serverTimestamp: wall });
  } catch {
    if (controller.signal.aborted) return;
    healthCall = null;
    $('approval').checked = false;
    state = { ...state, status: 'ERROR', hint: 'DIAGNOSTIC_UNAVAILABLE' };
    paint();
    if (mode === 'camera') stopCalibration('CLIENT_INTERRUPTED');
  }
}

function leave(type) {
  healthCall?.abort(); healthCall = null;
  awaitingCamera = cameraArmed = false;
  stopCapture(); abortReview(); clearPreview(); clearReports();
  $('upstream').textContent = '';
  if (LIVE.includes(state.status)) dispatch(type);
  else { state = { ...createCaptureState(), epoch: state.epoch + 1, status: 'CANCELLED', hint: type }; paint(); }
  $('approval').checked = false;
  paint();
}

$('start').onclick = () => void startSession('synthetic');
$('camera').onclick = event => {
  if (!event.isTrusted || !allowCamera || calibration?.stopped || !$('approval').checked) return;
  if (awaitingCamera) { cameraArmed = true; startCapture(); }
  else void startSession('camera');
};
$('approval').onchange = paint;
$('confirm').onclick = () => dispatch('CONFIRM_SUBMIT');
$('recapture').onclick = () => { if (!allowCamera) dispatch('RECAPTURE'); };
$('cancel').onclick = () => { if (allowCamera) stopCalibration('OPERATOR_STOPPED'); else leave('CANCEL'); };
$('password').onclick = () => { if (allowCamera) stopCalibration('OPERATOR_STOPPED'); else leave('USE_PASSWORD'); };
const STOP_HINTS = {
  CLIENT_AUTO_DIRECTION_CONTRADICTION: '本地引导检测到方向与指令不符，本轮已停止。',
  OPERATOR_DIRECTION_MISMATCH: '已记录你报告的方向不一致，本轮已停止。',
  CLIENT_GATE_FAILED: '本地采集门禁未通过，本轮已停止。',
  CLIENT_INTERRUPTED: '采集或诊断中断，本轮已停止。',
  BRIDGE_INTERRUPTED: '页面已更换或采集连接已中断，本轮已停止。',
  OPERATOR_STOPPED: '已手动停止本轮。',
  SAME_FRAME_DISAGREEMENT: '同帧对照未全数一致，本轮已停止。',
  GATE_FAILED: '诊断门禁未通过，本轮已停止。',
  EVIDENCE_WRITE_FAILED: '无法写入脱敏回执，本轮已停止。',
  COMPLETED: '两组均已完成，请关闭页面。',
};
function applyConfig(value) {
  // Once stopped, no delayed config or control response can re-arm this page.
  if (disposed || calibration?.stopped) return;
  allowCamera = value?.allowCamera === true;
  calibration = value?.calibration ?? null;
  evidenceId = value?.evidenceId ?? null;
  paint();
}
async function postCalibration(operation, headers = {}, options = {}) {
  const r = await fetch(`/bridge/calibration/${operation}`, { method: 'POST', cache: 'no-store', redirect: 'error',
    ...options, headers: { ...headers, 'X-D4-Page': calibrationPage } });
  return r.ok ? r.json() : null;
}
async function refreshConfig(initial = false) {
  try {
    const r = await fetch('/bridge/config', { cache: 'no-store', redirect: 'error' });
    if (!r.ok || disposed || calibration?.stopped) return;
    const config = await r.json();
    if (disposed || calibration?.stopped) return;
    const value = initial && config.allowCamera ? await postCalibration('page') : config;
    if (value) applyConfig(value);
  } catch { /* No live camera can start without the initial Bridge plan. */ }
}
function stopCalibration(reason, at = state) {
  if (!calibration || calibration.stopped) return;
  const phase = healthCall || at.status === 'LOAD_CAMERA' ? 'STARTING'
    : ['CONFIRM', 'SUBMIT'].includes(at.status) ? at.status
    : (resources || LIVE.includes(at.status) || ['CANCELLED', 'TIMEOUT', 'ERROR'].includes(at.status)) && session?.mode === 'camera'
      ? at.stage : 'IDLE';
  calibration = { ...calibration, nextAction: null, stopped: reason };
  leave('CANCEL');
  void postCalibration('stop', { 'X-D4-Stop-Reason': reason, 'X-D4-Stop-Phase': phase }, { keepalive: true }).catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (allowCamera && (healthCall || LIVE.includes(state.status))) stopCalibration('CLIENT_INTERRUPTED');
  else leave('CANCEL');
});
const ticker = setInterval(() => { if (LIVE.includes(state.status)) dispatch('TICK'); }, 100);
window.addEventListener('pagehide', () => {
  disposed = true;
  clearInterval(ticker);
  if (allowCamera && calibration && !calibration.stopped) stopCalibration('CLIENT_INTERRUPTED');
  else leave('CANCEL');
}, { once: true });
$('stop-calibration').onclick = event => {
  if (event.isTrusted) stopCalibration('OPERATOR_DIRECTION_MISMATCH');
};
void refreshConfig(true);
paint();
