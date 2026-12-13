import { CANDIDATE_CAPTURE_CONFIG } from './candidate-config.js';
import { validateJpegBudget } from './jpeg-budget.js';
import { isValidTrackBox, trackGeometryBroken } from './pose-adapter.js';

/** @typedef {'ENROLL'|'UPDATE'|'LOGIN'} CapturePurpose */
/** @typedef {'FRONT'|'TURN'|'RETURN'} CaptureStage */
/** @typedef {{targetFrames:number,captureIntervalMs:number,maxFrames:number,maxWidth:number,maxHeight:number,maxFrameBytes:number,maxRequestBytes:number}} CapturePolicy */
/** @typedef {{challengeId:string,purpose:CapturePurpose,action:'TURN_LEFT'|'TURN_RIGHT',expiresAt:number,capturePolicy:CapturePolicy}} FaceChallenge */
/** @typedef {{frameId:number,epoch:number,stage:CaptureStage,timestampMs:number,blob:Blob}} RetainedFrame */
/** @typedef {{state:ReturnType<typeof createCaptureState>,effects:Array<{type:string,[key:string]:unknown}>}} CaptureTransition */

const STAGES = ['FRONT', 'TURN', 'RETURN'];
const ACTIVE = ['WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD', 'RETURN_STABLE'];
const LIVE = ['LOAD_CAMERA', ...ACTIVE, 'READY', 'CONFIRM', 'SUBMIT'];
const POLICY_KEYS = ['targetFrames', 'captureIntervalMs', 'maxFrames', 'maxWidth', 'maxHeight', 'maxFrameBytes', 'maxRequestBytes'];

/** Validate and copy the seven server fields; never fill gaps with local defaults. @param {unknown} policy @returns {CapturePolicy} */
export function validateCapturePolicy(policy) {
  if (!policy || !POLICY_KEYS.every((key) => Number.isSafeInteger(policy[key]) && policy[key] > 0)
    || policy.targetFrames < 3 || policy.targetFrames > policy.maxFrames || policy.maxFrames > 8
    || policy.maxWidth > 640 || policy.maxHeight > 480 || policy.maxFrameBytes > 204800
    || policy.maxRequestBytes > 3145728 || policy.maxFrameBytes > policy.maxRequestBytes) {
    throw new Error('INVALID_CAPTURE_POLICY');
  }
  return Object.freeze(Object.fromEntries(POLICY_KEYS.map((key) => [key, policy[key]])));
}

/** @param {number} targetFrames @returns {Readonly<Record<CaptureStage, number>>} */
export function captureStageQuotas(targetFrames) {
  if (!Number.isSafeInteger(targetFrames) || targetFrames < 3 || targetFrames > 8) throw new Error('INVALID_FRAME_TARGET');
  const first = Math.floor(targetFrames / 3);
  return Object.freeze({ FRONT: first, TURN: first, RETURN: targetFrames - 2 * first });
}

/** Derive a local monotonic deadline. Deduct the measured request RTT conservatively. */
export function deriveChallengeDeadline(expiresAt, serverTimestamp, receivedAtMs, challengeRttMs = 0) {
  if (![expiresAt, serverTimestamp, receivedAtMs, challengeRttMs].every(Number.isFinite) || challengeRttMs < 0) {
    throw new Error('INVALID_CHALLENGE_TIME');
  }
  return receivedAtMs + expiresAt - serverTimestamp - challengeRttMs;
}

/** Initialize a pure reducer. All later events supply the same monotonic clock. */
export function createCaptureState(config = CANDIDATE_CAPTURE_CONFIG) {
  return {
    status: 'IDLE', config, epoch: 0, nowMs: -Infinity, challenge: null, policy: null, quotas: null,
    username: undefined, stage: 'FRONT', stageSinceMs: null, progressAtMs: null, captureUntilMs: null,
    deadlineMs: null, frames: [], pending: null, lastObservation: null, lastKeptAtMs: null,
    faceLostSinceMs: null, lastTrackBox: null, stable: null, hint: 'IDLE', attention: null, submitted: false, result: null,
  };
}

const transition = (state, ...effects) => ({ state, effects });
const effect = (type, data) => ({ type, ...data });

function terminate(s, status, hint) {
  return transition({ ...s, status, hint, attention: null, epoch: s.epoch + 1, frames: [], pending: null,
    stable: null, lastObservation: null, faceLostSinceMs: null, lastTrackBox: null, result: null, challenge: null, username: undefined },
  effect('STOP_CAPTURE_RESOURCES'), effect('CLEAR_PREVIEW'), ...(s.submitted ? [effect('ABORT_SUBMISSION')] : []));
}

function resetGroup(s, now, hint, restartSource = false) {
  return transition({ ...s, status: 'WAIT_SINGLE', stage: 'FRONT', epoch: s.epoch + 1, frames: [], pending: null,
    stable: null, lastObservation: null, lastKeptAtMs: null, faceLostSinceMs: null, lastTrackBox: null, stageSinceMs: now,
    progressAtMs: now, attention: null, hint },
  effect('CLEAR_PREVIEW'), effect('RESET_SMOOTHER'), ...(restartSource ? [effect('START_CAPTURE_RESOURCES')] : []));
}

function startSubmission(s) {
  const payload = { epoch: s.epoch, purpose: s.challenge.purpose, challengeId: s.challenge.challengeId,
    policy: s.policy, frames: s.frames, username: s.username };
  return transition({ ...s, status: 'SUBMIT', submitted: true, frames: [], hint: 'SUBMIT' },
  effect('CLEAR_PREVIEW'), effect('SUBMIT', payload));
}

function begin(s, e, now) {
  if (LIVE.includes(s.status)) return transition(s);
  try {
    const c = e.challenge;
    if (!['ENROLL', 'UPDATE', 'LOGIN'].includes(c?.purpose) || !['TURN_LEFT', 'TURN_RIGHT'].includes(c?.action)
      || typeof c.challengeId !== 'string' || !c.challengeId.trim()
      || (c.purpose === 'LOGIN' && (typeof e.username !== 'string' || !e.username.trim()))) throw new Error();
    const policy = validateCapturePolicy(c.capturePolicy);
    const deadlineMs = deriveChallengeDeadline(c.expiresAt, e.serverTimestamp, now, e.challengeRttMs);
    const captureUntilMs = Math.min(now + s.config.captureBudgetMs, deadlineMs - s.config.submitReserveMs);
    const next = { ...createCaptureState(s.config), epoch: s.epoch, nowMs: now };
    if (captureUntilMs <= now) return terminate(next, 'TIMEOUT', 'CHALLENGE_EXPIRED');
    return transition({ ...next, status: 'LOAD_CAMERA', epoch: s.epoch + 1, stageSinceMs: now, progressAtMs: now,
      hint: 'LOAD_CAMERA', challenge: Object.freeze({ challengeId: c.challengeId, purpose: c.purpose, action: c.action, expiresAt: c.expiresAt }),
      username: c.purpose === 'LOGIN' ? e.username.trim() : undefined, policy, quotas: captureStageQuotas(policy.targetFrames), deadlineMs,
      captureUntilMs }, effect('START_CAPTURE_RESOURCES'));
  } catch {
    return terminate(s, 'ERROR', 'INVALID_CHALLENGE_OR_POLICY');
  }
}

function captureHint(stage, action) { return stage === 'FRONT' ? 'FACE_FORWARD' : stage === 'RETURN' ? 'RETURN_FORWARD' : action; }

function displayedStatus(stage, inBand) {
  return stage === 'FRONT' ? 'FRONT_STABLE' : stage === 'RETURN' ? 'RETURN_STABLE' : inBand ? 'TURN_HOLD' : 'TURN_GUIDE';
}

function qualityHint(q) {
  if (q?.tooClose) return 'TOO_CLOSE';
  if (q?.tooFar) return 'TOO_FAR';
  if (q?.outOfBounds) return 'OUT_OF_BOUNDS';
  if (q?.offCenter) return 'OFF_CENTER';
  return q?.code === 'LOW_LIGHT' || q?.code === 'TOO_BRIGHT' || q?.code === 'POOR_LIGHTING' || q?.code === 'BLURRY'
    ? q.code : 'LOW_QUALITY';
}

const finitePose = (p) => p && ['yaw', 'pitch', 'roll'].every((axis) => Number.isFinite(p[axis]));

function observe(s, o, now) {
  if (!o || o.epoch !== s.epoch || !Number.isSafeInteger(o.frameId) || o.frameId < 1
    || !Number.isFinite(o.mediaTimeMs) || !Number.isFinite(o.timestampMs) || o.timestampMs > now
    || !Number.isInteger(o.faceCount) || o.faceCount < 0) return transition(s);
  const c = s.config;
  const prior = s.lastObservation;
  if (prior && (o.frameId <= prior.frameId || o.mediaTimeMs <= prior.mediaTimeMs || o.timestampMs <= prior.timestampMs)) return transition(s);
  if ((prior && o.timestampMs - prior.timestampMs > c.resultGapMs) || now - o.timestampMs > c.resultGapMs) {
    return resetGroup(s, now, 'ANALYSIS_GAP');
  }
  if (o.faceCount > 1) return resetGroup(s, now, 'MULTIPLE_FACES');
  if (now - o.timestampMs > c.maxResultAgeMs) {
    return transition({ ...s, stable: null, pending: null }, effect('RESET_SMOOTHER', { preserveTrack: true }));
  }
  s = { ...s, lastObservation: { frameId: o.frameId, mediaTimeMs: o.mediaTimeMs, timestampMs: o.timestampMs } };
  if (o.faceCount === 0) {
    const faceLostSinceMs = s.faceLostSinceMs ?? now;
    if (now - faceLostSinceMs >= c.faceLostMs) return resetGroup(s, now, 'FACE_LOST');
    return transition({ ...s, faceLostSinceMs, stable: null, pending: null, hint: 'NO_FACE' });
  }
  if (s.faceLostSinceMs !== null && now - s.faceLostSinceMs >= c.faceLostMs) return resetGroup(s, now, 'FACE_LOST');
  s = { ...s, faceLostSinceMs: null };
  const stage = s.stage;
  const resetWindow = (hint) => transition({ ...s, status: displayedStatus(stage, false), stable: null, pending: null, hint });
  if (trackGeometryBroken(s.lastTrackBox, o.bbox, c)) return resetGroup(s, now, 'TRACK_BROKEN');
  if (o.quality?.ok !== true) return resetWindow(qualityHint(o.quality));
  const raw = o.rawPose;
  const smooth = o.smoothedPose;
  const direction = c.yawSignForTurnLeft * (s.challenge.action === 'TURN_LEFT' ? 1 : -1);
  if (!finitePose(raw) || !isValidTrackBox(o.bbox)) return resetWindow('LOW_QUALITY');
  const { x, y, width, height } = o.bbox;
  s = { ...s, lastTrackBox: { x, y, width, height } };
  if (stage === 'TURN' && direction * raw.yaw <= -c.reverseYawLimit) {
    return resetGroup(s, now, s.challenge.action === 'TURN_LEFT' ? 'WRONG_LEFT' : 'WRONG_RIGHT');
  }
  const rollLimit = stage === 'TURN' ? c.maxRoll : c.frontMaxRoll ?? c.maxRoll;
  const inside = (p) => {
    if (!finitePose(p) || Math.abs(p.pitch) > c.maxPitch || Math.abs(p.roll) > rollLimit) return false;
    if (stage !== 'TURN') return Math.abs(p.yaw) <= (s.stable ? c.frontYawExit : c.frontYawEnter);
    const angle = direction * p.yaw;
    return angle >= (s.stable ? c.turnYawExitMin : c.turnYawEnterMin)
      && angle <= (s.stable ? c.turnYawExitMax : c.turnYawEnterMax);
  };
  if (stage === 'TURN' && direction * raw.yaw > (s.stable ? c.turnYawExitMax : c.turnYawEnterMax)) return resetWindow('TURN_TOO_FAR');
  if (!inside(raw) || !inside(smooth)) return resetWindow(captureHint(stage, s.challenge.action));

  const stable = { sinceMs: s.stable?.sinceMs ?? o.timestampMs, count: (s.stable?.count ?? 0) + 1 };
  const next = { ...s, status: displayedStatus(stage, true), stable, hint: 'HOLD' };
  if (s.pending || stable.count < c.stableFrames || o.timestampMs - stable.sinceMs < c.stableWindowMs
    || (s.lastKeptAtMs !== null && o.timestampMs - s.lastKeptAtMs < s.policy.captureIntervalMs)) return transition(next);
  const pending = { frameId: o.frameId, epoch: o.epoch, stage, timestampMs: o.timestampMs };
  return transition({ ...next, pending }, effect('CAPTURE_FRAME', pending));
}

function finishEncoding(s, e) {
  const p = s.pending;
  if (!p || p.frameId !== e.frameId || p.epoch !== e.epoch || p.stage !== s.stage
    || (e.stage !== undefined && p.stage !== e.stage)) return transition(s);
  if (s.nowMs - p.timestampMs > s.config.resultGapMs) return resetGroup(s, s.nowMs, 'ANALYSIS_GAP');
  const keepWaiting = () => transition({ ...s, pending: null, stable: null, hint: 'ENCODE_RETRY' });
  if (e.type === 'FRAME_ENCODE_FAILED' || s.frames.filter((f) => f.stage === p.stage).length >= s.quotas[p.stage]
    || (s.lastKeptAtMs !== null && p.timestampMs - s.lastKeptAtMs < s.policy.captureIntervalMs)) return keepWaiting();
  const frames = [...s.frames, { ...p, blob: e.blob }];
  try {
    validateJpegBudget(frames, s.policy, { challengeId: s.challenge.challengeId, username: s.username });
  } catch {
    return keepWaiting();
  }
  const updated = { ...s, frames, pending: null, lastKeptAtMs: p.timestampMs, progressAtMs: s.nowMs, attention: null };
  if (frames.length === s.policy.targetFrames) {
    const ready = { ...updated, status: 'READY', hint: 'READY', stable: null, lastObservation: null, lastTrackBox: null };
    return transition(ready, effect('STOP_CAPTURE_RESOURCES'), effect('ADVANCE_READY', { epoch: s.epoch }));
  }
  if (frames.filter((f) => f.stage === p.stage).length === s.quotas[p.stage]) {
    const stage = STAGES[STAGES.indexOf(p.stage) + 1];
    return transition({ ...updated, status: displayedStatus(stage, false), stage, stable: null, stageSinceMs: s.nowMs,
      hint: captureHint(stage, s.challenge.action) }, effect('RESET_SMOOTHER', { preserveTrack: true }));
  }
  return transition(updated);
}

/** Pure transition. Effects are data, with frame identity/epoch checked before committing side effects.
 * @param {ReturnType<typeof createCaptureState>} state
 * @param {{type:string,nowMs:number,[key:string]:any}} event @returns {CaptureTransition}
 */
export function reduceCapture(state, event) {
  const now = event.nowMs;
  if (!Number.isFinite(now) || now < state.nowMs || (event.epoch !== undefined && event.epoch !== state.epoch)) return transition(state);
  const s = { ...state, nowMs: now };
  if (event.type === 'START') return begin(s, event, now);
  if (!LIVE.includes(s.status)) return transition(s);
  if (event.type === 'CANCEL' || event.type === 'USE_PASSWORD') return terminate(s, 'CANCELLED', event.type);
  if (event.type === 'DISCONTINUITY' && ['PAGE_HIDDEN', 'STREAM_ENDED', 'STREAM_INTERRUPTED'].includes(event.reason)) {
    return terminate(s, 'CANCELLED', event.reason);
  }
  const until = s.status === 'SUBMIT' ? s.deadlineMs : ['READY', 'CONFIRM'].includes(s.status)
    ? s.deadlineMs - s.config.submitReserveMs : s.captureUntilMs;
  if (now >= until) return terminate(s, 'TIMEOUT', 'CHALLENGE_OR_CAPTURE_BUDGET');
  if (event.type === 'RESOURCE_ERROR' && (s.status === 'LOAD_CAMERA' || ACTIVE.includes(s.status))) {
    return terminate(s, 'ERROR', ['CAMERA_PERMISSION_DENIED', 'MODEL_UNAVAILABLE'].includes(event.reason) ? event.reason : 'CAPTURE_UNAVAILABLE');
  }
  if (s.status === 'LOAD_CAMERA' && event.type === 'SOURCE_READY' && event.epoch === s.epoch) {
    return transition({ ...s, status: 'WAIT_SINGLE', hint: 'FACE_FORWARD' });
  }
  if (ACTIVE.includes(s.status)) {
    if (event.type === 'DISCONTINUITY') {
      return resetGroup(s, now, 'SOURCE_CHANGED');
    }
    if (event.type === 'OBSERVATION') return observe(s, event.observation, now);
    if (event.type === 'FRAME_ENCODED' || event.type === 'FRAME_ENCODE_FAILED') return finishEncoding(s, event);
    if (event.type === 'TICK') {
      if (s.faceLostSinceMs !== null && now - s.faceLostSinceMs >= s.config.faceLostMs) return resetGroup(s, now, 'FACE_LOST');
      if (s.lastObservation && now - s.lastObservation.timestampMs > s.config.resultGapMs) return resetGroup(s, now, 'ANALYSIS_GAP');
      return transition({ ...s, attention: now - s.stageSinceMs >= s.config.stageSoftLimitMs ? 'STAGE_SOFT_LIMIT'
        : now - s.progressAtMs >= s.config.noProgressMs ? 'NO_PROGRESS' : null });
    }
  }
  if (s.status === 'READY' && event.type === 'ADVANCE_READY' && event.epoch === s.epoch) {
    if (s.challenge.purpose === 'LOGIN') return startSubmission(s);
    return transition({ ...s, status: 'CONFIRM', hint: 'CONFIRM' }, effect('SHOW_PREVIEW', { blob: s.frames[0].blob }));
  }
  if (s.status === 'CONFIRM' && event.type === 'RECAPTURE') {
    return resetGroup({ ...s, captureUntilMs: Math.min(now + s.config.captureBudgetMs, s.deadlineMs - s.config.submitReserveMs) }, now, 'FACE_FORWARD', true);
  }
  if (s.status === 'CONFIRM' && event.type === 'CONFIRM_SUBMIT' && !s.submitted) return startSubmission(s);
  if (s.status === 'SUBMIT' && event.type === 'SUBMIT_RESULT' && event.epoch === s.epoch) {
    return transition({ ...s, status: 'RESULT', hint: 'RESULT', result: event.result, challenge: null, username: undefined });
  }
  return transition(s);
}
