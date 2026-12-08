import { renderSyntheticFrame } from './render.mjs';

/** @typedef {'CPU'|'GPU'} Delegate */
/** @typedef {'classic'|'module'} WorkerKind */
/** @typedef {{delegate?:Delegate,workerType?:WorkerKind,numFaces?:1|2,fallbackToCpu?:boolean,simulateGpuUnavailable?:boolean,legacyWasmForModule?:boolean}} InitOptions */
/** @typedef {{layer:'A'|'B',faces?:0|1|2,variant?:number}} SampleOptions */
/** @typedef {{resolve:Function,reject:Function,timer:number}} Pending */

let worker = null;
/** @type {Pending|null} */
let pending = null;
let state = 'IDLE';
let sequence = 0;
let queuePeak = 0;
const status = document.querySelector('#status');
const policyCounts = new Map();
let policyViolationCount = 0;
let externalAttemptCount = 0;

/** @param {string} reason */
function rejectPending(reason) {
  if (!pending) return;
  clearTimeout(pending.timer);
  const { reject } = pending;
  pending = null;
  reject(new Error(reason));
}

/** @param {WorkerKind} kind */
function makeWorker(kind) {
  const url = kind === 'classic' ? './worker-classic.js' : './worker-module.mjs';
  const candidate = new Worker(new URL(url, import.meta.url), { type: kind });
  candidate.onerror = (event) => {
    event.preventDefault();
    rejectPending('WORKER_LOAD_FAILED');
  };
  candidate.onmessageerror = () => rejectPending('WORKER_PROTOCOL_ERROR');
  candidate.onmessage = ({ data }) => {
    if (data.kind === 'policyViolation') {
      policyViolationCount += 1;
      if (data.externalAttempt === true) externalAttemptCount += 1;
      const directive = /^[a-z-]{1,40}$/.test(data.directive) ? data.directive : 'other';
      policyCounts.set(directive, (policyCounts.get(directive) ?? 0) + 1);
      return;
    }
    if (worker !== candidate || !pending || data.id !== sequence) return;
    if (data.error) {
      rejectPending(data.error);
      return;
    }
    clearTimeout(pending.timer);
    const { resolve } = pending;
    pending = null;
    resolve(data.value);
  };
  return candidate;
}

/** @param {string} command @param {object} payload @param {Transferable[]} [transfer] */
function send(command, payload, transfer = []) {
  if (!worker || pending) throw new Error('WORKER_NOT_AVAILABLE');
  const active = worker;
  return new Promise((resolve, reject) => {
    sequence += 1;
    const timer = setTimeout(() => {
      if (worker === active) rejectPending('WORKER_TIMEOUT');
    }, command === 'init' ? 30000 : 10000);
    pending = { resolve, reject, timer };
    try {
      active.postMessage({ id: sequence, command, payload }, transfer);
    } catch {
      rejectPending('WORKER_POST_FAILED');
    }
  });
}

function terminate() {
  if (!worker) return false;
  worker.terminate();
  worker = null;
  rejectPending('WORKER_TERMINATED');
  return true;
}

/** @param {InitOptions} [options] */
async function init({
  delegate = 'CPU', workerType = 'classic', numFaces = 2,
  fallbackToCpu = false, simulateGpuUnavailable = false, legacyWasmForModule = false,
} = {}) {
  if (state !== 'IDLE') throw new Error('HARNESS_BUSY');
  if (!['CPU', 'GPU'].includes(delegate) || !['classic', 'module'].includes(workerType)
    || ![1, 2].includes(numFaces) || (simulateGpuUnavailable && (delegate !== 'GPU' || !fallbackToCpu))
    || (legacyWasmForModule && workerType !== 'module')) {
    throw new Error('INVALID_INIT_OPTIONS');
  }
  let delegateUsed = delegate;
  let fallbackReason = null;
  const started = performance.now();
  state = 'STARTING';
  queuePeak = 0;
  try {
    try {
      if (simulateGpuUnavailable) throw new Error('GPU_UNAVAILABLE_INJECTED');
      worker = makeWorker(workerType);
      await send('init', { delegate, numFaces, legacyWasmForModule });
    } catch (error) {
      terminate();
      if (delegate !== 'GPU' || !fallbackToCpu) throw error;
      fallbackReason = error.message;
      delegateUsed = 'CPU';
      worker = makeWorker(workerType);
      await send('init', { delegate: delegateUsed, numFaces, legacyWasmForModule });
    }
    state = 'READY';
    status.textContent = '合成模型已就绪';
    return { status: 'READY', requestedDelegate: delegate, delegateUsed, workerType, fallbackReason, initMs: performance.now() - started };
  } catch (error) {
    const terminated = terminate();
    state = 'IDLE';
    status.textContent = '初始化失败，未启动推理';
    const failure = new Error(['WORKER_INIT_FAILED', 'WORKER_LOAD_FAILED', 'WORKER_TIMEOUT'].includes(error.message)
      ? error.message : 'WORKER_INIT_FAILED');
    failure.terminated = terminated;
    throw failure;
  }
}

/** @param {SampleOptions} options */
async function sample({ layer, faces = layer === 'A' ? 0 : 1, variant = 0 }) {
  if (state !== 'READY') throw new Error('HARNESS_NOT_READY');
  if (layer === 'A' ? faces !== 0 : layer !== 'B' || ![1, 2].includes(faces)) {
    throw new Error('INVALID_SYNTHETIC_LAYER');
  }
  if (!Number.isSafeInteger(variant) || variant < 0) throw new Error('INVALID_SYNTHETIC_VARIANT');
  state = 'DETECTING';
  queuePeak = Math.max(queuePeak, 1);
  let image = null;
  const started = performance.now();
  try {
    image = await renderSyntheticFrame(faces, variant);
    const result = await send('detect', { image }, [image]);
    image = null; // transferred ownership is closed by the Worker
    return { layer, expectedFaceCount: faces, stage2Triggered: result.faceCount > 0, ...result, resultAgeMs: performance.now() - started, queuePeak };
  } catch (error) {
    // A timed-out or failed detection must not allow a second frame to queue
    // behind unknown work. Termination drops the worker and all its resources.
    terminate();
    state = 'IDLE';
    status.textContent = '推理失败，Worker 已终止';
    throw error;
  } finally {
    image?.close();
    if (state === 'DETECTING') state = 'READY';
  }
}

async function destroy() {
  if (state === 'IDLE') return { closed: false, terminated: false };
  if (state !== 'READY') throw new Error('HARNESS_BUSY');
  state = 'CLOSING';
  let closed = false;
  let terminated = false;
  try {
    ({ closed } = await send('close', {}));
  } finally {
    terminated = terminate();
    state = 'IDLE';
    status.textContent = '已关闭模型和 Worker';
  }
  return { closed, terminated };
}

function capabilities() {
  return {
    sharedArrayBufferAvailable: typeof SharedArrayBuffer !== 'undefined',
    crossOriginIsolated,
    webGpuAvailable: Boolean(navigator.gpu),
    offscreenCanvasAvailable: typeof OffscreenCanvas !== 'undefined',
  };
}

function workerPolicySummary() {
  return { count: policyViolationCount, externalAttemptCount, byDirective: Object.fromEntries(policyCounts) };
}

window.guideHarness = Object.freeze({ init, sample, destroy, capabilities, workerPolicySummary });
