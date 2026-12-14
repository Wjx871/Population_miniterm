import {
  CANDIDATE_CAPTURE_CONFIG as GUIDE, buildFaceSubmitFormData, createCaptureState, createFrameScheduler,
  createMediaPipeWorkerAdapter, createPoseSmoother, createSyntheticFrameSource, createSyntheticPoseAdapter,
  encodeFrozenFrameJpeg, reduceCapture,
} from '/core/index.js';

const $ = (id) => document.getElementById(id);
const clock = () => performance.now();
const draw = $('preview').getContext('2d');
const enRoute = ['LOAD_CAMERA', 'WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD', 'RETURN_STABLE', 'READY', 'CONFIRM', 'SUBMIT'];
const USERNAME = 'synthetic-viewer';
const localBearer = 'Bearer d3-synthetic-session'; // Fixed fixture for the loopback Mock only.
const COPY = {
  IDLE: '请选择合成场景。', LOAD_CAMERA: '正在准备合成帧源和姿态适配器。',
  FACE_FORWARD: '请正视镜头。', NO_FACE: '请把脸移入取景框。', MULTIPLE_FACES: '画面中只能有一个人，请重新开始。',
  TOO_CLOSE: '请稍微远离摄像头。', TOO_FAR: '请稍微靠近摄像头。', OUT_OF_BOUNDS: '请移回取景框内，远离边缘。',
  OFF_CENTER: '请将脸移到取景框中央。', LOW_LIGHT: '请增加光线。', TOO_BRIGHT: '请减少直射光。',
  POOR_LIGHTING: '请调整光照。', BLURRY: '画面模糊，请保持清晰。', LOW_QUALITY: '请调整光线和清晰度。',
  TURN_LEFT: '请向你自己的左侧轻转。', TURN_RIGHT: '请向你自己的右侧轻转。', TURN_TOO_FAR: '转头幅度过大，请稍微回一点。',
  WRONG_LEFT: '方向反了，请向你自己的左侧轻转；本组将重新采集。',
  WRONG_RIGHT: '方向反了，请向你自己的右侧轻转；本组将重新采集。',
  HOLD: '保持不动。', RETURN_FORWARD: '请回正。', ANALYSIS_GAP: '分析结果断档，请重新开始。',
  ENCODE_RETRY: '本帧无法编码，请保持姿态，等待下一帧。', FACE_LOST: '脸部持续离开画面，请重新开始。',
  SOURCE_CHANGED: '帧源变化，请重新开始。', PAGE_HIDDEN: '已离开页面，会话已取消。', CANCEL: '已取消。',
  USE_PASSWORD: '已清理采集会话，请使用密码入口。', CONFIRM: '请确认或重拍。', SUBMIT: '正在提交完整序列。',
  RESULT: '隔离 Mock 已返回。', CHALLENGE_OR_CAPTURE_BUDGET: '采集已超时，请重开会话。',
  CHALLENGE_EXPIRED: '挑战接近过期，请重开会话。', INVALID_CHALLENGE_OR_POLICY: '挑战或采样策略不合法。',
  MODEL_UNAVAILABLE: '引导模型不可用，请使用密码入口。', CAPTURE_UNAVAILABLE: '采集不可用，请使用密码入口。',
  NO_PROGRESS: '采集未有进展，请跟随当前提示。', STAGE_SOFT_LIMIT: '此阶段等待较久，可取消后重试。',
};

let state = createCaptureState();
let serial = 0;
let frameId = 0;
let resources = null;
let previewUrl = null;
let pendingChallenge = null;
let submitController = null;
let session = null;

function paint() {
  const busy = Boolean(pendingChallenge) || enRoute.includes(state.status);
  $('state').textContent = pendingChallenge ? 'REQUESTING_CHALLENGE' : state.status;
  $('state').dataset.epoch = String(state.epoch);
  $('state').dataset.stage = state.stage;
  $('state').dataset.captureActive = String(Boolean(resources));
  $('hint').textContent = [COPY[state.hint] ?? state.hint, COPY[state.attention]].filter(Boolean).join(' ');
  $('hint').dataset.code = state.hint;
  $('progress').dataset.count = String(state.frames.length);
  $('progress').textContent = `${state.frames.length} / ${state.policy?.targetFrames ?? 0}`;
  $('confirmation').hidden = state.status !== 'CONFIRM';
  for (const id of ['mode', 'purpose', 'policy', 'action', 'scenario', 'start']) $(id).disabled = busy;
  $('scenario').disabled = busy || $('mode').value === 'mediapipe';
  $('cancel').disabled = !busy;
  $('password').disabled = !busy && !['ERROR', 'TIMEOUT'].includes(state.status);
  $('result').textContent = state.result ? `Mock HTTP ${state.result.status}${state.result.code ? ` · ${state.result.code}` : ''}` : '';
}

function clearPreview() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  $('preview-ready').removeAttribute('src');
}

function stopResources() {
  const old = resources;
  resources = null;
  if (!old) return;
  clearTimeout(old.timer);
  old.scheduler?.stop();
  old.adapter?.dispose();
  old.smoother.reset();
  draw.clearRect(0, 0, draw.canvas.width, draw.canvas.height);
}

function dispatch(type, data = {}, frozen = null) {
  const { state: next, effects } = reduceCapture(state, { type, nowMs: clock(), ...data });
  state = next;
  paint();
  for (const job of effects) {
    switch (job.type) {
      case 'START_CAPTURE_RESOURCES': startResources(); break;
      case 'STOP_CAPTURE_RESOURCES': stopResources(); paint(); break;
      case 'RESET_SMOOTHER': resources?.smoother.reset(); break;
      case 'CLEAR_PREVIEW': clearPreview(); break;
      case 'SHOW_PREVIEW': previewUrl = URL.createObjectURL(job.blob); $('preview-ready').src = previewUrl; break;
      case 'CAPTURE_FRAME': return encode(job, frozen, state.policy);
      case 'ADVANCE_READY': dispatch(job.type, { epoch: job.epoch }); break;
      case 'SUBMIT': void submit(job); break;
      case 'ABORT_SUBMISSION': submitController?.abort(); break;
      default: throw new Error('UNKNOWN_CAPTURE_EFFECT');
    }
  }
}

async function encode(job, frozen, policy) {
  const { epoch, frameId: wanted, stage } = job;
  try {
    if (frozen?.frameId !== wanted || frozen.epoch !== epoch) throw new Error('FROZEN_FRAME_MISMATCH');
    const blob = await encodeFrozenFrameJpeg(frozen, policy);
    dispatch('FRAME_ENCODED', { frameId: wanted, epoch, stage, blob });
  } catch {
    dispatch('FRAME_ENCODE_FAILED', { frameId: wanted, epoch, stage });
  }
}

function signalForFrame(now) {
  const direction = state.challenge?.action === 'TURN_RIGHT' ? -1 : 1;
  let yaw = state.stage === 'TURN' ? direction * 28 : 0;
  let faceCount = 1;
  const quality = { ok: true, code: 'OK', brightness: 140, blurVar: 200, tooClose: false, tooFar: false, outOfBounds: false, offCenter: false };
  const age = now - state.stageSinceMs;
  if (session.scenario === 'timeout') faceCount = 0;
  if (state.stage === 'FRONT' && age < 520) {
    if (session.scenario === 'too-close') { quality.ok = false; quality.tooClose = true; }
    if (session.scenario === 'edge') { quality.ok = false; quality.outOfBounds = true; }
  }
  if (state.stage === 'TURN' && age < 520 && session.scenario === 'overturn') yaw = direction * 62;
  if (state.stage === 'TURN' && session.scenario === 'wrong-direction' && !session.injected) {
    session.injected = true;
    yaw = direction * -31;
  }
  if (state.stage === 'TURN' && session.scenario === 'multiple' && !session.injected) {
    session.injected = true;
    faceCount = 2;
  }
  if (state.frames.length === 1 && state.stage === 'FRONT' && session.scenario === 'jitter' && !session.injected) {
    session.injected = true;
    yaw = direction * 17;
  }
  return { faceCount, quality, rawPose: { yaw, pitch: 0, roll: 0 },
    bbox: faceCount === 1 ? { x: 0.32, y: 0.26, width: 0.36, height: 0.48 } : null };
}

function drawSignal(ctx, signal) {
  ctx.fillStyle = '#253c51'; ctx.fillRect(0, 0, 640, 480);
  for (let i = 0; i < signal.faceCount; i++) {
    const x = signal.faceCount === 2 ? 205 + 235 * i : signal.quality.outOfBounds ? 95 : 320;
    const yaw = signal.rawPose.yaw;
    ctx.fillStyle = '#ecaf83'; ctx.beginPath();
    const size = signal.quality.tooClose ? 1.65 : 1;
    ctx.ellipse(x, 229, size * (106 - Math.abs(yaw) / 2), size * 128, 0, 0, 2 * Math.PI); ctx.fill();
    ctx.fillStyle = '#243044';
    ctx.fillRect(x - 45 + yaw * 0.85, 200, 16, 10); ctx.fillRect(x + 25 + yaw * 0.85, 200, 16, 10);
    ctx.fillRect(x + yaw * 1.15 - 4, 225, 8, 20); ctx.fillRect(x + yaw * 0.8 - 22, 266, 44, 7);
  }
}

function paintMirroredPreview(canvas) {
  draw.save();
  draw.translate(draw.canvas.width, 0); draw.scale(-1, 1);
  draw.drawImage(canvas, 0, 0, draw.canvas.width, draw.canvas.height);
  draw.restore();
  draw.strokeStyle = '#e1f8f7'; draw.lineWidth = 2;
  draw.strokeRect(72, 42, draw.canvas.width - 144, draw.canvas.height - 84);
}

async function generate(job) {
  if (resources !== job) return;
  const started = clock();
  const epoch = state.epoch;
  const signal = signalForFrame(started);
  // Per-frame ownership: no subsequent draw can change pixels being frozen or encoded.
  const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
  const ctx = canvas.getContext('2d');
  let bitmap;
  try {
    if (job.renderer) {
      // Synthetic render turn; Worker independently estimates pose from pixels.
      const renderYaw = -Math.sign(signal.rawPose.yaw) * 45;
      bitmap = await job.renderer(signal.faceCount, job.variant++, renderYaw);
      if (resources !== job) return;
      ctx.drawImage(bitmap, 0, 0, 640, 480);
    } else drawSignal(ctx, signal);
    if (epoch === state.epoch) {
      // Asymmetric synthetic fiducials prove the uploaded JPEG was not mirrored.
      ctx.fillStyle = '#ff0000'; ctx.fillRect(8, 8, 24, 24);
      ctx.fillStyle = '#0000ff'; ctx.fillRect(608, 8, 24, 24);
      paintMirroredPreview(canvas);
      job.signals.set(canvas, signal);
      const timestampMs = clock();
      job.frameSource.push({ source: canvas, mediaTimeMs: timestampMs, timestampMs });
    }
  } finally { bitmap?.close(); }
  if (resources === job) {
    job.timer = setTimeout(() => void generate(job).catch(() => resourceError(job)),
      Math.max(0, 1000 / GUIDE.analysisHz - (clock() - started)));
  }
}

function resourceError(job) {
  if (resources === job) dispatch('RESOURCE_ERROR', { epoch: state.epoch, reason: 'MODEL_UNAVAILABLE' });
}

function startResources() {
  stopResources();
  const frameSource = createSyntheticFrameSource();
  const smoother = createPoseSmoother({ alpha: GUIDE.emaAlpha, maxGapMs: GUIDE.resultGapMs });
  const job = { frameSource, smoother, timer: null, variant: 0, signals: new WeakMap(), renderer: null };
  resources = job;
  try {
    job.adapter = session.mode === 'signal'
      ? createSyntheticPoseAdapter({ observe: (frame) => job.signals.get(frame.source) })
      : createMediaPipeWorkerAdapter({ workerUrl: '/worker-mediapipe.mjs', wasmBaseUrl: '/assets/mediapipe/wasm',
        modelAssetUrl: '/assets/mediapipe/face_landmarker.task', quality: GUIDE.quality });
    job.scheduler = createFrameScheduler({ frameSource, getEpoch: () => state.epoch,
      allocateFrameId: () => ++frameId, minIntervalMs: 0, now: clock,
      // A new immutable canvas backs each signal frame. Real Worker mode keeps the ImageBitmap snapshot.
      ...(session.mode === 'signal' ? { freezeFrame: (source) => source } : {}),
      analyze: (frame) => job.adapter.analyze(frame),
      onResult: (observation, frozen) => {
        if (resources !== job || frozen.epoch !== state.epoch) return;
        // A late result may reset the group, but cannot move EMA or select a frame.
        const fresh = smoother.update(observation, clock());
        return dispatch('OBSERVATION', { epoch: frozen.epoch, observation: fresh }, frozen);
      },
      onError: () => resourceError(job),
      onDiscontinuity: (reason) => dispatch('DISCONTINUITY', { reason }),
    });
    job.scheduler.start();
    void (async () => {
      if (session.mode === 'mediapipe') {
        job.renderer = (await import('/render-yaw.mjs')).renderYawFrame;
        await job.adapter.ready?.();
      }
      if (resources !== job) return;
      dispatch('SOURCE_READY', { epoch: state.epoch });
      await generate(job);
    })().catch(() => resourceError(job));
  } catch { resourceError(job); }
}

async function requestChallenge() {
  if (pendingChallenge || enRoute.includes(state.status)) return;
  const ticket = ++serial;
  const controller = new AbortController();
  pendingChallenge = controller;
  const purpose = $('purpose').value;
  session = { mode: $('mode').value, scenario: $('mode').value === 'signal' ? $('scenario').value : 'normal', injected: false };
  // Simulated no-face timeout uses a short LOCAL budget, never overrides challenge policy.
  state = { ...createCaptureState(session.scenario === 'timeout' ? { ...GUIDE, captureBudgetMs: 2400 } : GUIDE), epoch: state.epoch };
  paint();
  const login = purpose === 'LOGIN';
  const headers = { 'Content-Type': 'application/json', 'X-D3-Capture-Policy': $('policy').value, 'X-D3-Action': $('action').value };
  if (!login) headers.Authorization = localBearer;
  const payload = login ? { username: USERNAME } : { purpose, currentPassword: 'synthetic-only', consentVersion: 'face-consent-v1', consentAccepted: true };
  const started = clock();
  try {
    const response = await fetch(login ? '/api/auth/face/challenge' : '/api/me/face/reauth', { method: 'POST', headers,
      body: JSON.stringify(payload), signal: controller.signal, redirect: 'error', cache: 'no-store' });
    const reply = await response.json();
    if (ticket !== serial) return;
    pendingChallenge = null;
    if (!response.ok || reply.data?.purpose !== purpose) throw new Error('CHALLENGE_UNAVAILABLE');
    dispatch('START', { challenge: reply.data, serverTimestamp: reply.timestamp, challengeRttMs: clock() - started, username: USERNAME });
  } catch {
    if (ticket !== serial) return;
    pendingChallenge = null;
    state = { ...state, status: 'ERROR', hint: 'CAPTURE_UNAVAILABLE' };
    paint();
  }
}

async function submit({ purpose, challengeId, frames, username, policy, epoch }) {
  const controller = new AbortController();
  submitController = controller;
  const path = { ENROLL: '/api/me/face/enroll', UPDATE: '/api/me/face/template/update', LOGIN: '/api/auth/face/login' }[purpose];
  try {
    const body = buildFaceSubmitFormData({ challengeId, frames, username, policy });
    const response = await fetch(path, { method: 'POST', body, headers: purpose === 'LOGIN' ? {} : { Authorization: localBearer },
      signal: controller.signal, redirect: 'error', cache: 'no-store' });
    const reply = await response.json();
    dispatch('SUBMIT_RESULT', { epoch, result: { status: response.status, code: reply.data?.errorCode } });
  } catch {
    dispatch('SUBMIT_RESULT', { epoch, result: { status: 0, code: 'SUBMISSION_OUTCOME_UNKNOWN' } });
  } finally { if (submitController === controller) submitController = null; }
}

function leave(type) {
  if (pendingChallenge) {
    serial++;
    pendingChallenge.abort();
    pendingChallenge = null;
    state = { ...state, status: 'CANCELLED', epoch: state.epoch + 1, hint: type };
    paint();
  } else if (['ERROR', 'TIMEOUT'].includes(state.status) && type === 'USE_PASSWORD') {
    state = { ...state, status: 'CANCELLED', hint: type };
    paint();
  } else dispatch(type);
}

$('start').onclick = () => void requestChallenge();
$('cancel').onclick = () => leave('CANCEL');
$('password').onclick = () => leave('USE_PASSWORD');
$('recapture').onclick = () => dispatch('RECAPTURE');
$('confirm').onclick = () => dispatch('CONFIRM_SUBMIT');
$('mode').onchange = paint;
document.addEventListener('visibilitychange', () => { if (document.hidden) leave('CANCEL'); });
const ticker = setInterval(() => { if (enRoute.includes(state.status)) dispatch('TICK'); }, 100);
window.addEventListener('pagehide', () => { clearInterval(ticker); leave('CANCEL'); stopResources(); clearPreview(); }, { once: true });
paint();
