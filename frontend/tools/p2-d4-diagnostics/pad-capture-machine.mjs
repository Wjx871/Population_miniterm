/** Diagnostic-only B2 adapter. Browser and unit tests supply the same capture core. */

/** @typedef {typeof import('../../src/modules/face-capture/index.js')} CaptureCore */
/** @typedef {Parameters<CaptureCore['reduceCapture']>[0]} CaptureState */
/** @typedef {Parameters<CaptureCore['reduceCapture']>[1]} CaptureEvent */

const LIVE = ['LOAD_CAMERA', 'WAIT_SINGLE', 'FRONT_STABLE', 'TURN_GUIDE', 'TURN_HOLD', 'RETURN_STABLE', 'READY', 'CONFIRM', 'SUBMIT'];
const QUOTAS = Object.freeze({ FRONT: 3, TURN: 0, RETURN: 0 });

/**
 * Initialize a FRONT-only sequence without introducing a synthetic turn challenge.
 * The shared reducer handles subsequent observations, epochs, quality, geometry,
 * JPEG retention, timeouts, source release, confirmation, and clearing.
 * @param {Pick<CaptureCore, 'createCaptureState'|'reduceCapture'|'validateCapturePolicy'|'deriveChallengeDeadline'>} core
 */
export function createPadCaptureReducer({ createCaptureState, reduceCapture, validateCapturePolicy, deriveChallengeDeadline }) {
  return (/** @type {CaptureState} */ state, /** @type {CaptureEvent} */ event) => {
    if (event.type !== 'START') return reduceCapture(state, event);
    const nowMs = event.nowMs;
    if (!Number.isFinite(nowMs) || nowMs < state.nowMs || (event.epoch !== undefined && event.epoch !== state.epoch)
      || LIVE.includes(state.status)) return { state, effects: [] };

    try {
      const challenge = event.challenge;
      if (challenge?.action !== 'NONE' || challenge.purpose !== 'ENROLL' || typeof challenge.challengeId !== 'string'
        || !challenge.challengeId.trim()) throw new Error('INVALID_PAD_CHALLENGE');
      const policy = validateCapturePolicy(challenge.capturePolicy);
      if (policy.targetFrames !== QUOTAS.FRONT || policy.captureIntervalMs !== 500) {
        throw new Error('INVALID_PAD_CAPTURE_POLICY');
      }
      const deadlineMs = deriveChallengeDeadline(challenge.expiresAt, event.serverTimestamp, nowMs, event.challengeRttMs);
      const captureUntilMs = Math.min(nowMs + state.config.captureBudgetMs, deadlineMs - state.config.submitReserveMs);
      const next = {
        ...createCaptureState(state.config), epoch: state.epoch + 1, nowMs, policy, quotas: QUOTAS,
        stageSinceMs: nowMs, progressAtMs: nowMs, deadlineMs, captureUntilMs,
      };
      if (captureUntilMs <= nowMs) {
        return { state: { ...next, status: 'TIMEOUT', hint: 'CHALLENGE_EXPIRED' }, effects: [] };
      }
      return {
        state: {
          ...next, status: 'LOAD_CAMERA', hint: 'LOAD_CAMERA',
          challenge: Object.freeze({
            challengeId: challenge.challengeId, purpose: 'ENROLL', action: 'NONE', expiresAt: challenge.expiresAt,
          }),
        },
        effects: [{ type: 'START_CAPTURE_RESOURCES' }],
      };
    } catch {
      // Use the shared invalid-start transition to clear any stale capture data.
      return reduceCapture(state, { ...event, challenge: null });
    }
  };
}
