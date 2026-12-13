// CANDIDATE / UNCALIBRATED (PENDING D.4). Guidance only, never server policy.
export const GUIDE_CONFIG_VERSION = 'p2-d4-guide-candidate-v1';

export const CANDIDATE_CAPTURE_CONFIG = Object.freeze({
  analysisHz: 10,
  emaAlpha: 0.35,
  yawSignForTurnLeft: 1,
  frontYawEnter: 10,
  frontYawExit: 15,
  turnYawEnterMin: 18,
  turnYawExitMin: 13,
  turnYawEnterMax: 42,
  turnYawExitMax: 49,
  reverseYawLimit: 16,
  maxPitch: 24,
  maxRoll: 20,
  quality: Object.freeze({
    minFaceWidthRatio: 0.14,
    maxFaceWidthRatio: 0.56,
    edgeMarginRatio: 0.06,
    maxCenterOffsetRatio: 0.18,
    minBrightness: 35,
    maxBrightness: 220,
    minBlurVar: 30,
  }),
  stableFrames: 3,
  stableWindowMs: 250,
  resultGapMs: 330,
  maxResultAgeMs: 250,
  faceLostMs: 850,
  maxTrackCenterShiftRatio: 0.45,
  maxTrackScaleRatio: 1.50,
  noProgressMs: 8_000,
  stageSoftLimitMs: 18_000,
  captureBudgetMs: 40_000,
  submitReserveMs: 7_000,
});

// Vue-only margins; keep the versioned D4 diagnostic baseline reproducible.
// Matrix angles and sampled crop statistics are not server yaw ratios or scores.
export const SESSION_CAPTURE_CONFIG = Object.freeze({
  ...CANDIDATE_CAPTURE_CONFIG,
  frontMaxRoll: 14,
  turnYawExitMin: 16,
  quality: Object.freeze({ ...CANDIDATE_CAPTURE_CONFIG.quality, minBrightness: 48, maxBrightness: 205 }),
});
