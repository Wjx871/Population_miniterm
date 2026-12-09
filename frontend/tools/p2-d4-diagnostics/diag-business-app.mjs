import {
  CANDIDATE_CAPTURE_CONFIG as GUIDE, createCaptureState, reduceCapture, validateCapturePolicy,
  deriveChallengeDeadline, createSyntheticFrameSource, createCameraFrameSource, createFrameScheduler,
  createMediaPipeWorkerAdapter, createPoseSmoother, encodeFrozenFrameJpeg, buildFaceSubmitFormData,
} from '/core/index.js';
import { renderYawFrame } from '/d2/render-yaw.mjs';
import { imageYawForSyntheticAction, toImageAxisObservation } from './diag-direction.mjs';
import { formatAction } from './diag-ui.mjs';

const CAPTURE_LIVE = new Set(['LOAD_CAMERA', 'WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD',
  'RETURN_STABLE', 'READY', 'CONFIRM', 'SUBMIT']);
const STEPS = Object.freeze([
  '密码登录', '查询本人绑定状态', '登记前复验与同意', '提交登记', '确认模板有效', '复验与更新模板',
  '获取公开登录挑战', '提交人脸登录', '读取当前会话用户', '有权、越权及匿名 RBAC 检查',
  '密码复验与撤销', '撤销后拒绝人脸登录', '密码回退与登出', '旧令牌拒绝且本人接口关闭',
].map((label, index) => [`D-${String(index + 1).padStart(2, '0')}`, label]));
const READ_STEPS = new Set(['D-02', 'D-05', 'D-09', 'D-10']);
const OBSERVATION_ACTIONS = new Set(['STATE', 'HEALTH', 'EXPORT', ...READ_STEPS]);
const RECOVERY_STATES = new Set(['UNKNOWN', 'PRIOR_INSTANCE_UNKNOWN']);
const elapsed = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const HINTS = Object.freeze({
  LOAD_CAMERA: '正在准备帧源', FACE_FORWARD: '请正视镜头', RETURN_FORWARD: '请缓慢回正',
  HOLD: '请保持当前姿态', NO_FACE: '请进入取景区域', READY: '等待手动确认人脸登录',
  CONFIRM: '前置采集已完成，请检查正脸预览并确认', SUBMIT: '正在提交；停止等待不能撤回已发送的请求',
  LOW_QUALITY: '请调整光照、位置与清晰度', TOO_CLOSE: '请稍微远离摄像头', TOO_FAR: '请靠近摄像头',
  OFF_CENTER: '请移到取景区中央', TRACK_BROKEN: '单脸追踪中断，请重新正视',
  ANALYSIS_GAP: '帧分析断档，请重新正视', FACE_LOST: '持续失脸，请重新正视',
});
const NOW = () => performance.now();
const safeCode = (value) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,62}$/.test(value) ? value : null;
const cleanAtom = (value) => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,96}$/.test(value) ? value : null;
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

/** Render a disposable synthetic frame for the workbench and its Chrome regression. */
export async function renderBusinessSyntheticFrame(identity, variant, action = null) {
  const image = await renderYawFrame(1, variant, action === null ? 0 : imageYawForSyntheticAction(action));
  try {
    const frame = new OffscreenCanvas(image.width, image.height);
    const ctx = frame.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const bandWidth = 128;
    const sign = identity === 'identity-b' ? -1 : 1;
    // Only the background bands carry the fixture's JPEG colour signal. Leave the central head pixels intact.
    for (const x of [0, frame.width - bandWidth]) {
      const { height } = frame;
      const pixels = ctx.getImageData(x, 0, bandWidth, height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const luma = 0.299 * pixels.data[i] + 0.587 * pixels.data[i + 1] + 0.114 * pixels.data[i + 2];
        const tint = sign * Math.min(1, luma / 82, (255 - luma) / 82);
        pixels.data[i] = luma + 80 * tint;
        pixels.data[i + 1] = luma - 25 * tint;
        pixels.data[i + 2] = luma - 82 * tint;
      }
      ctx.putImageData(pixels, x, 0);
    }
    return frame;
  } finally { image.close(); }
}

/** Browser-side wiring for the isolated business console. All upstream calls are fixed same-origin Bridge routes. */
export function createBusinessConsole({ pageId, onChange, onBystander }) {
  const $ = id => document.getElementById(id);
  const panel = $('module-d-panel');
  const canvas = $('business-canvas');
  const video = $('business-video');
  const preview = $('business-preview');
  const stepsBody = $('business-steps');
  let context = { enabled: false, visible: false, locked: true, allowCamera: false, cameraConfirmed: false };
  let operation = null;
  let challenge = null;
  let capture = null;
  let view = null;
  let stateRead = 'UNREAD';
  let stateRequest = null;
  let localUncertainty = null;
  let previewUrl = null;
  let localLock = false;
  let currentStatus = 'IDLE';
  let currentNote = '使用隔离测试账号；不会将密码写入报告。';
  const rows = new Map();
  for (const [id, label] of STEPS) {
    const button = make('button', '执行');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-sm';
    button.dataset.businessStep = id;
    button.setAttribute('aria-label', `${id} ${label}`);
    button.addEventListener('click', event => { if (event.isTrusted) void operate(id); });
    const row = document.createElement('tr');
    row.dataset.step = id;
    const status = make('td', '未执行');
    const detail = make('td', '—');
    const action = document.createElement('td');
    action.append(button);
    const heading = make('th', id);
    heading.scope = 'row';
    row.append(heading, make('td', label), status, detail, action);
    stepsBody.append(row);
    rows.set(id, { row, button, status, detail, decision: 'PENDING', receipts: [] });
  }
  const available = () => context.enabled && context.visible && !context.locked && !localLock;
  const recovery = () => RECOVERY_STATES.has(view?.recovery?.status) ? view.recovery : localUncertainty;
  const observationOnly = () => !!recovery();
  const priorUnknown = () => recovery()?.status === 'PRIOR_INSTANCE_UNKNOWN';
  const stateReady = () => available() && stateRead === 'READY' && view?.busy === false;
  const canWrite = () => stateReady() && context.recoveryStateConfigured !== false && !observationOnly();
  const canRecoveryLogin = () => stateReady() && priorUnknown();
  const canRecover = () => stateReady() && observationOnly() && (!priorUnknown() || view.manualReconcileReady === true);
  const synthetic = () => !context.allowCamera;
  const h2Synthetic = () => synthetic() && context.profile === 'ISOLATED_H2';
  const canCapture = () => canWrite() && (synthetic() || context.cameraConfirmed) && !document.hidden;

  function announce(status, note) {
    currentStatus = status;
    currentNote = note;
    paint();
  }

  function paint() {
    panel.hidden = !context.visible;
    $('business-profile').textContent = context.enabled ? context.profile : '不可用';
    $('business-availability').textContent = context.enabled
      ? context.recoveryStateConfigured === false
        ? '未配置 MySQL 恢复状态文件，只允许查询。此结果不计入正式检查点。'
        : '仅限受控的隔离测试后端。此结果不计入正式检查点。'
      : context.reason === 'PREREGISTERED_MODE_LOCKED'
        ? 'PREREGISTERED_MODE_LOCKED · 严格模式不开放业务测试。'
        : 'BUSINESS_UPSTREAM_NOT_CONFIGURED · 模块 D 需要受信任启动的本机 ISOLATED_H2 或 ISOLATED_MYSQL 测试实例。';
    const disabled = !available() || !!operation || !!stateRequest;
    const writeDisabled = disabled || !canWrite();
    for (const control of ['business-health', 'business-export']) $(control).disabled = disabled;
    $('business-state-refresh').disabled = disabled || !!stateRequest;
    $('business-recover').hidden = !observationOnly();
    $('business-recover').disabled = disabled || !canRecover();
    $('business-recover').textContent = priorUnknown() ? '确认旧实例已停止并解除锁定' : '检查上游完成并恢复';
    for (const control of ['business-reset', 'business-identity', 'business-consent']) {
      $(control).disabled = writeDisabled;
    }
    $('business-password').disabled = disabled || (!canWrite() && !canRecoveryLogin());
    $('business-username').disabled = disabled || (observationOnly() && !canRecoveryLogin());
    $('business-identity-wrap').hidden = !h2Synthetic();
    $('business-run-all').hidden = !h2Synthetic();
    $('business-run-all').disabled = writeDisabled || !h2Synthetic();
    for (const [id, row] of rows) {
      const read = READ_STEPS.has(id);
      row.button.disabled = read ? disabled : disabled || (!canWrite() && !(id === 'D-01' && canRecoveryLogin()));
      row.button.textContent = read && observationOnly() ? '观察' : '执行';
    }
    const unresolved = recovery();
    const lastRecovery = Array.isArray(view?.recoveryHistory) ? view.recoveryHistory.at(-1) : null;
    const recovered = ['UPSTREAM_FINISHED', 'MANUAL_STATE_RECONCILED'].includes(lastRecovery?.status);
    const recoveryBanner = $('business-recovery');
    recoveryBanner.hidden = !context.enabled || (!unresolved && !recovered
      && stateRead === 'READY' && !view?.busy);
    recoveryBanner.dataset.state = unresolved ? 'UNKNOWN' : recovered ? 'OBSERVATION' : 'PENDING';
    const stepLabel = (entry) => rows.has(entry?.step) ? `${entry.step} · ` : '';
    const recoveryNote = priorUnknown()
      ? `${stepLabel(unresolved)}PRIOR_INSTANCE_UNKNOWN · 旧 MySQL 实例有未确认写入。请先从工作台外核实旧进程已停止、在途事务已结束；再执行 D-01 密码登录与 D-02 查询本人模板状态，最后确认解除锁定。请勿重放原请求。`
      : unresolved
      ? `${stepLabel(unresolved)}BUSINESS_RESULT_UNKNOWN · 请求结果未知。当前只允许查看与检查恢复；查询结果仅供观察，请勿重放请求。`
      : context.locked ? '当前会话未开放业务写入。'
        : stateRead !== 'READY' ? stateRead === 'UNAVAILABLE'
          ? '无法读取 Bridge 状态。写入已停用，请重新刷新状态。'
          : '等待读取 Bridge 状态。'
          : view?.busy ? 'Bridge 仍在处理业务请求。请稍后刷新状态。'
            : lastRecovery?.status === 'UPSTREAM_FINISHED'
              ? `${stepLabel(lastRecovery)}UPSTREAM_FINISHED · 上游请求已结束，原业务结果仍未知。`
                + (view?.auth?.activeJwtStored ? '可核对本人状态。' : '请用密码重新登录后核对本人状态。')
              : lastRecovery?.status === 'MANUAL_STATE_RECONCILED'
                ? `${stepLabel(lastRecovery)}MANUAL_STATE_RECONCILED · 已完成旧实例状态核对，原请求结果仍未知。`
                : '';
    if (recoveryBanner.textContent !== recoveryNote) recoveryBanner.textContent = recoveryNote;
    const status = capture?.state.status ?? 'IDLE';
    $('business-capture').hidden = !capture;
    $('business-camera-start').hidden = synthetic() || status !== 'IDLE';
    $('business-camera-start').disabled = !capture || !canCapture() || status !== 'IDLE';
    $('business-confirm').hidden = !['READY', 'CONFIRM'].includes(status);
    $('business-confirm').disabled = !canCapture() || !['READY', 'CONFIRM'].includes(status);
    $('business-confirm').textContent = capture?.purpose === 'LOGIN' ? '确认提交人脸登录' : '确认提交';
    $('business-recapture').hidden = status !== 'CONFIRM';
    $('business-recapture').disabled = !canCapture() || status !== 'CONFIRM';
    $('business-cancel').disabled = !capture;
    $('business-cancel').textContent = capture?.op.write ? '停止等待提交结果' : '取消本次业务采集';
    const pending = capture?.pending;
    const requested = pending ?? challenge;
    $('business-challenge').textContent = requested ? `${requested.purpose} · ${formatAction(requested.action)} · `
      + `${requested.capturePolicy.targetFrames} 帧，间隔至少 ${requested.capturePolicy.captureIntervalMs} ms` : '未持有可提交的挑战';
    $('business-capture-progress').textContent = capture
      ? `${status} · ${capture.state.frames.length} / ${capture.state.policy?.targetFrames ?? pending?.capturePolicy.targetFrames ?? '—'} · `
        + ((status === 'IDLE' ? (!context.cameraConfirmed ? '请先确认本人测试范围' : '请手动开始采集')
          : HINTS[capture.state.hint] ?? (['TURN_LEFT', 'TURN_RIGHT'].includes(capture.state.hint)
            ? formatAction(capture.state.hint) : capture.state.hint))) : '';
    const showUnknown = unresolved && ['IDLE', 'PASS'].includes(currentStatus);
    $('business-status').dataset.status = showUnknown ? 'UNKNOWN' : currentStatus;
    $('business-status').textContent = showUnknown ? '有业务请求结果未确认。' : currentNote;
    const auth = view?.auth;
    const user = auth?.user;
    $('business-auth-view').textContent = auth?.activeJwtStored === true
      ? `${cleanAtom(user?.username) ?? '—'} · ${cleanAtom(user?.roleCode) ?? '—'} · ${cleanAtom(user?.roleLevel) ?? '—'} · `
        + `${cleanAtom(user?.dataScope) ?? '—'} · JWT 已由 Bridge 托管${unresolved ? ' · 登录态待核对' : ''}`
      : auth?.revokedJwtStored === true ? '已登出 · 旧 JWT 等待一次撤销验证' : '未登录';
    const face = view?.faceStatus;
    $('business-face-view').textContent = face && ['NOT_ENROLLED', 'ACTIVE', 'REVOKED'].includes(face.status)
      ? `${face.status} · 模板 ${cleanAtom(face.templateVersion) ?? '—'} · 同意版本 ${cleanAtom(face.consent?.version) ?? '—'} · `
        + `可登记 ${face.canEnroll === true ? '是' : '否'} / 可更新 ${face.canUpdate === true ? '是' : '否'} / 可撤销 ${face.canRevoke === true ? '是' : '否'}`
      : '未查询本人状态';
    for (const [id, item] of rows) {
      const recorded = Array.isArray(view?.steps) ? view.steps.filter(r => r?.step === id).map(r => ({
        status: Number.isInteger(r.httpStatus) ? r.httpStatus : null, code: Number.isInteger(r.code) ? r.code : null,
        errorCode: safeCode(r.errorCode), durationMs: elapsed(r.durationMs),
      })) : [];
      const decision = unresolved?.step === id && item.decision !== 'BUSY' ? 'UNKNOWN'
        : item.decision === 'PENDING' && recorded.length ? 'RECORDED' : item.decision;
      const latest = recorded.slice(Math.max(0, recorded.length - item.receipts.length));
      const receipts = item.decision === 'PENDING' ? recorded : item.receipts.map((r, i) => {
        const entry = latest[i];
        return entry?.status === r.status && entry.code === r.code && entry.errorCode === r.errorCode ? entry : r;
      });
      item.row.dataset.state = decision;
      item.status.textContent = ({ PENDING: '未执行', BUSY: '进行中', PASS: 'PASS', FAIL: 'FAIL', CANCELLED: '已取消',
        UNKNOWN: '结果未知', OBSERVATION: '仅观察', RECORDED: '已有回执' })[decision];
      item.detail.textContent = receipts.length ? receipts.map(r =>
        `${r.status ?? '无 HTTP'}/${r.code ?? '—'}${r.errorCode ? `/${r.errorCode}` : ''}`
          + (r.durationMs != null ? ` · ${r.durationMs} ms` : '')).join(' · ') : '—';
    }
  }

  function clearPreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    preview.removeAttribute('src');
    preview.hidden = true;
  }

  function stopResources(job) {
    const r = job.resources;
    job.resources = null;
    clearTimeout(r?.timer);
    r?.scheduler?.stop();
    r?.source?.stop();
    void r?.adapter?.dispose();
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    video.hidden = canvas.hidden = true;
  }

  function finishCapture(job, response, error) {
    if (capture !== job) return;
    capture = null;
    clearInterval(job.ticker);
    stopResources(job);
    clearPreview();
    job.state = createCaptureState(); // release references to retained frames and spent challenge
    job.pending = null;
    if (error) job.reject(error); else job.resolve(response);
    paint();
  }

  function markUncertain(write) {
    localUncertainty = { status: 'UNKNOWN', step: write?.step ?? null };
    challenge = null;
    $('business-password').value = '';
  }

  async function bridgeFetch(route, { method = 'GET', body, mode, step } = {}, signal) {
    const headers = { 'X-D4-Page': pageId };
    if (step) headers['X-Business-Step'] = step;
    if (mode) headers['X-Business-Auth-Mode'] = mode;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const beganAt = NOW();
    const http = await fetch(`/bridge/business/${route}`, {
      method, body, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
    });
    const value = await http.json();
    const receivedAt = NOW();
    const receipt = { status: http.status, code: Number.isInteger(value?.code) ? value.code : null,
      errorCode: safeCode(value?.errorCode ?? value?.publicErrorCode ?? value?.data?.errorCode) };
    return { ...receipt, value, data: value?.data ?? null, receivedAt, rtt: receivedAt - beganAt };
  }

  async function api(op, route, options = {}) {
    const requireOperation = () => {
      if (operation !== op || op.controller.signal.aborted || !available()) throw new Error('BUSINESS_OPERATION_CANCELLED');
    };
    requireOperation();
    const { method, step } = options;
    const write = method === 'POST' && step ? { step } : null;
    if (write && !canWrite() && !(route === 'auth/login' && step === 'D-01' && canRecoveryLogin())) {
      throw new Error(observationOnly() ? 'BUSINESS_RESULT_UNKNOWN' : 'BUSINESS_STATE_UNAVAILABLE');
    }
    if (write) op.write = write;
    let reply;
    try {
      reply = await bridgeFetch(route, options, op.controller.signal);
      if (write && reply.code === null && reply.errorCode === null) throw new Error('BUSINESS_RESPONSE_UNAVAILABLE');
    } catch (error) {
      if (write) {
        markUncertain(write);
        throw new Error('BUSINESS_RESULT_UNKNOWN');
      }
      requireOperation();
      throw error;
    } finally {
      if (write) op.write = null;
    }
    if (step) rows.get(step).receipts.push({ status: reply.status, code: reply.code, errorCode: reply.errorCode });
    if (reply.errorCode === 'BUSINESS_RESULT_UNKNOWN') {
      markUncertain(write);
      throw new Error(reply.errorCode);
    }
    if (write) op.writeReplied = true;
    requireOperation();
    return reply;
  }

  function requireResult(response, status = 200, errorCode = undefined) {
    if (response.status !== status || (errorCode !== undefined && response.errorCode !== errorCode)
      || (status === 200 && response.code !== 200)) throw new Error(response.errorCode ?? 'BUSINESS_UNEXPECTED_RESPONSE');
    return response.data;
  }

  function rememberChallenge(response, purpose, username) {
    const c = requireResult(response);
    if (c?.purpose !== purpose || !['TURN_LEFT', 'TURN_RIGHT'].includes(c.action)
      || typeof c.challengeId !== 'string' || !c.challengeId.length) throw new Error('BUSINESS_INVALID_CHALLENGE');
    const serverTimestamp = response.value.timestamp;
    if (deriveChallengeDeadline(c.expiresAt, serverTimestamp, response.receivedAt, response.rtt) <= NOW()) {
      throw new Error('BUSINESS_CHALLENGE_EXPIRED');
    }
    challenge = Object.freeze({ challengeId: c.challengeId, purpose, action: c.action, expiresAt: c.expiresAt,
      capturePolicy: validateCapturePolicy(c.capturePolicy), serverTimestamp, receivedAt: response.receivedAt,
      rtt: response.rtt, username });
    paint();
  }

  function adoptState(response, explicitRecovery = false) {
    const value = response.value;
    if (response.status !== 200 || value?.profile !== context.profile || typeof value?.busy !== 'boolean'
      || (value.recovery !== null && !RECOVERY_STATES.has(value.recovery?.status))) {
      throw new Error('BUSINESS_STATE_UNAVAILABLE');
    }
    view = value;
    stateRead = 'READY';
    if (value.recovery || (explicitRecovery && !value.busy)) localUncertainty = null;
    if (observationOnly()) {
      challenge = null;
      $('business-password').value = '';
    }
    paint();
  }

  async function refreshState(op) {
    try {
      adoptState(await api(op, 'state'));
    } catch (error) {
      stateRead = 'UNAVAILABLE';
      throw error;
    }
  }

  async function inspectState() {
    if (!available() || document.hidden || stateRequest) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    stateRequest = controller;
    stateRead = 'LOADING';
    paint();
    try {
      const reply = await bridgeFetch('state', {}, controller.signal);
      if (stateRequest === controller) adoptState(reply);
    } catch {
      if (stateRequest === controller) stateRead = 'UNAVAILABLE';
    } finally {
      clearTimeout(timer);
      if (stateRequest === controller) {
        stateRequest = null;
        paint();
      }
    }
  }

  async function generate(job, resource) {
    if (capture !== job || job.resources !== resource) return;
    const start = NOW();
    const action = job.state.stage === 'TURN' ? job.state.challenge.action : null;
    const frame = await renderBusinessSyntheticFrame(job.identity, resource.frameNumber++, action);
    if (capture !== job || job.resources !== resource) return;
    const ts = NOW();
    canvas.getContext('2d').drawImage(frame, 0, 0, canvas.width, canvas.height);
    resource.source.push({ source: frame, mediaTimeMs: ts, timestampMs: ts });
    resource.timer = setTimeout(() => void generate(job, resource).catch(() => failResource(job)),
      Math.max(0, 1000 / GUIDE.analysisHz - (NOW() - start)));
  }

  function failResource(job, reason = 'CAPTURE_UNAVAILABLE') {
    if (capture === job) dispatch(job, 'RESOURCE_ERROR', { reason });
  }

  async function startResources(job) {
    if (!canCapture() || capture !== job) return finishCapture(job, null, new Error('BUSINESS_CAPTURE_UNAVAILABLE'));
    stopResources(job);
    const source = synthetic() ? createSyntheticFrameSource()
      : createCameraFrameSource({ facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } }, { video });
    const resource = { source, frameNumber: 0, smoother: createPoseSmoother(), adapter: createMediaPipeWorkerAdapter({ quality: GUIDE.quality }) };
    job.resources = resource;
    canvas.hidden = !synthetic();
    video.hidden = synthetic();
    await resource.adapter.ready();
    if (capture !== job || job.resources !== resource || !canCapture()) return;
    resource.scheduler = createFrameScheduler({
      frameSource: source, getEpoch: () => job.state.epoch, minIntervalMs: 1000 / GUIDE.analysisHz,
      analyze: frame => resource.adapter.analyze(frame), onDiscontinuity: reason => dispatch(job, 'DISCONTINUITY', { reason }),
      onError: () => failResource(job),
      onResult(observation, frame) {
        if (capture !== job || job.resources !== resource) return;
        if (observation.faceCount > 1) {
          localLock = true;
          void onBystander(false);
          finishCapture(job, null, new Error('BUSINESS_BYSTANDER_LOCK'));
          return;
        }
        return dispatch(job, 'OBSERVATION', { observation: resource.smoother.update(toImageAxisObservation(observation), NOW()),
          epoch: frame.epoch }, frame);
      },
    });
    await resource.scheduler.start();
    if (capture !== job || job.resources !== resource) return;
    dispatch(job, 'SOURCE_READY', { epoch: job.state.epoch });
    if (synthetic()) await generate(job, resource);
  }

  async function encode(job, effect, frame) {
    const { frameId, epoch, stage } = effect;
    if (frame?.frameId !== frameId || frame.epoch !== epoch || !canCapture()) return;
    try {
      const blob = await encodeFrozenFrameJpeg(frame, job.state.policy);
      dispatch(job, 'FRAME_ENCODED', { frameId, epoch, stage, blob });
    } catch {
      dispatch(job, 'FRAME_ENCODE_FAILED', { frameId, epoch, stage });
    }
  }

  async function submit(job, effect) {
    // No retry, irrespective of the response. Discard the usable challenge before sending.
    challenge = null;
    job.pending = null;
    job.state = { ...job.state, challenge: null, username: undefined };
    try {
      if (!canCapture()) throw new Error('BUSINESS_CAPTURE_UNAVAILABLE');
      const body = buildFaceSubmitFormData(effect);
      effect = null;
      const route = { LOGIN: 'face/login', UPDATE: 'face/template/update', ENROLL: 'face/enroll' }[job.purpose];
      const reply = await api(job.op, route, { method: 'POST', body, step: job.step });
      finishCapture(job, reply);
      if (reply.errorCode === 'MULTI_FACE') {
        localLock = true;
        // Receiving the projected upstream code means Bridge has already recorded the lock.
        void onBystander(true);
      }
    } catch (error) {
      finishCapture(job, null, new Error(safeCode(error?.message) ?? 'BUSINESS_CAPTURE_UNAVAILABLE'));
    }
  }

  function dispatch(job, type, fields = {}, frame = null) {
    if (capture !== job) return;
    const next = reduceCapture(job.state, { type, nowMs: NOW(), ...fields });
    job.state = next.state;
    if (['CANCELLED', 'ERROR', 'TIMEOUT'].includes(job.state.status)) {
      challenge = null;
      const write = job.op.write;
      if (write) {
        markUncertain(write);
        job.op.controller.abort();
      }
      const error = write ? 'BUSINESS_RESULT_UNKNOWN' : job.state.status === 'TIMEOUT' ? 'BUSINESS_CHALLENGE_EXPIRED'
        : job.state.status === 'ERROR' ? 'BUSINESS_CAPTURE_UNAVAILABLE' : 'BUSINESS_CAPTURE_CANCELLED';
      return finishCapture(job, null, new Error(error));
    }
    paint();
    for (const effect of next.effects) {
      switch (effect.type) {
        case 'START_CAPTURE_RESOURCES': void startResources(job).catch(() => failResource(job)); break;
        case 'STOP_CAPTURE_RESOURCES': stopResources(job); break;
        case 'RESET_SMOOTHER': job.resources?.smoother.reset({ preserveTrack: effect.preserveTrack === true }); break;
        case 'CLEAR_PREVIEW': clearPreview(); break;
        case 'SHOW_PREVIEW':
          previewUrl = URL.createObjectURL(effect.blob); preview.src = previewUrl; preview.hidden = false;
          if (job.auto) dispatch(job, 'CONFIRM_SUBMIT');
          break;
        case 'ADVANCE_READY':
          if (job.purpose !== 'LOGIN' || job.auto) dispatch(job, 'ADVANCE_READY', { epoch: effect.epoch });
          break;
        case 'CAPTURE_FRAME': return encode(job, effect, frame);
        case 'SUBMIT': void submit(job, effect); break;
        default: break;
      }
    }
  }

  function startCapture(job) {
    if (!job || !job.pending || job.state.status !== 'IDLE' || !canCapture()) return;
    const pending = job.pending;
    dispatch(job, 'START', { challenge: pending, username: pending.username,
      serverTimestamp: pending.serverTimestamp, challengeRttMs: pending.rtt + (NOW() - pending.receivedAt) });
  }

  function collect(op, step, purpose) {
    if (!challenge || challenge.purpose !== purpose || !canCapture()) throw new Error('BUSINESS_CAPTURE_UNAVAILABLE');
    if (challenge.username !== op.username) throw new Error('BUSINESS_CHALLENGE_ACCOUNT_MISMATCH');
    return new Promise((resolve, reject) => {
      const job = { op, step, purpose, auto: synthetic(), resolve, reject, identity: op.identity, pending: challenge,
        state: createCaptureState(), resources: null, ticker: null };
      challenge = null;
      capture = job;
      job.ticker = setInterval(() => {
        if (CAPTURE_LIVE.has(job.state.status)) dispatch(job, 'TICK');
        else if (job.pending && deriveChallengeDeadline(job.pending.expiresAt, job.pending.serverTimestamp,
          job.pending.receivedAt, job.pending.rtt) <= NOW()) finishCapture(job, null, new Error('BUSINESS_CHALLENGE_EXPIRED'));
      }, 100);
      paint();
      if (job.auto) startCapture(job);
    });
  }

  async function runStep(op, step, password) {
    const get = (route, mode) => api(op, route, { step, mode });
    const post = (route, body) => api(op, route, { method: 'POST', step, body });
    const status = async () => requireResult(await get('face/status'));
    const requirePassword = () => {
      if (!password) throw new Error('BUSINESS_PASSWORD_REQUIRED');
      return password;
    };
    const need = (ok, code = 'BUSINESS_UNEXPECTED_RESPONSE') => { if (!ok) throw new Error(code); };
    const passwordLogin = async () => {
      challenge = null;
      const data = requireResult(await post('auth/login', { username: op.username, password: requirePassword() }));
      need(data?.tokenStoredInBridge === true && data?.user?.username === op.username);
    };
    const reauth = async (purpose, consent) => {
      need(op.consent && typeof consent?.version === 'string', 'BUSINESS_CONSENT_REQUIRED');
      challenge = null;
      rememberChallenge(await post('face/reauth', { purpose, currentPassword: requirePassword(),
        consentAccepted: true, consentVersion: consent.version }), purpose, op.username);
    };
    const loginChallenge = async () => {
      challenge = null;
      rememberChallenge(await post('face/challenge', { username: op.username }), 'LOGIN', op.username);
    };
    if (['D-02', 'D-03', 'D-04', 'D-05', 'D-06', 'D-09', 'D-10', 'D-11'].includes(step)) {
      need(view?.auth?.user?.username === op.username, 'BUSINESS_ACTIVE_ACCOUNT_REQUIRED');
    }
    switch (step) {
      case 'D-01': await passwordLogin(); break;
      case 'D-02': need(['NOT_ENROLLED', 'ACTIVE', 'REVOKED'].includes((await status()).status)); break;
      case 'D-03': await reauth('ENROLL', view?.faceStatus?.consent ?? (await status()).consent); break;
      case 'D-04': requireResult(await collect(op, step, 'ENROLL')); break;
      case 'D-05': { const active = await status(); need(active.status === 'ACTIVE' && typeof active.templateVersion === 'string'); break; }
      case 'D-06': {
        const before = await status();
        need(before.status === 'ACTIVE' && typeof before.templateVersion === 'string' && Number.isSafeInteger(before.enrolledAt));
        await reauth('UPDATE', before.consent);
        requireResult(await collect(op, step, 'UPDATE'));
        const after = await status();
        need(after.status === 'ACTIVE' && typeof after.templateVersion === 'string' && after.templateVersion !== before.templateVersion
          && after.enrolledAt === before.enrolledAt);
        break;
      }
      case 'D-07': await loginChallenge(); break;
      case 'D-08': {
        const before = view?.auth;
        const response = await collect(op, step, 'LOGIN');
        if (synthetic() && op.identity === 'identity-b') {
          requireResult(response, 401, 'FACE_AUTH_FAILED');
          await refreshState(op);
          need(!before?.activeJwtStored || (view?.auth?.activeJwtStored === true && view.auth.user?.username === before.user?.username));
        } else {
          const data = requireResult(response);
          need(data?.tokenStoredInBridge === true && data?.user?.username === op.username);
        }
        break;
      }
      case 'D-09': need(requireResult(await get('auth/me'))?.username === op.username); break;
      case 'D-10':
        requireResult(await get('rbac/persons'));
        requireResult(await get('rbac/approvals-pending'), 403);
        requireResult(await get('rbac/persons', 'NONE'), 401);
        break;
      case 'D-11': {
        requireResult(await post('face/revoke', { currentPassword: requirePassword() }));
        need((await status()).status === 'REVOKED');
        break;
      }
      case 'D-12':
        await loginChallenge();
        requireResult(await collect(op, step, 'LOGIN'), 401, 'FACE_AUTH_FAILED');
        break;
      case 'D-13':
        await passwordLogin();
        requireResult(await post('auth/logout'));
        break;
      case 'D-14':
        need(view?.auth?.activeJwtStored === false && view.auth.revokedJwtStored === true, 'BUSINESS_REVOKED_TOKEN_NOT_AVAILABLE');
        requireResult(await get('auth/me', 'REVOKED'), 401);
        requireResult(await get('face/status', 'NONE'), 401);
        break;
      default: throw new Error('BUSINESS_UNKNOWN_STEP');
    }
    await refreshState(op);
  }

  async function checkHealth(op) {
    const response = await api(op, 'health');
    const health = response.value?.data ?? response.value;
    if (response.status !== 200 || health?.database !== 'UP' || !health?.revocationMode || !health?.revocationStoreStatus) {
      throw new Error('BUSINESS_HEALTH_UNAVAILABLE');
    }
    return health;
  }

  async function observeStep(op, step) {
    if (step === 'D-10') {
      await api(op, 'rbac/persons', { step });
      await api(op, 'rbac/approvals-pending', { step });
      await api(op, 'rbac/persons', { step, mode: 'NONE' });
    } else {
      await api(op, step === 'D-09' ? 'auth/me' : 'face/status', { step });
    }
    await refreshState(op);
  }

  async function operate(action) {
    if (!available() || operation || stateRequest || (action === 'ALL' && !h2Synthetic())
      || (action === 'RECOVER' ? !canRecover()
        : !OBSERVATION_ACTIONS.has(action) && !canWrite() && !(action === 'D-01' && canRecoveryLogin()))) return;
    const manualRecovery = action === 'RECOVER' && priorUnknown();
    if (manualRecovery && !window.confirm('确认旧隔离 Java 进程已停止，旧请求已无在途事务，且已核对当前本人的模板状态？')) return;
    const op = { controller: new AbortController(), username: $('business-username').value.trim(),
      consent: $('business-consent').checked, identity: action === 'ALL' || !h2Synthetic() ? 'identity-a' : $('business-identity').value,
      write: null, writeReplied: false };
    let password = ['ALL', 'D-01', 'D-03', 'D-06', 'D-11', 'D-13'].includes(action) ? $('business-password').value : '';
    if (password || action === 'RESET') $('business-password').value = '';
    operation = op;
    let current = null;
    announce('BUSY', '正在执行隔离业务请求…');
    onChange();
    try {
      if (action === 'STATE') {
        await refreshState(op);
        announce(observationOnly() || view.busy ? 'OBSERVATION' : 'PASS', 'Bridge 状态已刷新。');
      } else if (action === 'HEALTH') {
        const health = await checkHealth(op);
        announce(observationOnly() ? 'OBSERVATION' : 'PASS',
          `业务健康 HTTP 200 · 数据库 ${safeCode(health.database) ?? '已报告'} · 撤销存储 ${safeCode(health.revocationStoreStatus) ?? '已报告'}`);
      } else if (action === 'EXPORT') {
        const reply = await api(op, 'export');
        if (reply.status !== 200) throw new Error('BUSINESS_EXPORT_UNAVAILABLE');
        const link = document.createElement('a');
        const url = URL.createObjectURL(new Blob([JSON.stringify(reply.value, null, 2)], { type: 'application/json' }));
        link.href = url;
        link.download = 'yixun-face-business-summary.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
        announce(observationOnly() ? 'OBSERVATION' : 'PASS', '已导出 Bridge 的白名单脱敏步骤。');
      } else if (action === 'RECOVER') {
        challenge = null;
        const prior = view?.recoveryHistory?.at(-1);
        const reply = await api(op, 'session/recover', {
          method: 'POST', ...(manualRecovery ? { body: { confirmPriorInstanceStopped: true } } : {}),
        });
        if (reply.status !== 200) throw new Error(reply.errorCode ?? 'BUSINESS_RECOVERY_UNAVAILABLE');
        adoptState(reply, true);
        const terminal = view?.recoveryHistory?.at(-1);
        const ended = terminal?.status === 'UPSTREAM_FINISHED' && (terminal.at !== prior?.at || terminal.step !== prior?.step);
        announce(observationOnly() ? 'UNKNOWN' : 'OBSERVATION', manualRecovery
          ? '旧实例写入锁已解除；原业务结果仍未知。'
          : ended
          ? '已确认上游请求结束。原结果仍未知；请用密码重新登录并核对本人状态。'
          : '恢复检查已返回。请核对当前登录和本人状态，勿重放未确认的请求。');
      } else if (action === 'RESET') {
        challenge = null;
        const reply = await api(op, 'session/reset', { method: 'POST' });
        if (reply.status !== 200) throw new Error(reply.errorCode ?? 'BUSINESS_RESET_UNAVAILABLE');
        for (const item of rows.values()) { item.decision = 'PENDING'; item.receipts = []; }
        $('business-consent').checked = false;
        adoptState(reply);
        announce('PASS', '已清空当前页面的 Bridge 登录托管和步骤；未改动 Java 测试数据库。');
      } else if (observationOnly() && READ_STEPS.has(action)) {
        current = rows.get(action);
        current.decision = 'BUSY'; current.receipts = [];
        announce('BUSY', `${action} 正在观察`);
        await observeStep(op, action);
        current.decision = 'OBSERVATION';
        announce('OBSERVATION', `${action} 仅为当前状态观察，不能确认先前请求的结果。`);
      } else {
        if (!op.username) throw new Error('BUSINESS_USERNAME_REQUIRED');
        if (action === 'ALL' && !op.consent) throw new Error('BUSINESS_CONSENT_REQUIRED');
        if (action === 'ALL') await checkHealth(op);
        for (const id of action === 'ALL' ? STEPS.map(([id]) => id) : [action]) {
          current = rows.get(id);
          current.decision = 'BUSY'; current.receipts = [];
          announce('BUSY', `${id} 进行中`);
          await runStep(op, id, password);
          current.decision = 'PASS';
        }
        announce(priorUnknown() ? 'OBSERVATION' : 'PASS', priorUnknown()
          ? '本实例密码登录成功。请执行 D-02 核对本人模板状态。'
          : action === 'ALL' ? '合成闭环 D-01～D-14 均按预期执行。' : `${action} 已按预期执行。`);
      }
    } catch (error) {
      const code = safeCode(error?.message) ?? 'BUSINESS_REQUEST_UNAVAILABLE';
      const cancelled = code === 'BUSINESS_CAPTURE_CANCELLED' || code === 'BUSINESS_OPERATION_CANCELLED';
      const uncertain = code === 'BUSINESS_RESULT_UNKNOWN'
        || (action === 'RECOVER' && ['BUSINESS_RESULT_STILL_UNCONFIRMED', 'BUSINESS_REQUEST_IN_FLIGHT'].includes(code));
      if (current) current.decision = uncertain ? 'UNKNOWN' : cancelled ? 'CANCELLED' : 'FAIL';
      if (uncertain) {
        announce('UNKNOWN', `${action} · ${code}。原结果未确认，请勿重放请求。`);
        stateRead = 'UNREAD';
      } else if (cancelled) {
        announce('CANCELLED', op.writeReplied ? '已停止本次操作。已返回的业务请求请查看步骤回执。'
          : '已取消，本次没有已发送且待确认的业务写入。');
      } else {
        announce('FAIL', `${action} · ${code}。`);
      }
    } finally {
      password = '';
      if (operation === op) operation = null;
      paint();
      onChange();
    }
  }

  function cancel() {
    const write = operation?.write;
    if (write) markUncertain(write);
    operation?.controller.abort();
    stateRequest?.abort();
    stateRequest = null;
    stateRead = 'UNREAD';
    challenge = null;
    $('business-password').value = '';
    if (capture) finishCapture(capture, null, new Error(write ? 'BUSINESS_RESULT_UNKNOWN' : 'BUSINESS_CAPTURE_CANCELLED'));
  }

  for (const [id, action] of [['business-health', 'HEALTH'], ['business-reset', 'RESET'],
    ['business-export', 'EXPORT'], ['business-run-all', 'ALL'],
    ['business-state-refresh', 'STATE'], ['business-recover', 'RECOVER']]) {
    $(id).onclick = event => { if (event.isTrusted) void operate(action); };
  }
  $('business-camera-start').onclick = event => { if (event.isTrusted && context.allowCamera) startCapture(capture); };
  $('business-confirm').onclick = event => {
    if (!event.isTrusted || !capture || !canCapture()) return;
    if (capture.state.status === 'READY' && capture.purpose === 'LOGIN') dispatch(capture, 'ADVANCE_READY', { epoch: capture.state.epoch });
    else if (capture.state.status === 'CONFIRM') dispatch(capture, 'CONFIRM_SUBMIT');
  };
  $('business-recapture').onclick = event => {
    if (event.isTrusted && capture && canCapture() && capture.state.status === 'CONFIRM') dispatch(capture, 'RECAPTURE');
  };
  $('business-cancel').onclick = event => { if (event.isTrusted) cancel(); };

  return {
    get busy() { return operation !== null; },
    cancel,
    update(next) {
      const left = context.visible && !next.visible;
      const scopeChanged = context.allowCamera !== next.allowCamera || (context.cameraConfirmed && !next.cameraConfirmed);
      context = next;
      if (left || scopeChanged || (next.locked && (operation || challenge))) cancel();
      if (stateRead === 'UNREAD' && !operation) void inspectState();
      paint();
    },
    resetView() {
      cancel();
      if (view) view = { ...view, auth: null, faceStatus: null, steps: [] };
      for (const item of rows.values()) { item.decision = 'PENDING'; item.receipts = []; }
      $('business-consent').checked = false;
      announce('IDLE', '当前页面尚未执行隔离业务步骤。');
    },
  };
}
