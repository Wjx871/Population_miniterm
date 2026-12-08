/**
 * Shared allowlist-only statistics and sanitized export helpers for the
 * P2-D.4 Face Auth Development Test Console (browser + Node.js ESM).
 */

export const GATE_KEYS = Object.freeze([
  'quality',
  'directionAndAction',
  'continuity',
  'passivePad',
  'alignmentAndEmbedding',
]);

export const OVERALL_RESULTS = Object.freeze([
  'PASS',
  'REJECT',
  'ABORTED',
  'INTERRUPTED',
  'UNKNOWN_RESULT',
]);

export const ACTIONS = Object.freeze(['TURN_LEFT', 'TURN_RIGHT']);

export const CONSOLE_MODULES = Object.freeze({
  POSE_CAPTURE: 'A_POSE_CAPTURE',
  LIVENESS: 'B_LIVENESS',
  ENROLL_VERIFY: 'C_ENROLL_VERIFY',
  FULL_AUTH_FLOW: 'D_FULL_AUTH_FLOW',
});

export const RUN_MODES = Object.freeze({
  PREREGISTERED: 'PREREGISTERED',
  EXPLORATORY: 'EXPLORATORY',
});

export const ALLOWED_ERROR_CODES = new Set([
  'INVALID_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'NO_FACE',
  'MULTI_FACE',
  'LOW_QUALITY',
  'LIVENESS_FAILED',
  'SERVICE_NOT_READY',
  'VERSION_MISMATCH',
  'INTERNAL_ERROR',
  'D4_DIAGNOSTIC_UNAVAILABLE',
]);

export const GATE_STATUSES = new Set(['PASS', 'FAIL', 'NOT_RUN']);

const STOP_REASON_ALLOWLIST = new Set([
  'OPERATOR_DIRECTION_MISMATCH',
  'OPERATOR_STOPPED',
  'OPERATOR_CLOSED_SESSION',
  'CLIENT_AUTO_DIRECTION_CONTRADICTION',
  'CLIENT_GATE_FAILED',
  'CLIENT_REVIEW_FAILED',
  'CLIENT_TIMEOUT',
  'CLIENT_INTERRUPTED',
  'BRIDGE_INTERRUPTED',
  'UPSTREAM_UNREACHABLE',
  'UPSTREAM_PROTOCOL_ERROR',
  'BYSTANDER_OR_UNAUTHORIZED_SUBJECT',
  'SECURITY_BOUNDARY_VIOLATION',
  'ASSET_INTEGRITY_MISMATCH',
  'EVIDENCE_WRITE_FAILED',
  'SESSION_EXPIRED',
  'GATE_FAILED',
  'SAME_FRAME_DISAGREEMENT',
  'COMPLETED',
]);

const STOP_SOURCE_ALLOWLIST = new Set(['OPERATOR', 'CLIENT_AUTOMATIC', 'BRIDGE', 'UPSTREAM', 'SECURITY']);
const STOP_PHASE_ALLOWLIST = new Set([
  'IDLE', 'STARTING', 'CAPTURE', 'FRONT', 'TURN', 'RETURN', 'REVIEWING', 'CONFIRM', 'SUBMIT', 'SESSION',
]);
const OUTCOME_ALLOWLIST = new Set([
  'PASS', 'GATE_FAILED', 'SAME_FRAME_DISAGREEMENT', 'ABORTED', 'INTERRUPTED',
  'UNKNOWN_RESULT', 'UPSTREAM_UNAVAILABLE', 'PROTOCOL_ERROR',
]);
const MODULE_ALLOWLIST = new Set(Object.values(CONSOLE_MODULES));

const safeInt = (v, max = 600_000) => (
  Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null
);
const safeCount = (v) => (Number.isInteger(v) && v >= 0 && v <= 6 ? v : null);
const safeBool = (v) => (typeof v === 'boolean' ? v : null);
const safeUuid = (v) => (
  typeof v === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(v) ? v : null
);
const safeIso = (v) => (
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(v) ? v : null
);

function projectComparisonAxis(axis) {
  const match = safeCount(axis?.match) ?? 0;
  const mismatch = safeCount(axis?.mismatch) ?? 0;
  const notCompared = safeCount(axis?.notCompared) ?? Math.max(0, 6 - match - mismatch);
  return { match, mismatch, notCompared };
}

/**
 * Re-project any trial summary onto a strict field allowlist so exports and
 * history payloads can never leak raw images, embeddings, poses, or tokens.
 * @param {Record<string, unknown>} item
 */
export function projectSanitizedTrial(item) {
  const gates = Object.fromEntries(GATE_KEYS.map((key) => {
    const status = item?.gates?.[key];
    return [key, GATE_STATUSES.has(status) ? status : 'NOT_RUN'];
  }));
  const overallResult = OVERALL_RESULTS.includes(item?.overallResult) ? item.overallResult : 'UNKNOWN_RESULT';
  return {
    trialId: safeUuid(item?.trialId),
    number: Number.isInteger(item?.number) && item.number >= 1 ? item.number : null,
    timeUtc: safeIso(item?.timeUtc),
    module: MODULE_ALLOWLIST.has(item?.module) ? item.module : CONSOLE_MODULES.POSE_CAPTURE,
    physicalAction: ACTIONS.includes(item?.physicalAction) ? item.physicalAction : null,
    submitted: item?.submitted === true,
    overallResult,
    outcome: OUTCOME_ALLOWLIST.has(item?.outcome) ? item.outcome : overallResult,
    httpStatus: Number.isInteger(item?.httpStatus) && item.httpStatus >= 100 && item.httpStatus <= 599
      ? item.httpStatus : null,
    publicErrorCode: ALLOWED_ERROR_CODES.has(item?.publicErrorCode) ? item.publicErrorCode : null,
    captureDurationMs: safeInt(item?.captureDurationMs),
    reviewDurationMs: safeInt(item?.reviewDurationMs),
    transportDurationMs: safeInt(item?.transportDurationMs),
    serverInferenceDurationMs: null,
    frameCount: safeCount(item?.frameCount),
    validFrameCount: safeCount(item?.validFrameCount),
    gates,
    reverseTurnDetected: safeBool(item?.reverseTurnDetected),
    actionTripletPassed: safeBool(item?.actionTripletPassed),
    geometryContinuityPassed: safeBool(item?.geometryContinuityPassed),
    featureContinuityPassed: safeBool(item?.featureContinuityPassed),
    passiveEvaluatedCount: safeCount(item?.passiveEvaluatedCount),
    passivePassedCount: safeCount(item?.passivePassedCount),
    featureNormValidated: safeBool(item?.featureNormValidated),
    comparison: {
      faceCount: projectComparisonAxis(item?.comparison?.faceCount),
      stageClass: projectComparisonAxis(item?.comparison?.stageClass),
      directionSign: projectComparisonAxis(item?.comparison?.directionSign),
    },
    stopReason: STOP_REASON_ALLOWLIST.has(item?.stopReason) ? item.stopReason : null,
    stopSource: STOP_SOURCE_ALLOWLIST.has(item?.stopSource) ? item.stopSource : null,
    stopPhase: STOP_PHASE_ALLOWLIST.has(item?.stopPhase) ? item.stopPhase : null,
  };
}

function summarizeBucket(rows) {
  let submitted = 0;
  let pass = 0;
  let reject = 0;
  let gateFailed = 0;
  let sameFrameDisagreement = 0;
  let aborted = 0;
  let interrupted = 0;
  let unknownResult = 0;
  let upstreamUnavailable = 0;
  let protocolError = 0;
  const durations = [];
  for (const row of rows) {
    if (row.submitted) submitted++;
    if (row.overallResult === 'PASS') pass++;
    else if (row.overallResult === 'REJECT') {
      reject++;
      if (row.outcome === 'SAME_FRAME_DISAGREEMENT') sameFrameDisagreement++;
      else gateFailed++;
    } else if (row.overallResult === 'ABORTED') aborted++;
    else if (row.overallResult === 'INTERRUPTED') interrupted++;
    else {
      unknownResult++;
      if (row.outcome === 'PROTOCOL_ERROR') protocolError++;
      else if (row.outcome === 'UPSTREAM_UNAVAILABLE') upstreamUnavailable++;
    }
    if (Number.isFinite(row.transportDurationMs) && row.transportDurationMs >= 0) {
      durations.push(row.transportDurationMs);
    }
  }
  const total = rows.length;
  const decided = pass + reject;
  const unconfirmed = interrupted + unknownResult;
  durations.sort((a, b) => a - b);
  const avgTransportDurationMs = durations.length
    ? Math.round(durations.reduce((acc, n) => acc + n, 0) / durations.length)
    : null;
  const medianTransportDurationMs = durations.length
    ? (durations.length % 2 === 1
      ? durations[(durations.length - 1) / 2]
      : Math.round((durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2))
    : null;
  return {
    totalTrials: total,
    submittedTrials: submitted,
    decidedTrials: decided,
    passCount: pass,
    rejectCount: reject,
    gateFailedCount: gateFailed,
    sameFrameDisagreementCount: sameFrameDisagreement,
    abortedCount: aborted,
    interruptedCount: interrupted,
    unknownResultCount: unknownResult,
    upstreamUnavailableCount: upstreamUnavailable,
    protocolErrorCount: protocolError,
    unconfirmedCount: unconfirmed,
    decidedPassRate: decided > 0 ? Number((pass / decided).toFixed(4)) : null,
    decidedPassDenominator: decided,
    overallSuccessRatio: total > 0 ? Number((pass / total).toFixed(4)) : null,
    overallSuccessDenominator: total,
    avgTransportDurationMs,
    medianTransportDurationMs,
    durationSampleCount: durations.length,
  };
}

/**
 * Compute explicit-denominator summary statistics without ever dropping failed,
 * aborted, or unconfirmed trials.
 * @param {Array<Record<string, unknown>>} trials
 */
export function computeWorkbenchStats(trials) {
  const safeTrials = Array.isArray(trials) ? trials.map(projectSanitizedTrial) : [];
  const overall = summarizeBucket(safeTrials);
  const byAction = Object.fromEntries(ACTIONS.map((action) => [
    action,
    summarizeBucket(safeTrials.filter((row) => row.physicalAction === action)),
  ]));
  return {
    ...overall,
    byAction,
    disclaimer: '开发调试统计仅供工程排障，不代表模型真实准确率、FAR、FRR 或正式独立评测指标。',
  };
}

function projectSessionMeta(meta) {
  const safeVersion = (v) => (
    typeof v === 'string' && /^[a-z0-9._/-]{1,64}$/iu.test(v) ? v : null
  );
  return {
    schemaVersion: safeVersion(meta?.schemaVersion),
    spec: safeVersion(meta?.spec),
    mode: Object.values(RUN_MODES).includes(meta?.mode) ? meta.mode : null,
    module: MODULE_ALLOWLIST.has(meta?.module) ? meta.module : CONSOLE_MODULES.POSE_CAPTURE,
    sessionId: safeUuid(meta?.sessionId),
    openedAtUtc: safeIso(meta?.openedAtUtc),
    inputSource: ['CAMERA', 'SYNTHETIC'].includes(meta?.inputSource) ? meta.inputSource : null,
    mediaPipeVersion: safeVersion(meta?.mediaPipeVersion),
    faceLandmarker: safeVersion(meta?.faceLandmarker),
    guideConfigVersion: safeVersion(meta?.guideConfigVersion),
    modelBundleVersion: safeVersion(meta?.modelBundleVersion),
    policyVersion: safeVersion(meta?.policyVersion),
    preprocessVersion: safeVersion(meta?.preprocessVersion),
    previewMirrored: false,
    payloadMirrored: false,
    clientYawConvention: 'IMAGE_RIGHT_POSITIVE',
    countsTowardFormalCp: false,
  };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Build allowlist-projected JSON or CSV export text for the current session.
 * @param {Record<string, unknown>} sessionMeta
 * @param {Array<Record<string, unknown>>} trials
 * @param {'json'|'csv'} format
 */
export function formatSanitizedExport(sessionMeta, trials, format) {
  const safeMeta = projectSessionMeta(sessionMeta);
  const safeTrials = Array.isArray(trials) ? trials.map(projectSanitizedTrial) : [];
  const stats = computeWorkbenchStats(safeTrials);
  if (format === 'json') {
    return JSON.stringify({
      exportedAtUtc: new Date().toISOString(),
      session: safeMeta,
      stats,
      trials: safeTrials,
    }, null, 2);
  }
  if (format === 'csv') {
    const header = [
      'number', 'trialId', 'timeUtc', 'mode', 'module', 'physicalAction', 'submitted',
      'overallResult', 'outcome', 'httpStatus', 'publicErrorCode', 'stopSource', 'stopReason', 'stopPhase',
      'frameCount', 'validFrameCount',
      'captureDurationMs', 'reviewDurationMs', 'transportDurationMs',
      'gate_quality', 'gate_directionAndAction', 'gate_continuity', 'gate_passivePad', 'gate_alignmentAndEmbedding',
      'sameFrame_faceCount_match', 'sameFrame_stageClass_match', 'sameFrame_directionSign_match',
    ];
    const lines = [header.join(',')];
    for (const row of safeTrials) {
      lines.push([
        row.number, row.trialId, row.timeUtc, safeMeta.mode, row.module, row.physicalAction, row.submitted,
        row.overallResult, row.outcome, row.httpStatus, row.publicErrorCode,
        row.stopSource, row.stopReason, row.stopPhase,
        row.frameCount, row.validFrameCount,
        row.captureDurationMs, row.reviewDurationMs, row.transportDurationMs,
        row.gates.quality, row.gates.directionAndAction, row.gates.continuity,
        row.gates.passivePad, row.gates.alignmentAndEmbedding,
        row.comparison.faceCount.match, row.comparison.stageClass.match, row.comparison.directionSign.match,
      ].map(csvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
  throw new Error('INVALID_EXPORT_FORMAT');
}
