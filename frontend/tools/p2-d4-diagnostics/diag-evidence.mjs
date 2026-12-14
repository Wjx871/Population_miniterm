import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { GUIDE_CONFIG_VERSION } from '../../src/modules/face-capture/candidate-config.js';
import {
  ACTIONS,
  ALLOWED_ERROR_CODES,
  CONSOLE_MODULES,
  DIAGNOSTIC_RULE_STRICT,
  DIAGNOSTIC_RULE_VERSIONS,
  FAILURE_CATEGORIES,
  GATE_KEYS,
  COMPARED_OUTCOMES,
  IDENTITY_OUTCOMES,
  IDENTITY_TEST_TYPES,
  RESULT_SCOPE_BY_TEST_TYPE,
  RUN_MODES,
  SAMPLE_CATEGORIES,
  TEST_TYPES,
  computeWorkbenchStats,
  expectedFramesForTestType,
  formatSanitizedExport,
  projectPassivePadDetail,
  projectSanitizedTrial,
  opaqueTemplateId,
  sampleModeForCategory,
  summarizePoseDiagnostic,
  usesPoseDiagnostics,
  validLivenessVersions,
} from './diag-stats.mjs';

export { ACTIONS, CONSOLE_MODULES, RUN_MODES };

export const CALIBRATION_SPEC = 'p2-d4-unmirrored-two-trials-v3-capture-lock';
export const EXPLORATORY_SPEC = 'p2-d4-unmirrored-exploratory-workbench-v1';
export const EVIDENCE_SCHEMA_VERSION = 'p2-d4-workbench-evidence-v1';

const STOP_SOURCES = new Map([
  ['OPERATOR_DIRECTION_MISMATCH', 'OPERATOR'],
  ['OPERATOR_STOPPED', 'OPERATOR'],
  ['OPERATOR_CLOSED_SESSION', 'OPERATOR'],
  ['CLIENT_AUTO_DIRECTION_CONTRADICTION', 'CLIENT_AUTOMATIC'],
  ['CLIENT_GATE_FAILED', 'CLIENT_AUTOMATIC'],
  ['CLIENT_REVIEW_FAILED', 'CLIENT_AUTOMATIC'],
  ['CLIENT_TIMEOUT', 'CLIENT_AUTOMATIC'],
  ['CLIENT_INTERRUPTED', 'CLIENT_AUTOMATIC'],
  ['BRIDGE_INTERRUPTED', 'BRIDGE'],
  ['BRIDGE_SHUTDOWN', 'BRIDGE'],
  ['UPSTREAM_UNREACHABLE', 'UPSTREAM'],
  ['UPSTREAM_PROTOCOL_ERROR', 'UPSTREAM'],
  ['BYSTANDER_OR_UNAUTHORIZED_SUBJECT', 'SECURITY'],
  ['SECURITY_BOUNDARY_VIOLATION', 'SECURITY'],
  ['ASSET_INTEGRITY_MISMATCH', 'SECURITY'],
  ['EVIDENCE_WRITE_FAILED', 'SECURITY'],
  ['SESSION_EXPIRED', 'BRIDGE'],
]);

const PREREGISTERED_STOP_REASONS = new Set([
  'OPERATOR_DIRECTION_MISMATCH',
  'OPERATOR_STOPPED',
  'CLIENT_AUTO_DIRECTION_CONTRADICTION',
  'CLIENT_GATE_FAILED',
  'CLIENT_INTERRUPTED',
  'BRIDGE_INTERRUPTED',
]);

export const SECURITY_LOCK_REASONS = new Set([
  'BYSTANDER_OR_UNAUTHORIZED_SUBJECT',
  'SECURITY_BOUNDARY_VIOLATION',
  'ASSET_INTEGRITY_MISMATCH',
  'EVIDENCE_WRITE_FAILED',
]);

const STOP_PHASES = new Set([
  'IDLE', 'STARTING', 'CAPTURE', 'FRONT', 'TURN', 'RETURN', 'REVIEWING', 'CONFIRM', 'SUBMIT', 'SESSION',
]);
const PREREGISTERED_STOP_PHASES = new Set([
  'IDLE', 'STARTING', 'CAPTURE', 'FRONT', 'TURN', 'RETURN', 'CONFIRM', 'SUBMIT',
]);

const bool = (v) => (typeof v === 'boolean' ? v : null);
const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 6 ? v : null);
const safeDuration = (v) => (Number.isFinite(v) && v >= 0 && v <= 600_000 ? Math.round(v) : null);
const date = () => new Date().toISOString();
const sessionError = (code) => Object.assign(new Error(code), { code });

export function normalizeRunMode(value) {
  if (value === undefined || value === null || value === '') return RUN_MODES.PREREGISTERED;
  if (typeof value !== 'string') throw sessionError('D4_INVALID_OPTIONS');
  const upper = value.trim().toUpperCase();
  if (upper === RUN_MODES.PREREGISTERED || upper === RUN_MODES.EXPLORATORY) return upper;
  throw sessionError('D4_INVALID_OPTIONS');
}

function emptyGates() {
  return Object.fromEntries(GATE_KEYS.map((k) => [k, 'NOT_RUN']));
}

function emptyComparison(expectedFrames = 6) {
  return {
    faceCount: { match: 0, mismatch: 0, notCompared: expectedFrames },
    stageClass: { match: 0, mismatch: 0, notCompared: expectedFrames },
    directionSign: { match: 0, mismatch: 0, notCompared: expectedFrames },
  };
}

/** Project tainted data onto a small allowlist. Never persist a response, frame row or unknown string. */
export function summarizeCalibrationTrial(action, number, httpStatus, receipt, durationMs) {
  const stat = (key) => {
    const rows = receipt?.sameFrameComparison?.frames;
    const out = { match: 0, mismatch: 0, notCompared: 6 };
    if (!Array.isArray(rows) || rows.length !== 6 || rows.some((r, index) => r?.frameIndex !== index)) return out;
    for (const row of rows) {
      if (row[key] === true) { out.match++; out.notCompared--; }
      if (row[key] === false) { out.mismatch++; out.notCompared--; }
    }
    return out;
  };
  const comparison = {
    faceCount: stat('faceCountMatches'),
    stageClass: stat('stageClassMatches'),
    directionSign: stat('directionSignMatches'),
  };
  const statuses = Object.fromEntries(GATE_KEYS.map((k) => {
    const value = receipt?.gates?.[k]?.status;
    return [k, ['PASS', 'FAIL', 'NOT_RUN'].includes(value) ? value : 'NOT_RUN'];
  }));
  const gatePass = httpStatus === 200 && receipt?.overallStatus === 'PASS'
    && Object.values(statuses).every((s) => s === 'PASS');
  const frameCount = count(receipt?.gates?.quality?.totalFrameCount);
  const outcome = !gatePass ? 'GATE_FAILED'
    : frameCount !== 6 || Object.values(comparison).some((s) => s.match !== 6) ? 'SAME_FRAME_DISAGREEMENT' : 'PASS';
  return {
    kind: 'TRIAL', timeUtc: date(), number, physicalAction: action,
    httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
    publicErrorCode: ALLOWED_ERROR_CODES.has(receipt?.publicErrorCode) ? receipt.publicErrorCode : null,
    transportDurationMs: Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : null,
    frameCount, validFrameCount: count(receipt?.gates?.quality?.validFrameCount), gates: statuses,
    reverseTurnDetected: bool(receipt?.gates?.directionAndAction?.reverseTurnDetected),
    actionTripletPassed: bool(receipt?.gates?.directionAndAction?.actionTripletPassed),
    geometryContinuityPassed: bool(receipt?.gates?.continuity?.geometryContinuityPassed),
    featureContinuityPassed: bool(receipt?.gates?.continuity?.embeddingContinuityPassed),
    passiveEvaluatedCount: count(receipt?.gates?.passivePad?.evaluatedCount),
    passivePassedCount: count(receipt?.gates?.passivePad?.passedCount),
    featureNormValidated: bool(receipt?.gates?.alignmentAndEmbedding?.unitNormValid),
    comparison, outcome,
  };
}

const UPSTREAM_FAULT_ERROR_CODES = new Set([
  'SERVICE_NOT_READY',
  'INTERNAL_ERROR',
  'D4_DIAGNOSTIC_UNAVAILABLE',
]);

const PROTOCOL_ERROR_CODES = new Set([
  'INVALID_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'VERSION_MISMATCH',
]);

function legacyFailureCategory(receipt, publicCode) {
  if (['MULTI_FACE', 'NO_FACE', 'LOW_QUALITY', 'INTERNAL_ERROR'].includes(publicCode)) return publicCode;
  const gates = receipt?.gates;
  if (gates?.directionAndAction?.status === 'FAIL') {
    return gates.directionAndAction.reverseTurnDetected === true ? 'REVERSE_TURN' : 'ACTION_NOT_COMPLETED';
  }
  if (gates?.continuity?.status === 'FAIL') {
    if (gates.continuity.geometryContinuityPassed === false) return 'GEOMETRY_CONTINUITY_FAILED';
    if (gates.continuity.embeddingContinuityPassed === false) return 'IDENTITY_CONTINUITY_FAILED';
  }
  if (gates?.passivePad?.status === 'FAIL') return 'PASSIVE_PAD_FAILED';
  if (gates?.alignmentAndEmbedding?.status === 'FAIL') return 'EMBEDDING_INVALID';
  return 'NONE';
}

function livenessGatesPass(receipt, testType, httpStatus) {
  const inapplicable = testType === 'B2_PASSIVE_PAD_ONLY' ? ['directionAndAction', 'continuity', 'alignmentAndEmbedding']
    : testType === 'B3_ACTIVE_CONTINUITY' ? ['passivePad', 'alignmentAndEmbedding'] : [];
  return httpStatus === 200 && receipt?.overallStatus === 'PASS'
    && GATE_KEYS.every((key) => inapplicable.includes(key)
      ? receipt.gates?.[key]?.status === 'NOT_RUN' && receipt.gates[key].notApplicable === true
      : receipt.gates?.[key]?.status === 'PASS' && receipt.gates[key].notApplicable !== true);
}

const alignedComparisonRows = (frames, expectedFrames) => Array.isArray(frames)
  && frames.length === expectedFrames && frames.every((row, index) => row?.frameIndex === index);
const completeComparisonFlags = (row) => typeof row.faceCountMatches === 'boolean'
  && typeof row.stageClassMatches === 'boolean' && typeof row.directionSignMatches === 'boolean';
const consistentFaceCounts = (row) => [0, 1, 2].includes(row.clientFaceCount) && [0, 1, 2].includes(row.serviceFaceCount)
  && row.faceCountMatches === (row.clientFaceCount === row.serviceFaceCount);
const sameSingleFace = (row) => row.faceCountMatches === true && row.clientFaceCount === 1 && row.serviceFaceCount === 1;

function consistentPoseRuleGates(gates, testType, expectedFrames) {
  const validCount = gates.quality.validFrameCount;
  // Cross-check the frozen evaluator's discrete claims; this is not a second model decision.
  return Number.isInteger(validCount) && validCount >= 3 && validCount <= expectedFrames
    && gates.directionAndAction.reverseTurnDetected === false && gates.directionAndAction.actionTripletPassed === true
    && gates.continuity.embeddingContinuityPassed === true && gates.continuity.geometryContinuityPassed === true
    && (testType === 'B3_ACTIVE_CONTINUITY' || (
      gates.alignmentAndEmbedding.embeddingGenerated === true && gates.alignmentAndEmbedding.unitNormValid === true
      && gates.passivePad.allEligiblePassed === true && gates.passivePad.evaluatedCount === validCount
      && gates.passivePad.passedCount === validCount && gates.passivePad.fusion?.status === 'PASS'
      && gates.passivePad.fusion.evaluatedCount === validCount && gates.passivePad.fusion.passedCount === validCount
    ));
}

function validIdentityDecision(receipt, type, httpStatus, gatesPassed, diagnosticRuleVersion) {
  if (receipt?.diagnosticRuleVersion !== diagnosticRuleVersion) return false;
  const outcome = receipt?.identityOutcome;
  const compared = COMPARED_OUTCOMES.includes(outcome);
  const enroll = type === 'C1_TEMPORARY_ENROLL';
  if (!IDENTITY_OUTCOMES.includes(outcome) || (compared && enroll)
    || (['ENROLL_SUCCESS', 'TEMPLATE_ALREADY_EXISTS'].includes(outcome) && !enroll)
    || receipt.identityComparisonStatus !== (compared ? 'RAN' : 'NOT_RUN')) return false;
  if (compared || outcome === 'ENROLL_SUCCESS') {
    const frames = receipt.sameFrameComparison?.frames;
    return gatesPassed && receipt.publicErrorCode === null && receipt.failureCategory === 'NONE' && opaqueTemplateId(receipt.templateId) !== null
      && alignedComparisonRows(frames, expectedFramesForTestType(type))
      && frames.every((row) => sameSingleFace(row) && completeComparisonFlags(row)
        && (usesPoseDiagnostics(diagnosticRuleVersion, type)
          || (row.stageClassMatches === true && row.directionSignMatches === true)));
  }
  if (receipt.templateId !== null) return false;
  if (outcome === 'LIVENESS_REJECTED') {
    return httpStatus === 422 && !gatesPassed && receipt.overallStatus === 'REJECT'
      && ['NO_FACE', 'MULTI_FACE', 'LOW_QUALITY', 'LIVENESS_FAILED'].includes(receipt.publicErrorCode);
  }
  return httpStatus === 200 && receipt.publicErrorCode === null
    && (gatesPassed || GATE_KEYS.every((key) => receipt.gates?.[key]?.status === 'NOT_RUN'));
}

function summarizeLivenessGates(base, testType, httpStatus, receipt, diagnosticRuleVersion) {
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  const expectedFrames = expectedFramesForTestType(testType);
  const gatePass = livenessGatesPass(receipt, testType, httpStatus);
  let comparison = base.comparison;
  if (padOnly) {
    comparison = emptyComparison(expectedFrames);
    const rows = receipt?.sameFrameComparison?.frames;
    if (Array.isArray(rows) && rows.length === expectedFrames && rows.every((row, index) => row?.frameIndex === index)) {
      for (const row of rows) {
        if (row.faceCountMatches === true) { comparison.faceCount.match++; comparison.faceCount.notCompared--; }
        if (row.faceCountMatches === false) { comparison.faceCount.mismatch++; comparison.faceCount.notCompared--; }
      }
    }
  }
  const poseAxes = [comparison.stageClass, comparison.directionSign];
  const face = comparison.faceCount;
  const poseMode = usesPoseDiagnostics(diagnosticRuleVersion, testType);
  const faceCountsAgree = base.frameCount === expectedFrames && face.match === expectedFrames
    && face.mismatch === 0 && face.notCompared === 0
    && (!poseMode || receipt?.sameFrameComparison?.frames?.every(sameSingleFace) === true);
  const poseAgrees = padOnly || poseAxes.every((axis) => poseMode ? axis.notCompared === 0 : axis.match === expectedFrames);
  return { ...base, comparison, outcome: !gatePass ? 'GATE_FAILED'
    : faceCountsAgree && poseAgrees ? 'PASS' : 'SAME_FRAME_DISAGREEMENT' };
}

/**
 * Project a completed exploratory trial response onto the strict allowlist.
 * Strictly distinguishes:
 * - PASS (200, applicable gates PASS and same-frame comparisons match for the selected scope)
 * - REJECT / GATE_FAILED (real model/gate rejection, e.g. 422 NO_FACE/LOW_QUALITY/LIVENESS_FAILED)
 * - REJECT / SAME_FRAME_DISAGREEMENT (200 all 5 gates PASS, but same-frame comparison disagrees)
 * - For Module C, same-frame disagreement and unresolved receipts are UNKNOWN_RESULT,
 *   and an upstream ABORTED remains an aborted, submitted trial.
 * - UNKNOWN_RESULT / UPSTREAM_UNAVAILABLE (500/502/503 or SERVICE_NOT_READY/INTERNAL_ERROR/network loss)
 * - UNKNOWN_RESULT / PROTOCOL_ERROR (400/401/413/429 or malformed/unsafe summary)
 */
export function summarizeExploratoryTrial({
  trialId, number, module = CONSOLE_MODULES.POSE_CAPTURE, action, httpStatus, receipt,
  testType = 'A_POSE_CAPTURE', sampleCategory = 'SYNTHETIC_FIXTURE',
  diagnosticRuleVersion = DIAGNOSTIC_RULE_STRICT,
  captureDurationMs = null, reviewDurationMs = null, transportDurationMs = null, protocolError = false,
}) {
  const scoped = testType !== 'A_POSE_CAPTURE';
  const identity = IDENTITY_TEST_TYPES.includes(testType);
  const poseDiagnosticMode = usesPoseDiagnostics(diagnosticRuleVersion, testType);
  const gatesPassed = livenessGatesPass(receipt, testType, httpStatus);
  const hasStructuredReceipt = !!receipt && ['PASS', 'REJECT'].includes(receipt.overallStatus)
    && !!receipt.gates && typeof receipt.gates === 'object';
  const publicCode = ALLOWED_ERROR_CODES.has(receipt?.publicErrorCode) ? receipt.publicErrorCode : null;
  const isUpstreamUnavailable = !protocolError && (
    httpStatus === null || httpStatus === undefined || httpStatus === 0 || httpStatus >= 500
    || UPSTREAM_FAULT_ERROR_CODES.has(publicCode)
  );
  const expectedFrames = expectedFramesForTestType(testType);
  const rows = receipt?.sameFrameComparison?.frames;
  const versionError = scoped && receipt != null && receipt.diagnosticRuleVersion !== diagnosticRuleVersion;
  const malformedComparison = scoped && testType !== 'B2_PASSIVE_PAD_ONLY' && gatesPassed
    && (receipt.gates.quality.totalFrameCount !== expectedFrames
      || !alignedComparisonRows(rows, expectedFrames) || !rows.every(completeComparisonFlags)
      || ((poseDiagnosticMode || identity) && !rows.every(consistentFaceCounts)));
  const malformedPoseRuleGates = poseDiagnosticMode && gatesPassed
    && !consistentPoseRuleGates(receipt.gates, testType, expectedFrames);
  const inconsistentLivenessPass = poseDiagnosticMode && !identity && httpStatus === 200
    && (!gatesPassed || receipt.publicErrorCode !== null || receipt.failureCategory !== 'NONE');
  const spuriousIdentityDisagreement = identity && poseDiagnosticMode && gatesPassed && !malformedComparison
    && receipt.failureCategory === 'SAME_FRAME_DISAGREEMENT' && rows.every(sameSingleFace);
  const hasValidScope = !scoped || (receipt?.testType === testType
    && receipt.resultScope === RESULT_SCOPE_BY_TEST_TYPE[testType]
    && receipt.fullAuthEligible === false && receipt.notProductionAuth === true
    && typeof receipt.fullLivenessChainCompleted === 'boolean'
    && receipt.fullLivenessChainCompleted === ((identity || testType === 'B1_FULL_LIVENESS') && gatesPassed)
    && receipt.sampleMode === sampleModeForCategory(sampleCategory)
    && validLivenessVersions(receipt.versions, receipt.sampleMode)
    && FAILURE_CATEGORIES.includes(receipt.failureCategory)
    && (!identity || validIdentityDecision(receipt, testType, httpStatus, gatesPassed, diagnosticRuleVersion)));
  const isProtocolError = protocolError || !hasStructuredReceipt || versionError || malformedComparison
    || malformedPoseRuleGates || inconsistentLivenessPass
    || spuriousIdentityDisagreement || (identity && receipt?.failureCategory === 'UPSTREAM_PROTOCOL_ERROR') || (
    !isUpstreamUnavailable && (
      [400, 401, 403, 413, 429].includes(httpStatus)
      || PROTOCOL_ERROR_CODES.has(publicCode)
      || !hasValidScope
    )
  );
  const observation = hasStructuredReceipt && !isUpstreamUnavailable && !isProtocolError ? receipt : null;
  let base = summarizeCalibrationTrial(
    action,
    number,
    httpStatus,
    observation,
    transportDurationMs,
  );
  if (scoped) base = summarizeLivenessGates(base, testType, httpStatus, observation, diagnosticRuleVersion);
  const observedIdentityOutcome = identity ? observation?.identityOutcome : null;
  const poseDiagnostic = summarizePoseDiagnostic(diagnosticRuleVersion, testType,
    observation && base.outcome === 'PASS' && observation.failureCategory !== 'SAME_FRAME_DISAGREEMENT'
      ? base.comparison : null);
  const identitySameFrameDisagreement = observedIdentityOutcome
    && (base.outcome === 'SAME_FRAME_DISAGREEMENT' || observation.failureCategory === 'SAME_FRAME_DISAGREEMENT');
  if (observedIdentityOutcome && !['MATCH', 'ENROLL_SUCCESS'].includes(observedIdentityOutcome)) {
    base.outcome = observedIdentityOutcome;
  }
  const pad = observation?.gates?.passivePad;
  const modelStatus = (submodel) => submodel?.status ?? (pad?.status && pad.status !== 'NOT_RUN' ? 'NOT_OBSERVABLE' : 'NOT_RUN');
  const passivePadDetail = projectPassivePadDetail({
    fusionStatus: pad?.fusion?.status ?? pad?.status,
    v1seStatus: modelStatus(pad?.minifasnetV1se),
    v2Status: modelStatus(pad?.minifasnetV2),
    v1sePassedCount: pad?.minifasnetV1se?.passedCount,
    v2PassedCount: pad?.minifasnetV2?.passedCount,
    evaluatedCount: pad?.fusion?.evaluatedCount ?? pad?.evaluatedCount,
  }, expectedFramesForTestType(testType));
  let overallResult;
  let outcome;
  let stopReason;
  let stopSource;
  let kind;
  if (isProtocolError) {
    kind = 'TRIAL_INTERRUPTED';
    overallResult = 'UNKNOWN_RESULT';
    outcome = 'PROTOCOL_ERROR';
    stopReason = 'UPSTREAM_PROTOCOL_ERROR';
    stopSource = 'UPSTREAM';
  } else if (isUpstreamUnavailable || observedIdentityOutcome === 'SERVICE_UNAVAILABLE') {
    kind = 'TRIAL_INTERRUPTED';
    overallResult = 'UNKNOWN_RESULT';
    outcome = 'UPSTREAM_UNAVAILABLE';
    stopReason = 'UPSTREAM_UNREACHABLE';
    stopSource = 'UPSTREAM';
  } else if (observedIdentityOutcome === 'ABORTED') {
    kind = 'TRIAL_ABORTED';
    overallResult = 'ABORTED';
    outcome = 'ABORTED';
    stopReason = null;
    stopSource = 'UPSTREAM';
  } else if (identitySameFrameDisagreement || observedIdentityOutcome === 'UNKNOWN_RESULT') {
    kind = 'TRIAL_INTERRUPTED';
    overallResult = 'UNKNOWN_RESULT';
    outcome = identitySameFrameDisagreement ? 'SAME_FRAME_DISAGREEMENT' : 'UNKNOWN_RESULT';
    stopReason = identitySameFrameDisagreement ? 'SAME_FRAME_DISAGREEMENT' : null;
    stopSource = 'UPSTREAM';
  } else if (base.outcome === 'PASS') {
    kind = 'TRIAL';
    overallResult = 'PASS';
    outcome = 'PASS';
    stopReason = null;
    stopSource = null;
  } else {
    kind = 'TRIAL';
    overallResult = 'REJECT';
    outcome = base.outcome;
    stopReason = ['GATE_FAILED', 'SAME_FRAME_DISAGREEMENT'].includes(base.outcome) ? base.outcome : null;
    stopSource = 'UPSTREAM';
  }
  const decidedIdentity = overallResult === 'PASS' || outcome === 'NO_MATCH';
  const backendGateOutcome = observation && gatesPassed ? 'PASS'
    : observation?.overallStatus === 'REJECT' && (httpStatus === 422 || Object.values(base.gates).includes('FAIL'))
      ? 'REJECT' : 'NOT_RUN';
  return {
    ...base,
    kind,
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    mode: RUN_MODES.EXPLORATORY,
    spec: EXPLORATORY_SPEC,
    trialId,
    module,
    testType,
    sampleCategory,
    diagnosticRuleVersion,
    poseDiagnostic,
    backendGateOutcome,
    resultScope: RESULT_SCOPE_BY_TEST_TYPE[testType],
    fullLivenessChainCompleted: identity ? observation?.fullLivenessChainCompleted === true
      : (testType === 'A_POSE_CAPTURE' || testType === 'B1_FULL_LIVENESS') && overallResult === 'PASS',
    failureCategory: identity && outcome === 'SAME_FRAME_DISAGREEMENT' ? outcome : scoped
      ? observation?.failureCategory ?? (isProtocolError || isUpstreamUnavailable ? 'INTERNAL_ERROR' : 'NONE')
      : legacyFailureCategory(observation, publicCode),
    passivePadDetail,
    versions: observation?.versions ?? null,
    ...(identity ? {
      identityOutcome: outcome === 'SAME_FRAME_DISAGREEMENT' ? 'UNKNOWN_RESULT'
        : observedIdentityOutcome ?? (outcome === 'UPSTREAM_UNAVAILABLE' ? 'SERVICE_UNAVAILABLE' : 'UNKNOWN_RESULT'),
      identityComparisonStatus: decidedIdentity ? observation?.identityComparisonStatus ?? 'NOT_RUN' : 'NOT_RUN',
      templateId: decidedIdentity ? opaqueTemplateId(observation?.templateId) : null,
    } : {}),
    publicErrorCode: publicCode,
    submitted: true,
    overallResult,
    outcome,
    captureDurationMs: safeDuration(captureDurationMs),
    reviewDurationMs: safeDuration(reviewDurationMs),
    serverInferenceDurationMs: null,
    stopReason,
    stopSource,
    stopPhase: overallResult === 'PASS' ? null : 'SUBMIT',
  };
}

/** One in-memory campaign per local Bridge (PREREGISTERED v3-capture-lock); a reload cannot reset it. */
export function createCalibrationRun(append) {
  let owner = null, capture = null, started = 0, active = null, stopped = null;
  const view = () => ({
    spec: CALIBRATION_SPEC,
    nextAction: stopped || capture ? null : ACTIONS[started] ?? null,
    submissionsStarted: started,
    stopped,
    captureInProgress: capture !== null && !stopped,
    submissionInFlight: active !== null,
  });
  const requireOwner = (page) => {
    if (owner === null || page !== owner) throw sessionError('D4_CALIBRATION_STOPPED');
  };
  const pendingCapture = (page) => {
    requireOwner(page);
    if (stopped || !capture?.ready || active) throw sessionError('D4_CALIBRATION_STOPPED');
    return capture;
  };
  async function stop(reason, phase) {
    if (!PREREGISTERED_STOP_REASONS.has(reason) || !PREREGISTERED_STOP_PHASES.has(phase)) {
      throw sessionError('INVALID_REQUEST');
    }
    const source = STOP_SOURCES.get(reason);
    if (!stopped) {
      stopped = reason;
      try {
        await append({
          kind: 'STOPPED', timeUtc: date(), source, reason, phase,
          expectedAction: capture?.action ?? ACTIONS[started] ?? null, submissionsStarted: started,
        });
      } catch {
        throw sessionError('D4_EVIDENCE_WRITE_FAILED');
      }
    }
    return view();
  }
  const interrupt = () => stop('BRIDGE_INTERRUPTED', active ? 'SUBMIT' : capture ? 'CAPTURE' : 'IDLE');
  return {
    view,
    async attach(page) {
      if (owner === null) owner = page;
      else if (page !== owner) await interrupt();
    },
    async startCapture(page, action) {
      requireOwner(page);
      if (stopped || capture) throw sessionError('D4_CALIBRATION_STOPPED');
      if (ACTIONS[started] !== action) throw sessionError('D4_CALIBRATION_WRONG_ACTION');
      capture = { action, ready: false };
      try { await append({ kind: 'CAPTURE_STARTED', timeUtc: date(), physicalAction: action, number: started + 1 }); }
      catch { stopped ??= 'EVIDENCE_WRITE_FAILED'; throw sessionError('D4_EVIDENCE_WRITE_FAILED'); }
      if (stopped) throw sessionError('D4_CALIBRATION_STOPPED');
      capture.ready = true;
    },
    pendingCapture,
    async begin(page, reservation, action) {
      if (pendingCapture(page) !== reservation) throw sessionError('D4_CALIBRATION_STOPPED');
      if (reservation.action !== action) throw sessionError('D4_CALIBRATION_WRONG_ACTION');
      const attempt = active = Object.freeze({ action, number: ++started });
      try {
        await append({ kind: 'TRIAL_STARTED', timeUtc: date(), physicalAction: action, number: started, expectedFrames: 6 });
      } catch {
        active = null; stopped ??= 'EVIDENCE_WRITE_FAILED';
        throw sessionError('D4_EVIDENCE_WRITE_FAILED');
      }
      if (stopped) { active = null; throw sessionError('D4_CALIBRATION_STOPPED'); }
      return attempt;
    },
    async complete(attempt, status, receipt, milliseconds) {
      if (active !== attempt) throw sessionError('D4_CALIBRATION_STOPPED');
      const row = summarizeCalibrationTrial(attempt.action, attempt.number, status, receipt, milliseconds);
      try { await append(row); } catch {
        stopped ??= 'EVIDENCE_WRITE_FAILED';
        throw sessionError('D4_EVIDENCE_WRITE_FAILED');
      } finally { active = null; }
      if (!stopped && (row.outcome !== 'PASS' || started >= ACTIONS.length)) {
        stopped = row.outcome === 'PASS' ? 'COMPLETED' : row.outcome;
      }
      capture = null;
      return row;
    },
    stop(page, reason, phase) {
      requireOwner(page);
      if (STOP_SOURCES.get(reason) === 'BRIDGE') throw sessionError('INVALID_REQUEST');
      return stop(reason, phase);
    },
    async interruptCapture(reservation) {
      if (capture === reservation && reservation !== null) await interrupt();
    },
  };
}

/**
 * Multi-trial exploratory debugging session.
 * Each trial has an isolated non-reusable trialId, strict write-before-forward
 * evidence logging, late-response immunity, and explicit separation between
 * ordinary trial failure and session-locking security/environment faults.
 */
export function createExploratoryRun(append, {
  sessionId = randomUUID(),
  openedAtMs = Date.now(),
  sessionTtlMs = 4 * 60 * 60 * 1000,
  maxTrials = 200,
  nowMs = () => Date.now(),
  allowCamera = false,
  diagnosticRuleVersion = DIAGNOSTIC_RULE_STRICT,
  sessionMeta = {},
  onSecurityLock = () => {},
} = {}) {
  if (!DIAGNOSTIC_RULE_VERSIONS.includes(diagnosticRuleVersion)) throw sessionError('D4_INVALID_OPTIONS');
  const openedAtUtc = new Date(openedAtMs).toISOString();
  let expiresAtMs = openedAtMs + sessionTtlMs;
  const operatorScope = { subjectScope: 'SELF_ONLY', confirmed: !allowCamera, confirmedAtUtc: null };
  let scopeConfirmationPending = false;
  const meta = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    spec: EXPLORATORY_SPEC,
    mode: RUN_MODES.EXPLORATORY,
    module: CONSOLE_MODULES.POSE_CAPTURE,
    sessionId,
    openedAtUtc,
    mediaPipeVersion: '0.10.35',
    faceLandmarker: 'float16/1',
    guideConfigVersion: GUIDE_CONFIG_VERSION,
    modelBundleVersion: 'r02-bundle-v1',
    policyVersion: 'r02-policy-v1',
    preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
    ...sessionMeta,
    diagnosticRuleVersion,
  };

  let owner = null;
  let sessionStatus = 'ACTIVE'; // 'ACTIVE' | 'LOCKED' | 'CLOSED' | 'EXPIRED'
  let lockReason = null;
  let sessionClosedLogged = false;
  let terminalRecorded = false;
  let expiryClosePromise = null;
  let nextTrialNumber = 0;
  let activeTrial = null;
  const trials = [];
  const templateEvents = [];

  const trialScope = ({ testType, sampleCategory }) => ({
    testType, sampleCategory, resultScope: RESULT_SCOPE_BY_TEST_TYPE[testType],
  });

  function checkExpiry() {
    if (sessionStatus === 'ACTIVE' && nowMs() >= expiresAtMs) {
      sessionStatus = 'EXPIRED';
      lockReason = 'SESSION_EXPIRED';
    }
  }

  async function ensureExpiryRecorded() {
    checkExpiry();
    if (expiryClosePromise) {
      await expiryClosePromise;
      return;
    }
    if (sessionStatus !== 'EXPIRED' || sessionClosedLogged) return;
    expiryClosePromise = (async () => {
      if (activeTrial && !activeTrial.finalized) {
        const current = activeTrial;
        const wasSubmitting = current.stage === 'SUBMITTING' || current.submitted;
        await finalizeNonDecision(current, {
          kind: 'TRIAL_INTERRUPTED',
          overallResult: wasSubmitting ? 'UNKNOWN_RESULT' : 'INTERRUPTED',
          outcome: wasSubmitting ? 'UNKNOWN_RESULT' : 'INTERRUPTED',
          reason: 'SESSION_EXPIRED',
          phase: wasSubmitting ? 'SUBMIT' : 'CAPTURE',
        });
      }
      if (!sessionClosedLogged) {
        sessionClosedLogged = true;
        await writeOrLock({
          kind: 'SESSION_CLOSED',
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY,
          spec: EXPLORATORY_SPEC,
          timeUtc: date(),
          sessionId,
          status: 'EXPIRED',
          source: 'BRIDGE',
          reason: 'SESSION_EXPIRED',
          phase: 'SESSION',
          trialCount: trials.length,
        });
      }
    })();
    try { await expiryClosePromise; }
    finally { expiryClosePromise = null; }
  }

  function view() {
    checkExpiry();
    return {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      spec: EXPLORATORY_SPEC,
      mode: RUN_MODES.EXPLORATORY,
      diagnosticRuleVersion,
      sessionId,
      status: sessionStatus,
      lockReason,
      openedAtUtc,
      expiresAtUtc: new Date(expiresAtMs).toISOString(),
      maxTrials,
      trialCount: trials.length,
      activeTrial: activeTrial ? {
        trialId: activeTrial.trialId,
        number: activeTrial.number,
        action: activeTrial.action,
        module: activeTrial.module,
        ...trialScope(activeTrial),
        expectedFrames: expectedFramesForTestType(activeTrial.testType),
        stage: activeTrial.stage,
      } : null,
      stats: computeWorkbenchStats(trials, templateEvents),
      templateEvents: templateEvents.map((event) => ({ ...event })),
      trials: trials.map((t) => ({ ...t })),
    };
  }

  function requireActiveSession() {
    checkExpiry();
    if (sessionStatus !== 'ACTIVE') throw sessionError('D4_SESSION_NOT_ACTIVE');
  }

  function requireOwner(page) {
    if (!owner || page !== owner) throw sessionError('D4_WRONG_PAGE');
  }

  async function writeOrLock(record) {
    try {
      await append({ ...record, diagnosticRuleVersion });
      if (record.kind === 'SESSION_CLOSED') terminalRecorded = true;
    } catch {
      sessionStatus = 'LOCKED';
      lockReason = 'EVIDENCE_WRITE_FAILED';
      onSecurityLock(lockReason);
      throw sessionError('D4_EVIDENCE_WRITE_FAILED');
    }
  }

  async function closeAtTrialLimit() {
    if (sessionStatus !== 'ACTIVE' || sessionClosedLogged || nextTrialNumber < maxTrials) return;
    sessionStatus = 'LOCKED';
    lockReason = 'MAX_TRIALS_REACHED';
    sessionClosedLogged = true;
    await writeOrLock({
      kind: 'SESSION_CLOSED', schemaVersion: EVIDENCE_SCHEMA_VERSION, mode: RUN_MODES.EXPLORATORY,
      spec: EXPLORATORY_SPEC, timeUtc: date(), sessionId, status: 'LOCKED', source: 'BRIDGE',
      reason: lockReason, phase: 'SESSION', trialCount: trials.length,
    });
  }

  async function finalizeNonDecision(trial, {
    kind, overallResult, outcome = overallResult, reason, phase,
    captureDurationMs = null, reviewDurationMs = null, transportDurationMs = null, publicErrorCode = null,
    failureCategory = 'NONE', closeOnLimit = true,
  }) {
    if (!trial || trial.finalized) return null;
    const source = STOP_SOURCES.get(reason);
    if (!source || !STOP_PHASES.has(phase)) throw sessionError('INVALID_REQUEST');
    trial.finalized = true;
    const record = {
      kind,
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      mode: RUN_MODES.EXPLORATORY,
      spec: EXPLORATORY_SPEC,
      timeUtc: date(),
      trialId: trial.trialId,
      number: trial.number,
      module: trial.module,
      ...trialScope(trial),
      diagnosticRuleVersion,
      poseDiagnostic: summarizePoseDiagnostic(diagnosticRuleVersion, trial.testType),
      backendGateOutcome: 'NOT_RUN',
      fullLivenessChainCompleted: false,
      failureCategory,
      ...(IDENTITY_TEST_TYPES.includes(trial.testType) ? {
        identityOutcome: overallResult === 'ABORTED' ? 'ABORTED'
          : outcome === 'UPSTREAM_UNAVAILABLE' ? 'SERVICE_UNAVAILABLE' : 'UNKNOWN_RESULT',
        identityComparisonStatus: 'NOT_RUN', templateId: null,
      } : {}),
      physicalAction: trial.action,
      submitted: trial.submitted,
      overallResult,
      outcome,
      httpStatus: null,
      publicErrorCode: ALLOWED_ERROR_CODES.has(publicErrorCode) ? publicErrorCode : null,
      captureDurationMs: safeDuration(captureDurationMs),
      reviewDurationMs: safeDuration(reviewDurationMs),
      transportDurationMs: safeDuration(transportDurationMs),
      serverInferenceDurationMs: null,
      frameCount: null,
      validFrameCount: null,
      gates: emptyGates(),
      reverseTurnDetected: null,
      actionTripletPassed: null,
      geometryContinuityPassed: null,
      featureContinuityPassed: null,
      passiveEvaluatedCount: null,
      passivePassedCount: null,
      passivePadDetail: projectPassivePadDetail(null, expectedFramesForTestType(trial.testType)),
      featureNormValidated: null,
      comparison: emptyComparison(expectedFramesForTestType(trial.testType)),
      stopReason: reason,
      stopSource: source,
      stopPhase: phase,
    };
    const projected = projectSanitizedTrial(record);
    try {
      await writeOrLock(record);
      trials.push(projected);
      if (closeOnLimit) await closeAtTrialLimit();
    } finally {
      if (activeTrial === trial) activeTrial = null;
    }
    return projected;
  }

  return {
    meta,
    view,
    ensureExpiryRecorded,
    closedRecorded: () => terminalRecorded,
    hasActiveTrial: () => activeTrial !== null,
    scopeView: () => ({ ...operatorScope }),
    pageHasAuthority(page) {
      checkExpiry();
      return sessionStatus === 'ACTIVE' && owner !== null && page === owner;
    },
    async confirmScope(page, { sessionTtlMin, maxTrials: requestedMaxTrials }, assertAccepting = () => {}) {
      await ensureExpiryRecorded();
      assertAccepting();
      requireActiveSession();
      if (owner === null) owner = page;
      requireOwner(page);
      if (scopeConfirmationPending) throw sessionError('D4_SCOPE_CONFIRMATION_PENDING');
      if (nextTrialNumber > 0 || activeTrial) throw sessionError('D4_SCOPE_CHANGE_NOT_ALLOWED');
      if (operatorScope.confirmedAtUtc !== null) {
        if (sessionTtlMin !== undefined || requestedMaxTrials !== undefined) {
          throw sessionError('D4_SCOPE_CHANGE_NOT_ALLOWED');
        }
        return;
      }
      scopeConfirmationPending = true;
      const confirmedAtUtc = date();
      const nextExpiresAtMs = sessionTtlMin === undefined ? expiresAtMs : nowMs() + sessionTtlMin * 60_000;
      const nextMaxTrials = requestedMaxTrials ?? maxTrials;
      try {
        await writeOrLock({
          kind: 'OPERATOR_SCOPE_CONFIRMED', schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY, spec: EXPLORATORY_SPEC, sessionId,
          timeUtc: confirmedAtUtc, confirmedAtUtc, subjectScope: operatorScope.subjectScope, allowCamera,
          expiresAtUtc: new Date(nextExpiresAtMs).toISOString(),
          sessionTtlMin: sessionTtlMin ?? sessionTtlMs / 60_000, maxTrials: nextMaxTrials,
          countsTowardFormalCp: false,
        });
        requireActiveSession();
        expiresAtMs = nextExpiresAtMs;
        maxTrials = nextMaxTrials;
        operatorScope.confirmed = true;
        operatorScope.confirmedAtUtc = confirmedAtUtc;
      } finally {
        scopeConfirmationPending = false;
      }
    },
    exportSummary(format) {
      return formatSanitizedExport(meta, trials, format, templateEvents);
    },
    templateAuthority(page, idle = false) {
      requireActiveSession();
      requireOwner(page);
      if (idle && activeTrial) throw sessionError('D4_TRIAL_IN_PROGRESS');
      return { sessionId, remainingTtlSec: Math.floor((expiresAtMs - nowMs()) / 1000) };
    },
    async recordTemplateCleared(reason) {
      const event = { kind: 'TEMPLATE_CLEARED', timeUtc: date(), reason, diagnosticRuleVersion };
      await writeOrLock({ ...event, schemaVersion: EVIDENCE_SCHEMA_VERSION, sessionId });
      templateEvents.push(event);
    },
    async attach(page) {
      await ensureExpiryRecorded();
      if (owner !== null && owner !== page && activeTrial && !activeTrial.finalized) {
        const previous = activeTrial;
        const wasSubmitting = previous.stage === 'SUBMITTING' || previous.submitted;
        await finalizeNonDecision(previous, {
          kind: 'TRIAL_INTERRUPTED',
          overallResult: wasSubmitting ? 'UNKNOWN_RESULT' : 'INTERRUPTED',
          reason: 'BRIDGE_INTERRUPTED',
          phase: wasSubmitting ? 'SUBMIT' : 'CAPTURE',
        });
      }
      if (sessionStatus === 'ACTIVE') owner = page;
      return view();
    },
    attachIfIdle(page) {
      if (activeTrial) throw sessionError('D4_TRIAL_IN_PROGRESS');
      checkExpiry();
      if (sessionStatus === 'ACTIVE') owner = page;
    },
    async startTrial(page, action, module = CONSOLE_MODULES.POSE_CAPTURE, testType = 'A_POSE_CAPTURE',
      sampleCategory = allowCamera ? 'LIVE_HUMAN' : 'SYNTHETIC_FIXTURE', assertAccepting = () => {}) {
      await ensureExpiryRecorded();
      assertAccepting();
      requireActiveSession();
      if (owner === null) owner = page;
      requireOwner(page);
      if (!TEST_TYPES.includes(testType)
        || module !== (testType === 'A_POSE_CAPTURE' ? CONSOLE_MODULES.POSE_CAPTURE
          : IDENTITY_TEST_TYPES.includes(testType) ? CONSOLE_MODULES.ENROLL_VERIFY : CONSOLE_MODULES.LIVENESS)
        || !(testType === 'B2_PASSIVE_PAD_ONLY' ? action === 'NONE' : ACTIONS.includes(action))
        || !SAMPLE_CATEGORIES.includes(sampleCategory) || (!allowCamera && sampleCategory !== 'SYNTHETIC_FIXTURE')) {
        throw sessionError('INVALID_REQUEST');
      }
      if (activeTrial) throw sessionError('D4_TRIAL_IN_PROGRESS');
      if (scopeConfirmationPending) throw sessionError('D4_SCOPE_CONFIRMATION_PENDING');
      if (nextTrialNumber >= maxTrials) {
        await closeAtTrialLimit();
        throw sessionError('D4_SESSION_NOT_ACTIVE');
      }
      const trial = {
        trialId: randomUUID(),
        number: ++nextTrialNumber,
        action,
        module,
        testType,
        sampleCategory,
        stage: 'STARTING',
        submitted: false,
        finalized: false,
        owner: page,
      };
      activeTrial = trial;
      try {
        await writeOrLock({
          kind: 'CAPTURE_STARTED',
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY,
          spec: EXPLORATORY_SPEC,
          timeUtc: date(),
          trialId: trial.trialId,
          number: trial.number,
          module: trial.module,
          ...trialScope(trial),
          physicalAction: action,
        });
      } catch (error) {
        trial.finalized = true;
        if (activeTrial === trial) activeTrial = null;
        throw error;
      }
      if (trial.finalized || sessionStatus !== 'ACTIVE') {
        if (activeTrial === trial) activeTrial = null;
        throw sessionError('D4_SESSION_NOT_ACTIVE');
      }
      trial.stage = 'CAPTURING';
      return trial;
    },
    pendingTrial(page, trialId) {
      requireActiveSession();
      requireOwner(page);
      if (!activeTrial || activeTrial.finalized || activeTrial.trialId !== trialId || activeTrial.stage !== 'CAPTURING') {
        throw sessionError('D4_TRIAL_NOT_READY');
      }
      return activeTrial;
    },
    async beginSubmit(page, reservation, action, testType = 'A_POSE_CAPTURE', assertAccepting = () => {}) {
      await ensureExpiryRecorded();
      assertAccepting();
      if (this.pendingTrial(page, reservation.trialId) !== reservation) {
        throw sessionError('D4_TRIAL_NOT_READY');
      }
      if (reservation.action !== action) throw sessionError('D4_WRONG_ACTION');
      if (reservation.testType !== testType) throw sessionError('INVALID_REQUEST');
      reservation.stage = 'SUBMITTING';
      reservation.submitted = true;
      try {
        await writeOrLock({
          kind: 'TRIAL_STARTED',
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY,
          spec: EXPLORATORY_SPEC,
          timeUtc: date(),
          trialId: reservation.trialId,
          number: reservation.number,
          module: reservation.module,
          ...trialScope(reservation),
          physicalAction: action,
          expectedFrames: expectedFramesForTestType(reservation.testType),
        });
      } catch (error) {
        reservation.finalized = true;
        if (activeTrial === reservation) activeTrial = null;
        throw error;
      }
      if (reservation.finalized || sessionStatus !== 'ACTIVE') {
        if (activeTrial === reservation) activeTrial = null;
        throw sessionError('D4_SESSION_NOT_ACTIVE');
      }
      return reservation;
    },
    async completeTrial(reservation, httpStatus, receipt, {
      captureDurationMs = null, reviewDurationMs = null, transportDurationMs = null, protocolError = false,
    } = {}) {
      if (!reservation || reservation.finalized) return null;
      reservation.finalized = true;
      const row = summarizeExploratoryTrial({
        trialId: reservation.trialId,
        number: reservation.number,
        module: reservation.module,
        testType: reservation.testType,
        sampleCategory: reservation.sampleCategory,
        diagnosticRuleVersion,
        action: reservation.action,
        httpStatus,
        receipt,
        captureDurationMs,
        reviewDurationMs,
        transportDurationMs,
        protocolError,
      });
      const projected = projectSanitizedTrial(row);
      try {
        await writeOrLock(row);
        trials.push(projected);
        await closeAtTrialLimit();
      } finally {
        if (activeTrial === reservation) activeTrial = null;
      }
      return projected;
    },
    async interruptTrial(reservation, {
      reason = 'BRIDGE_INTERRUPTED', phase = null, outcome = null, transportDurationMs = null, publicErrorCode = null,
      closeOnLimit = true,
    } = {}) {
      if (!reservation || reservation.finalized) return null;
      const wasSubmitting = reservation.stage === 'SUBMITTING' || reservation.submitted;
      const overallResult = wasSubmitting ? 'UNKNOWN_RESULT' : 'INTERRUPTED';
      const resolvedOutcome = outcome ?? (
        reason === 'UPSTREAM_PROTOCOL_ERROR' ? 'PROTOCOL_ERROR'
          : reason === 'UPSTREAM_UNREACHABLE' ? 'UPSTREAM_UNAVAILABLE'
          : overallResult
      );
      return finalizeNonDecision(reservation, {
        kind: 'TRIAL_INTERRUPTED',
        closeOnLimit,
        overallResult,
        outcome: resolvedOutcome,
        reason,
        phase: phase ?? (wasSubmitting ? 'SUBMIT' : 'CAPTURE'),
        transportDurationMs,
        publicErrorCode,
        failureCategory: reason === 'UPSTREAM_PROTOCOL_ERROR' || reason === 'UPSTREAM_UNREACHABLE' ? 'INTERNAL_ERROR' : 'NONE',
      });
    },
    async securityLock(reason, phase, reservation = null, failureCategory = 'NONE') {
      if (!SECURITY_LOCK_REASONS.has(reason) || !STOP_PHASES.has(phase) || !FAILURE_CATEGORIES.includes(failureCategory)) {
        throw sessionError('INVALID_REQUEST');
      }
      onSecurityLock(reason);
      await ensureExpiryRecorded();
      const logClose = sessionStatus === 'ACTIVE' && !sessionClosedLogged;
      if (logClose) {
        sessionStatus = 'LOCKED';
        lockReason = reason;
      }
      const target = reservation && !reservation.finalized ? reservation : (activeTrial && !activeTrial.finalized ? activeTrial : null);
      if (target) {
        const wasSubmitting = target.stage === 'SUBMITTING' || target.submitted;
        await finalizeNonDecision(target, {
          kind: wasSubmitting ? 'TRIAL_INTERRUPTED' : 'TRIAL_ABORTED',
          overallResult: wasSubmitting ? 'UNKNOWN_RESULT' : 'ABORTED',
          reason,
          phase,
          failureCategory,
        });
      }
      if (logClose) {
        sessionClosedLogged = true;
        await writeOrLock({
          kind: 'SESSION_CLOSED',
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY,
          spec: EXPLORATORY_SPEC,
          timeUtc: date(),
          sessionId,
          status: 'LOCKED',
          source: 'SECURITY',
          reason,
          phase,
          trialCount: trials.length,
        });
      }
      return view();
    },
    async abortTrial(page, trialId, reason, phase, { captureDurationMs = null, reviewDurationMs = null } = {}) {
      await ensureExpiryRecorded();
      requireOwner(page);
      const source = STOP_SOURCES.get(reason);
      if (!source || source === 'BRIDGE' || !STOP_PHASES.has(phase)) throw sessionError('INVALID_REQUEST');
      const isSecurityLock = SECURITY_LOCK_REASONS.has(reason);
      if (isSecurityLock) onSecurityLock(reason);
      const logClose = isSecurityLock && sessionStatus === 'ACTIVE' && !sessionClosedLogged;
      if (logClose) {
        sessionStatus = 'LOCKED';
        lockReason = reason;
      }
      const target = activeTrial && !activeTrial.finalized && (!trialId || activeTrial.trialId === trialId)
        ? activeTrial : null;
      if (target) {
        const wasSubmitting = target.stage === 'SUBMITTING' || target.submitted;
        await finalizeNonDecision(target, {
          kind: wasSubmitting ? 'TRIAL_INTERRUPTED' : 'TRIAL_ABORTED',
          overallResult: wasSubmitting ? 'UNKNOWN_RESULT' : 'ABORTED',
          reason,
          phase,
          captureDurationMs,
          reviewDurationMs,
        });
      }
      if (logClose) {
        sessionClosedLogged = true;
        await writeOrLock({
          kind: 'SESSION_CLOSED',
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY,
          spec: EXPLORATORY_SPEC,
          timeUtc: date(),
          sessionId,
          status: 'LOCKED',
          source,
          reason,
          phase,
          trialCount: trials.length,
        });
      }
      return view();
    },
    async settleForShutdown() {
      await ensureExpiryRecorded();
      if (activeTrial && !activeTrial.finalized) {
        await this.interruptTrial(activeTrial, { reason: 'BRIDGE_SHUTDOWN', closeOnLimit: false });
      }
    },
    async closeSession(page, reason = 'OPERATOR_CLOSED_SESSION') {
      await ensureExpiryRecorded();
      if (owner !== null && page !== null && page !== owner) throw sessionError('D4_WRONG_PAGE');
      if (activeTrial && !activeTrial.finalized) {
        const wasSubmitting = activeTrial.stage === 'SUBMITTING' || activeTrial.submitted;
        await finalizeNonDecision(activeTrial, {
          kind: wasSubmitting ? 'TRIAL_INTERRUPTED' : 'TRIAL_ABORTED',
          overallResult: wasSubmitting ? 'UNKNOWN_RESULT' : 'ABORTED',
          reason: reason === 'BRIDGE_SHUTDOWN' ? reason : 'OPERATOR_STOPPED',
          phase: wasSubmitting ? 'SUBMIT' : 'CAPTURE',
          closeOnLimit: false,
        });
      }
      if (sessionStatus === 'ACTIVE' && !sessionClosedLogged) {
        sessionStatus = 'CLOSED';
        lockReason = reason;
        sessionClosedLogged = true;
        await writeOrLock({
          kind: 'SESSION_CLOSED',
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          mode: RUN_MODES.EXPLORATORY,
          spec: EXPLORATORY_SPEC,
          timeUtc: date(),
          sessionId,
          status: 'CLOSED',
          source: STOP_SOURCES.get(reason) ?? 'OPERATOR',
          reason,
          phase: 'SESSION',
          trialCount: trials.length,
        });
      }
      return view();
    },
  };
}

async function openEvidenceLog({ subdir = null, prefix = 'p2-d4', evidenceDir } = {}) {
  const base = process.env.LOCALAPPDATA;
  if (evidenceDir === undefined && (!base || !isAbsolute(base))) throw sessionError('D4_LOCAL_EVIDENCE_DIRECTORY_REQUIRED');
  if (evidenceDir !== undefined && (typeof evidenceDir !== 'string' || !isAbsolute(evidenceDir)
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(evidenceDir)))) {
    throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
  }
  const root = evidenceDir === undefined ? resolve(base, 'yixun', 'p2-d4-evidence') : null;
  const targetDir = evidenceDir === undefined ? (subdir ? resolve(root, subdir) : root) : resolve(evidenceDir);
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const insideRepository = (p) => {
    const rel = relative(repo, p);
    return !rel || (rel !== '..' && !/^(?:\.\.)[\\/]/u.test(rel) && !isAbsolute(rel));
  };
  if ((root && insideRepository(root)) || insideRepository(targetDir)) throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
  const canonical = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const dirs = [];
  if (evidenceDir !== undefined) {
    for (let dir = targetDir; dirname(dir) !== dir; dir = dirname(dir)) dirs.unshift(dir);
    if (!dirs.length) throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
  } else dirs.push(dirname(root), root, ...(subdir ? [targetDir] : []));
  for (const directory of dirs) {
    if (evidenceDir === undefined) await mkdir(directory, { recursive: true, mode: 0o700 });
    else {
      // Check every existing ancestor before creating any descendant through it.
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
    }
    const actual = await realpath(directory);
    if (canonical(actual) !== canonical(directory) || insideRepository(actual)) {
      throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
    }
  }
  const fileName = `${prefix}-${date().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}.jsonl`;
  const evidenceId = subdir && evidenceDir === undefined ? `${subdir}/${fileName}` : fileName;
  const handle = await open(join(targetDir, fileName), 'ax', 0o600);
  let queued = Promise.resolve();
  const append = (record) => {
    const write = queued.then(async () => {
      await handle.appendFile(JSON.stringify(record) + '\n');
      await handle.sync();
    });
    queued = write;
    return write;
  };
  let closing;
  const close = () => closing ??= (async () => {
    try { await queued; } finally { await handle.close(); }
  })();
  return { evidenceId, append, close };
}

/** A distinct local file for the PREREGISTERED run, outside the checkout and ordinary browser downloads. */
export async function createLocalCalibrationEvidence() {
  const { evidenceId, append, close } = await openEvidenceLog({ subdir: null, prefix: 'p2-d4' });
  try {
    await append({
      kind: 'SESSION_OPENED', timeUtc: date(), spec: CALIBRATION_SPEC, previewMirrored: false,
      payloadMirrored: false, clientYawConvention: 'IMAGE_RIGHT_POSITIVE', upstreamRequired: 'ISOLATED_MODELS',
      mediaPipeVersion: '0.10.35', faceLandmarker: 'float16/1', modelBundleVersion: 'r02-bundle-v1',
      policyVersion: 'r02-policy-v1', preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
      expectedActions: ACTIONS, maximumSubmissions: 2, framesPerSubmission: 6,
    });
  } catch (error) { await close(); throw error; }
  return { evidenceId, run: createCalibrationRun(append), close };
}

/** A distinct local file under %LOCALAPPDATA%\yixun\p2-d4-evidence\exploratory\ for EXPLORATORY sessions. */
export async function createLocalExploratoryEvidence({
  allowCamera = false,
  diagnosticRuleVersion = DIAGNOSTIC_RULE_STRICT,
  sessionTtlMs = 4 * 60 * 60 * 1000,
  maxTrials = 200,
  evidenceDir,
  onSecurityLock,
} = {}) {
  if (!DIAGNOSTIC_RULE_VERSIONS.includes(diagnosticRuleVersion)) throw sessionError('D4_INVALID_OPTIONS');
  const { evidenceId, append, close } = await openEvidenceLog({ subdir: 'exploratory', prefix: 'p2-d4-exploratory', evidenceDir });
  const sessionId = randomUUID();
  const openedAtMs = Date.now();
  const inputSource = allowCamera ? 'CAMERA' : 'SYNTHETIC';
  const sessionMeta = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    spec: EXPLORATORY_SPEC,
    mode: RUN_MODES.EXPLORATORY,
    diagnosticRuleVersion,
    module: CONSOLE_MODULES.POSE_CAPTURE,
    sessionId,
    openedAtUtc: new Date(openedAtMs).toISOString(),
    inputSource,
    mediaPipeVersion: '0.10.35',
    faceLandmarker: 'float16/1',
    guideConfigVersion: GUIDE_CONFIG_VERSION,
    modelBundleVersion: 'r02-bundle-v1',
    policyVersion: 'r02-policy-v1',
    preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
  };
  try {
    await append({
      kind: 'SESSION_OPENED',
      ...sessionMeta,
      timeUtc: sessionMeta.openedAtUtc,
      previewMirrored: false,
      payloadMirrored: false,
      clientYawConvention: 'IMAGE_RIGHT_POSITIVE',
      upstreamRequired: allowCamera ? 'ISOLATED_MODELS' : 'SYNTHETIC_FIXTURE',
      framesPerTestType: Object.fromEntries(TEST_TYPES.map((type) => [type, expectedFramesForTestType(type)])),
      sessionTtlMs,
      maxTrials,
      countsTowardFormalCp: false,
    });
  } catch (error) { await close(); throw error; }
  return {
    evidenceId,
    run: createExploratoryRun(append, { sessionId, openedAtMs, sessionTtlMs, maxTrials, allowCamera,
      diagnosticRuleVersion, sessionMeta, onSecurityLock }),
    close,
  };
}
