import { CANDIDATE_CAPTURE_CONFIG } from './candidate-config.js';

/** @typedef {{yaw:number,pitch:number,roll:number}} Pose */
/** @typedef {{x:number,y:number,width:number,height:number}} FaceBox Normalized, unmirrored source coordinates. */
/** @typedef {{ok:boolean,code:string,brightness:number|null,blurVar:number|null,tooClose:boolean,tooFar:boolean,outOfBounds:boolean,offCenter:boolean}} PoseQuality */
/** @typedef {{frameId:number,epoch:number,mediaTimeMs:number,timestampMs:number,source:CanvasImageSource}} PoseFrame */
/** @typedef {{frameId:number,epoch:number,mediaTimeMs:number,timestampMs:number,faceCount:number,bbox:FaceBox|null,quality:PoseQuality,rawPose:Pose|null,smoothedPose:Pose|null,trackBroken?:boolean,adapterKind:'synthetic'|'mediapipe-worker'}} PoseObservation */
/** @typedef {{faceCount?:number,bbox?:FaceBox|null,quality?:Partial<PoseQuality>,rawPose?:Pose|null}} PoseSample */
/** @typedef {{analyze:(frame:PoseFrame)=>Promise<PoseObservation>,ready:()=>Promise<unknown>,dispose:()=>void|Promise<void>}} PoseAdapter */

const finitePose = pose => pose != null && [pose.yaw, pose.pitch, pose.roll].every(Number.isFinite);
const EMPTY_QUALITY = Object.freeze({
  ok: false, code: 'NO_FACE', brightness: null, blurVar: null,
  tooClose: false, tooFar: false, outOfBounds: false, offCenter: false,
});

/** @param {FaceBox|null|undefined} box @returns {boolean} */
export function isValidTrackBox(box) {
  if (!box) return false;
  const { x, y, width, height } = box;
  return [x, y, width, height].every(Number.isFinite)
    && x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1;
}

/**
 * Candidate image-space continuity only; a matching box cannot establish identity.
 * @param {FaceBox|null} previous @param {FaceBox} next
 * @param {{maxTrackCenterShiftRatio?:number,maxTrackScaleRatio?:number}} [limits]
 */
export function trackGeometryBroken(previous, next, {
  maxTrackCenterShiftRatio = CANDIDATE_CAPTURE_CONFIG.maxTrackCenterShiftRatio,
  maxTrackScaleRatio = CANDIDATE_CAPTURE_CONFIG.maxTrackScaleRatio,
} = {}) {
  if (!isValidTrackBox(previous) || !isValidTrackBox(next)) return false;
  const centerXShift = (next.x - previous.x) + (next.width - previous.width) / 2;
  const centerYShift = (next.y - previous.y) + (next.height - previous.height) / 2;
  const shortestEdge = Math.min(previous.width, previous.height, next.width, next.height);
  const largestScaleChange = Math.max(next.width / previous.width, previous.width / next.width,
    next.height / previous.height, previous.height / next.height);
  return Math.hypot(centerXShift, centerYShift) > maxTrackCenterShiftRatio * shortestEdge
    || largestScaleChange > maxTrackScaleRatio;
}

/** External EMA for a continuous, correctly ordered single-face track. */
export function createPoseSmoother({
  alpha = CANDIDATE_CAPTURE_CONFIG.emaAlpha,
  maxGapMs = CANDIDATE_CAPTURE_CONFIG.resultGapMs,
  maxAgeMs = CANDIDATE_CAPTURE_CONFIG.maxResultAgeMs,
  faceLostMs = CANDIDATE_CAPTURE_CONFIG.faceLostMs,
  maxTrackCenterShiftRatio = CANDIDATE_CAPTURE_CONFIG.maxTrackCenterShiftRatio,
  maxTrackScaleRatio = CANDIDATE_CAPTURE_CONFIG.maxTrackScaleRatio,
} = {}) {
  if (!(alpha > 0 && alpha <= 1) || !Number.isFinite(maxGapMs) || maxGapMs <= 0
    || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !Number.isFinite(faceLostMs) || faceLostMs <= 0
    || !Number.isFinite(maxTrackCenterShiftRatio) || maxTrackCenterShiftRatio <= 0
    || !Number.isFinite(maxTrackScaleRatio) || maxTrackScaleRatio <= 1) {
    throw new TypeError('INVALID_POSE_SMOOTHER_CONFIG');
  }
  let last = null;
  let previous = null;
  let lastTrackBox = null;
  let faceLostSinceMs = null;
  const clearTrack = () => { previous = lastTrackBox = faceLostSinceMs = null; };
  return {
    /** @param {{preserveTrack?:boolean}} [options] */
    reset({ preserveTrack = false } = {}) {
      if (preserveTrack) previous = null;
      else { last = null; clearTrack(); }
    },
    /** @param {PoseObservation} observation @param {number} [nowMs] Monotonic observation receipt time. */
    update(observation, nowMs = observation.timestampMs) {
      const { rawPose, faceCount, quality, epoch, frameId, mediaTimeMs, timestampMs, bbox } = observation;
      const rejected = (trackBroken = false) => ({ ...observation, smoothedPose: null, trackBroken });
      if (![frameId, epoch, mediaTimeMs, timestampMs, nowMs].every(Number.isFinite)) { previous = null; return rejected(); }
      if (last && (epoch < last.epoch || (last.epoch === epoch && (frameId <= last.frameId
        || mediaTimeMs <= last.mediaTimeMs || timestampMs <= last.timestampMs)))) {
        return rejected();
      }
      if (last && (epoch !== last.epoch || timestampMs - last.timestampMs > maxGapMs
        || mediaTimeMs - last.mediaTimeMs > maxGapMs || nowMs - timestampMs > maxGapMs)) clearTrack();
      if (nowMs < timestampMs || nowMs - timestampMs > maxAgeMs) {
        previous = null;
        return rejected();
      }
      last = { frameId, epoch, mediaTimeMs, timestampMs };
      if (faceCount > 1) { clearTrack(); return rejected(); }
      if (faceLostSinceMs !== null && nowMs - faceLostSinceMs >= faceLostMs) clearTrack();
      if (faceCount === 0) {
        faceLostSinceMs ??= nowMs;
        previous = null;
        return rejected();
      }
      faceLostSinceMs = null;
      if (faceCount !== 1 || !isValidTrackBox(bbox)) {
        previous = null;
        return rejected();
      }
      if (trackGeometryBroken(lastTrackBox, bbox, { maxTrackCenterShiftRatio, maxTrackScaleRatio })) {
        clearTrack();
        return rejected(true);
      }
      if (quality?.ok !== true || !finitePose(rawPose)) {
        previous = null;
        return rejected();
      }
      const { x, y, width, height } = bbox;
      lastTrackBox = { x, y, width, height };
      const continuous = previous?.epoch === epoch && timestampMs - previous.timestampMs <= maxGapMs
        && mediaTimeMs - previous.mediaTimeMs <= maxGapMs;
      const blend = axis => previous.pose[axis] + alpha * (rawPose[axis] - previous.pose[axis]);
      const pose = continuous ? { yaw: blend('yaw'), pitch: blend('pitch'), roll: blend('roll') } : { ...rawPose };
      previous = { frameId, epoch, mediaTimeMs, timestampMs, pose };
      return { ...observation, smoothedPose: { ...pose }, trackBroken: false };
    },
  };
}

/** Read a scaled, row-major 4×4 face transform as local preview angles in degrees. */
export function poseFromMatrix(matrix) {
  const m = matrix?.data;
  if (matrix?.rows !== 4 || matrix?.columns !== 4 || m?.length !== 16 || !Array.from(m).every(Number.isFinite)) {
    throw new Error('INVALID_FACE_TRANSFORM');
  }
  // Rotation ZYX: the translation column is deliberately excluded. Normalize columns
  // by a common scale implicit in atan2, without passing matrix data to the UI.
  if (Math.min(Math.hypot(m[0], m[4], m[8]), Math.hypot(m[1], m[5], m[9]), Math.hypot(m[2], m[6], m[10])) < 1e-6) {
    throw new Error('INVALID_FACE_TRANSFORM');
  }
  const degrees = 180 / Math.PI;
  return {
    yaw: Math.atan2(-m[8], Math.hypot(m[0], m[4])) * degrees,
    pitch: Math.atan2(m[9], m[10]) * degrees,
    roll: Math.atan2(m[4], m[0]) * degrees,
  };
}

/** @param {PoseFrame} frame @param {PoseObservation['adapterKind']} adapterKind @param {PoseSample} result */
function observationFor(frame, adapterKind, result = {}) {
  const { frameId, epoch, mediaTimeMs, timestampMs } = frame;
  const { faceCount = 1, bbox = null, quality, rawPose } = result;
  if (!Number.isInteger(faceCount) || faceCount < 0 || faceCount > 2) throw new Error('INVALID_POSE_OBSERVATION');
  return {
    frameId, epoch, mediaTimeMs, timestampMs, faceCount, bbox: faceCount === 1 ? bbox : null,
    quality: faceCount === 1 ? { ...EMPTY_QUALITY, code: 'OK', ok: true, ...quality }
      : { ...EMPTY_QUALITY, code: faceCount === 0 ? 'NO_FACE' : 'MULTI_FACE' },
    rawPose: faceCount === 1 && finitePose(rawPose) ? { yaw: rawPose.yaw, pitch: rawPose.pitch, roll: rawPose.roll } : null,
    smoothedPose: null, adapterKind,
  };
}

/**
 * Supply scripted synthetic observations and optional deterministic timing.
 * @param {{observe?:(frame:PoseFrame)=>PoseSample|Promise<PoseSample>,delayMs?:number|((frame:PoseFrame)=>number)}} [options]
 * @returns {PoseAdapter}
 */
export function createSyntheticPoseAdapter({ observe = () => ({ rawPose: { yaw: 0, pitch: 0, roll: 0 },
  bbox: { x: 0.32, y: 0.26, width: 0.36, height: 0.48 } }), delayMs = 0 } = {}) {
  let closed = false;
  const timers = new Map();
  return {
    async ready() { if (closed) throw new Error('POSE_ADAPTER_DISPOSED'); },
    /** @param {PoseFrame} frame */
    async analyze(frame) {
      if (closed) throw new Error('POSE_ADAPTER_DISPOSED');
      const delay = typeof delayMs === 'function' ? delayMs(frame) : delayMs;
      if (delay > 0) await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { timers.delete(timer); resolve(); }, delay);
        timers.set(timer, reject);
      });
      const value = await observe(frame);
      if (closed) throw new Error('POSE_ADAPTER_DISPOSED');
      return observationFor(frame, 'synthetic', value);
    },
    dispose() {
      closed = true;
      for (const [timer, reject] of timers) { clearTimeout(timer); reject(new Error('POSE_ADAPTER_DISPOSED')); }
      timers.clear();
    },
  };
}

/**
 * D.2 admitted assets only: CPU/WASM, browser loopback, no camera and no uploads.
 * @param {{workerUrl?:string,wasmBaseUrl?:string,modelAssetUrl?:string,timeoutMs?:number,quality?:Partial<typeof CANDIDATE_CAPTURE_CONFIG.quality>}} [options]
 * @returns {PoseAdapter}
 */
export function createMediaPipeWorkerAdapter({
  workerUrl = '/worker-mediapipe.mjs', wasmBaseUrl = '/assets/mediapipe/wasm',
  modelAssetUrl = '/assets/mediapipe/face_landmarker.task', timeoutMs = 8_000, quality,
} = {}) {
  const origin = globalThis.location?.origin;
  if (!/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin ?? '')) throw new Error('POSE_WORKER_LOOPBACK_ONLY');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('INVALID_POSE_WORKER_TIMEOUT');
  const sameOriginPath = value => {
    const parsed = new URL(value, origin);
    if (parsed.origin !== origin || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('POSE_WORKER_ORIGIN_INVALID');
    }
    return parsed.pathname;
  };
  const entry = sameOriginPath(workerUrl);
  const options = {
    wasmBaseUrl: sameOriginPath(wasmBaseUrl), modelAssetUrl: sameOriginPath(modelAssetUrl),
    quality: { ...CANDIDATE_CAPTURE_CONFIG.quality, ...quality },
  };
  if (options.wasmBaseUrl !== '/assets/mediapipe/wasm' || options.modelAssetUrl !== '/assets/mediapipe/face_landmarker.task') {
    throw new Error('POSE_WORKER_ASSETS_INVALID');
  }
  // The pinned classic WASM glue uses importScripts. The classic worker
  // dynamically imports the ESM SDK and does not require a module worker.
  const worker = new Worker(entry, { type: 'classic', name: 'p2-d3-guide' });
  let closed = false;
  let closing = false;
  let busy = false;
  let nextId = 0;
  let ready;
  const pending = new Map();

  function terminate(code) {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(code));
    }
    pending.clear();
    worker.terminate();
  }
  worker.onerror = event => { event.preventDefault?.(); terminate('POSE_WORKER_ERROR'); };
  worker.onmessageerror = () => terminate('POSE_WORKER_PROTOCOL_ERROR');
  worker.onmessage = ({ data }) => {
    const request = pending.get(data?.id);
    if (!request) return;
    if (data.error) { terminate('POSE_WORKER_OPERATION_FAILED'); return; }
    clearTimeout(request.timer);
    pending.delete(data.id);
    request.resolve(data.value);
  };

  function send(command, payload = undefined, transfer = []) {
    if (closed) return Promise.reject(new Error('POSE_ADAPTER_DISPOSED'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => terminate('POSE_WORKER_TIMEOUT'), timeoutMs);
      pending.set(id, { timer, resolve, reject });
      try { worker.postMessage({ id, command, payload }, transfer); }
      catch { terminate('POSE_WORKER_POST_FAILED'); }
    });
  }

  function ensureReady() {
    if (closed || closing) return Promise.reject(new Error('POSE_ADAPTER_DISPOSED'));
    ready ??= send('init', options).then(value => {
      if (value?.initialized !== true || value.numFaces !== 2 || value.delegate !== 'CPU') {
        terminate('POSE_WORKER_PROTOCOL_ERROR');
        throw new Error('POSE_WORKER_PROTOCOL_ERROR');
      }
      return value;
    });
    return ready;
  }
  return {
    ready: ensureReady,
    /** @param {PoseFrame} frame */
    async analyze(frame) {
      if (busy) throw new Error('POSE_WORKER_BUSY');
      busy = true;
      let image;
      try {
        await ensureReady();
        // Transfer a copy. The scheduler still owns the same unmirrored source
        // and can encode it after this observation; the worker closes its copy.
        image = await createImageBitmap(frame.source);
        if (closed) throw new Error('POSE_ADAPTER_DISPOSED');
        const result = await send('detect', { image }, [image]);
        if (!result || (result.faceCount === 1 && (!result.bbox || !finitePose(result.rawPose)
          || typeof result.quality?.ok !== 'boolean'))) throw new Error('POSE_WORKER_PROTOCOL_ERROR');
        return observationFor(frame, 'mediapipe-worker', result);
      } finally {
        image?.close();
        busy = false;
      }
    },
    async dispose() {
      if (closed || closing) return;
      closing = true;
      if (busy || pending.size > 0 || !ready) { terminate('POSE_ADAPTER_DISPOSED'); return; }
      // Normally close the landmarker, then terminate. A stuck worker cannot
      // hold resources after the short close budget.
      let shutdownTimer;
      try {
        await Promise.race([send('close'), new Promise(resolve => { shutdownTimer = setTimeout(resolve, 250); })]);
      } catch { /* The worker is already unavailable. */ }
      finally { clearTimeout(shutdownTimer); terminate('POSE_ADAPTER_DISPOSED'); }
    },
  };
}
