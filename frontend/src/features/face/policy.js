import { validateCapturePolicy, captureStageQuotas, deriveChallengeDeadline, CANDIDATE_CAPTURE_CONFIG } from '../../modules/face-capture/index.js'
export const GUIDE_CONFIG = CANDIDATE_CAPTURE_CONFIG
export function validateChallenge(challenge, purpose) {
  if (!challenge || challenge.purpose !== purpose || !['TURN_LEFT', 'TURN_RIGHT'].includes(challenge.action) || !challenge.challengeId) throw new Error('INVALID_CHALLENGE_RESPONSE')
  const policy = validateCapturePolicy(challenge.capturePolicy)
  const quotas = captureStageQuotas(policy.targetFrames)
  return { ...policy, phases: [quotas.FRONT, quotas.TURN, quotas.RETURN] }
}
export function challengeDeadline(challenge) {
  const clock = challenge.__faceClock
  if (!clock) throw new Error('INVALID_CHALLENGE_RESPONSE')
  return deriveChallengeDeadline(challenge.expiresAt, clock.serverNow, clock.receivedAt, clock.rtt)
}
