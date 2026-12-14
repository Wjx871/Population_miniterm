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

export const DIAGNOSTIC_RULE_STRICT = 'p2-d4-strict-same-frame-v1';
export const DIAGNOSTIC_RULE_POSE = 'p2-f-r03-pose-diagnostic-v1';
export const DIAGNOSTIC_RULE_VERSIONS = Object.freeze([DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_POSE]);
export const LEGACY_DIAGNOSTIC_RULE = 'LEGACY_UNVERSIONED';
const safeDiagnosticRule = (version) => DIAGNOSTIC_RULE_VERSIONS.includes(version) ? version : LEGACY_DIAGNOSTIC_RULE;

export const IDENTITY_TEST_TYPES = Object.freeze(['C1_TEMPORARY_ENROLL', 'C2_IDENTITY_VERIFY']);
export const TEST_TYPES = Object.freeze(['A_POSE_CAPTURE', 'B1_FULL_LIVENESS', 'B2_PASSIVE_PAD_ONLY', 'B3_ACTIVE_CONTINUITY', ...IDENTITY_TEST_TYPES]);
export const IDENTITY_OUTCOMES = Object.freeze([
  'ENROLL_SUCCESS', 'MATCH', 'NO_MATCH', 'NO_TEMPLATE', 'TEMPLATE_EXPIRED', 'VERSION_MISMATCH',
  'LIVENESS_REJECTED', 'ABORTED', 'UNKNOWN_RESULT', 'SERVICE_UNAVAILABLE', 'TEMPLATE_ALREADY_EXISTS',
]);
export const COMPARED_OUTCOMES = Object.freeze(['MATCH', 'NO_MATCH']);
const runtimeVersions = (bundle) => Object.freeze({
  modelVersion: bundle, modelBundleVersion: bundle,
  preprocessVersion: 'r02-bgr112-sface-minifas80-v1', policyVersion: 'r02-policy-v1',
});
export const EXPECTED_VERSIONS = Object.freeze({
  SYNTHETIC_FIXTURE: runtimeVersions('fixture-bundle-1'),
  ISOLATED_MODELS: runtimeVersions('r02-bundle-v1'),
});
export function validLivenessVersions(versions, mode) {
  const expected = Object.hasOwn(EXPECTED_VERSIONS, mode) ? EXPECTED_VERSIONS[mode] : null;
  return Boolean(expected && versions && typeof versions === 'object' && Object.keys(versions).length === 4
    && Object.entries(expected).every(([key, value]) => Object.hasOwn(versions, key) && versions[key] === value));
}
export const sampleModeForCategory = (category) => category === 'SYNTHETIC_FIXTURE' ? 'SYNTHETIC_FIXTURE' : 'ISOLATED_MODELS';
export const opaqueTemplateId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value) ? value : null;
export const SAMPLE_CATEGORIES = Object.freeze(['SYNTHETIC_FIXTURE', 'LIVE_HUMAN', 'APPROVED_NON_LIVE_SAMPLE']);
export const RESULT_SCOPE_BY_TEST_TYPE = Object.freeze({
  A_POSE_CAPTURE: 'POSE_CAPTURE_DIAGNOSTIC',
  B1_FULL_LIVENESS: 'FULL_LIVENESS_DIAGNOSTIC',
  B2_PASSIVE_PAD_ONLY: 'PAD_ONLY_DIAGNOSTIC',
  B3_ACTIVE_CONTINUITY: 'ACTIVE_CONTINUITY_ONLY_DIAGNOSTIC',
  C1_TEMPORARY_ENROLL: 'TEMPORARY_ENROLL_DIAGNOSTIC',
  C2_IDENTITY_VERIFY: 'IDENTITY_VERIFY_1TO1_DIAGNOSTIC',
});
export const FAILURE_CATEGORIES = Object.freeze([
  'NONE', 'MULTI_FACE', 'NO_FACE', 'LOW_QUALITY', 'REVERSE_TURN', 'ACTION_NOT_COMPLETED',
  'IDENTITY_CONTINUITY_FAILED', 'GEOMETRY_CONTINUITY_FAILED', 'PASSIVE_PAD_FAILED', 'EMBEDDING_INVALID', 'INTERNAL_ERROR',
  'TEMPLATE_INVALIDATED_DURING_VERIFY', 'SAME_FRAME_DISAGREEMENT', ...IDENTITY_OUTCOMES,
]);
export const PAD_MODEL_STATUSES = Object.freeze(['PASS', 'FAIL', 'NOT_RUN', 'NOT_OBSERVABLE']);
export const expectedFramesForTestType = (type) => type === 'B2_PASSIVE_PAD_ONLY' ? 3 : 6;
export const usesPoseDiagnostics = (version, type) => version === DIAGNOSTIC_RULE_POSE
  && (type === 'B1_FULL_LIVENESS' || type === 'B3_ACTIVE_CONTINUITY' || IDENTITY_TEST_TYPES.includes(type));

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
  'BRIDGE_SHUTDOWN',
  'UPSTREAM_UNREACHABLE',
  'UPSTREAM_PROTOCOL_ERROR',
  'BYSTANDER_OR_UNAUTHORIZED_SUBJECT',
  'SECURITY_BOUNDARY_VIOLATION',
  'ASSET_INTEGRITY_MISMATCH',
  'EVIDENCE_WRITE_FAILED',
  'SESSION_EXPIRED',
  'MAX_TRIALS_REACHED',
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
  'UNKNOWN_RESULT', 'UPSTREAM_UNAVAILABLE', 'PROTOCOL_ERROR', ...IDENTITY_OUTCOMES,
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

function projectComparisonAxis(axis, expectedFrames) {
  const match = Math.min(safeCount(axis?.match) ?? 0, expectedFrames);
  const mismatch = Math.min(safeCount(axis?.mismatch) ?? 0, expectedFrames - match);
  const notCompared = expectedFrames - match - mismatch;
  return { match, mismatch, notCompared };
}

export function summarizePoseDiagnostic(version, testType, comparison) {
  if (!usesPoseDiagnostics(version, testType)) {
    return { stageClassStatus: 'NOT_APPLICABLE', directionSignStatus: 'NOT_APPLICABLE', hasWarning: false };
  }
  const status = (axis) => !axis || axis.notCompared !== 0 ? 'NOT_COMPARED' : axis.mismatch > 0 ? 'WARNING' : 'MATCH';
  const stageClassStatus = status(comparison?.stageClass);
  const directionSignStatus = status(comparison?.directionSign);
  return { stageClassStatus, directionSignStatus, hasWarning: stageClassStatus === 'WARNING' || directionSignStatus === 'WARNING' };
}

export function projectPassivePadDetail(detail, expectedFrames = 6) {
  const padStatus = (value) => PAD_MODEL_STATUSES.includes(value) ? value : 'NOT_RUN';
  const padCount = (value, max) => Number.isInteger(value) && value >= 0 && value <= max ? value : null;
  const evaluatedCount = padCount(detail?.evaluatedCount, expectedFrames);
  return {
    fusionStatus: padStatus(detail?.fusionStatus),
    v1seStatus: padStatus(detail?.v1seStatus),
    v2Status: padStatus(detail?.v2Status),
    v1sePassedCount: padCount(detail?.v1sePassedCount, evaluatedCount ?? expectedFrames),
    v2PassedCount: padCount(detail?.v2PassedCount, evaluatedCount ?? expectedFrames),
    evaluatedCount,
  };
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
  let overallResult = OVERALL_RESULTS.includes(item?.overallResult) ? item.overallResult : 'UNKNOWN_RESULT';
  let outcome = OUTCOME_ALLOWLIST.has(item?.outcome) ? item.outcome : overallResult;
  const testType = TEST_TYPES.includes(item?.testType) ? item.testType : 'A_POSE_CAPTURE';
  const sampleCategory = SAMPLE_CATEGORIES.includes(item?.sampleCategory) ? item.sampleCategory : 'SYNTHETIC_FIXTURE';
  const expectedFrames = expectedFramesForTestType(testType);
  const padOnly = testType === 'B2_PASSIVE_PAD_ONLY';
  const diagnosticRuleVersion = safeDiagnosticRule(item?.diagnosticRuleVersion);
  const comparison = {
    faceCount: projectComparisonAxis(item?.comparison?.faceCount, expectedFrames),
    stageClass: projectComparisonAxis(padOnly ? null : item?.comparison?.stageClass, expectedFrames),
    directionSign: projectComparisonAxis(padOnly ? null : item?.comparison?.directionSign, expectedFrames),
  };
  const identity = IDENTITY_TEST_TYPES.includes(testType);
  const recordedIdentityOutcome = identity && IDENTITY_OUTCOMES.includes(item?.identityOutcome) ? item.identityOutcome : null;
  const failureCategory = FAILURE_CATEGORIES.includes(item?.failureCategory) ? item.failureCategory : 'NONE';
  // Older Module C records could label a known non-decision PASS or REJECT.
  if (identity && (overallResult === 'PASS' || overallResult === 'REJECT')) {
    const reported = [outcome, recordedIdentityOutcome, failureCategory];
    if (reported.includes('ABORTED')) {
      overallResult = 'ABORTED';
      outcome = 'ABORTED';
    } else if (reported.includes('SAME_FRAME_DISAGREEMENT')) {
      overallResult = 'UNKNOWN_RESULT';
      outcome = 'SAME_FRAME_DISAGREEMENT';
    } else if (reported.includes('SERVICE_UNAVAILABLE') || outcome === 'UPSTREAM_UNAVAILABLE') {
      overallResult = 'UNKNOWN_RESULT';
      outcome = 'UPSTREAM_UNAVAILABLE';
    } else if (reported.includes('UNKNOWN_RESULT') || outcome === 'PROTOCOL_ERROR') {
      overallResult = 'UNKNOWN_RESULT';
      if (outcome !== 'PROTOCOL_ERROR') outcome = 'UNKNOWN_RESULT';
    }
  }
  const hasComparedOutcome = COMPARED_OUTCOMES.includes(recordedIdentityOutcome);
  const submitted = item?.submitted === true;
  // Re-projection must not turn a contradictory history row into a 1:1 decision.
  const identityCompared = testType === 'C2_IDENTITY_VERIFY' && submitted && hasComparedOutcome
    && item?.identityComparisonStatus === 'RAN' && (item?.failureCategory == null || item.failureCategory === 'NONE')
    && (recordedIdentityOutcome === 'MATCH'
      ? overallResult === 'PASS' && ['PASS', 'MATCH'].includes(outcome)
      : overallResult === 'REJECT' && ['REJECT', 'NO_MATCH'].includes(outcome));
  let identityOutcome = recordedIdentityOutcome;
  if (identity) {
    if (overallResult === 'ABORTED') identityOutcome = 'ABORTED';
    else if (overallResult === 'UNKNOWN_RESULT' || overallResult === 'INTERRUPTED') {
      identityOutcome = outcome === 'UPSTREAM_UNAVAILABLE'
        || (outcome === 'UNKNOWN_RESULT' && recordedIdentityOutcome === 'SERVICE_UNAVAILABLE')
        ? 'SERVICE_UNAVAILABLE' : 'UNKNOWN_RESULT';
    } else if (!recordedIdentityOutcome || (hasComparedOutcome && !identityCompared)) identityOutcome = 'UNKNOWN_RESULT';
  }
  const sampleMode = sampleModeForCategory(sampleCategory);
  return {
    trialId: safeUuid(item?.trialId),
    number: Number.isInteger(item?.number) && item.number >= 1 ? item.number : null,
    timeUtc: safeIso(item?.timeUtc),
    module: MODULE_ALLOWLIST.has(item?.module) ? item.module : CONSOLE_MODULES.POSE_CAPTURE,
    testType,
    sampleCategory,
    diagnosticRuleVersion,
    backendGateOutcome: ['PASS', 'REJECT', 'NOT_RUN'].includes(item?.backendGateOutcome) ? item.backendGateOutcome : null,
    resultScope: RESULT_SCOPE_BY_TEST_TYPE[testType],
    fullLivenessChainCompleted: (identity || ((testType === 'A_POSE_CAPTURE' || testType === 'B1_FULL_LIVENESS')
      && overallResult === 'PASS')) && item?.fullLivenessChainCompleted === true,
    failureCategory,
    versions: validLivenessVersions(item?.versions, sampleMode) ? { ...item.versions } : null,
    identityOutcome,
    identityComparisonStatus: identity ? (identityCompared ? 'RAN' : 'NOT_RUN') : null,
    templateId: identity ? opaqueTemplateId(item?.templateId) : null,
    physicalAction: padOnly ? 'NONE' : ACTIONS.includes(item?.physicalAction) ? item.physicalAction : null,
    submitted,
    overallResult,
    outcome,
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
    passivePadDetail: projectPassivePadDetail(item?.passivePadDetail, expectedFrames),
    featureNormValidated: safeBool(item?.featureNormValidated),
    comparison,
    // Historical rows are only projected. Never infer a new-policy warning from old comparison counts.
    poseDiagnostic: summarizePoseDiagnostic(diagnosticRuleVersion, testType,
      item?.poseDiagnostic && comparison.faceCount.match === expectedFrames
        && comparison.stageClass.notCompared === 0 && comparison.directionSign.notCompared === 0
        && !['SAME_FRAME_DISAGREEMENT', 'PROTOCOL_ERROR', 'UPSTREAM_UNAVAILABLE', 'GATE_FAILED', 'LIVENESS_REJECTED'].includes(outcome)
        ? comparison : null),
    stopReason: STOP_REASON_ALLOWLIST.has(item?.stopReason) ? item.stopReason : null,
    stopSource: STOP_SOURCE_ALLOWLIST.has(item?.stopSource) ? item.stopSource : null,
    stopPhase: STOP_PHASE_ALLOWLIST.has(item?.stopPhase) ? item.stopPhase : null,
  };
}

function summarizeBucket(rows) {
  const mixedTestTypes = new Set(rows.map((row) => row.testType)).size > 1;
  const mixedSampleCategories = new Set(rows.map((row) => row.sampleCategory)).size > 1;
  const mixedDiagnosticRuleVersions = new Set(rows.map((row) => row.diagnosticRuleVersion)).size > 1;
  const ratesComparable = !mixedTestTypes && !mixedSampleCategories && !mixedDiagnosticRuleVersions;
  let submitted = 0;
  let pass = 0;
  let reject = 0;
  let gateFailed = 0;
  let sameFrameDisagreement = 0;
  let poseDiagnosticWarning = 0;
  let stageClassDisagreement = 0;
  let directionSignDisagreement = 0;
  let identityNoMatch = 0;
  let aborted = 0;
  let interrupted = 0;
  let unknownResult = 0;
  let upstreamUnavailable = 0;
  let protocolError = 0;
  let unresolvedUnknownResult = 0;
  const durations = [];
  for (const row of rows) {
    const identity = IDENTITY_TEST_TYPES.includes(row.testType);
    if (row.submitted) submitted++;
    if (row.outcome === 'SAME_FRAME_DISAGREEMENT' && (identity || row.overallResult === 'REJECT')) sameFrameDisagreement++;
    if (row.poseDiagnostic.hasWarning) {
      poseDiagnosticWarning++;
      if (row.poseDiagnostic.stageClassStatus === 'WARNING') stageClassDisagreement++;
      if (row.poseDiagnostic.directionSignStatus === 'WARNING') directionSignDisagreement++;
    }
    if (row.identityComparisonStatus === 'RAN' && row.identityOutcome === 'NO_MATCH') identityNoMatch++;
    if (row.overallResult === 'PASS') pass++;
    else if (row.overallResult === 'REJECT') {
      reject++;
      if (row.outcome === 'GATE_FAILED' || (identity && row.outcome === 'LIVENESS_REJECTED')) gateFailed++;
    } else if (row.overallResult === 'ABORTED') aborted++;
    else if (row.overallResult === 'INTERRUPTED') interrupted++;
    else {
      unknownResult++;
      if (row.outcome === 'PROTOCOL_ERROR') protocolError++;
      else if (row.outcome === 'UPSTREAM_UNAVAILABLE') upstreamUnavailable++;
      else if (row.outcome !== 'SAME_FRAME_DISAGREEMENT') unresolvedUnknownResult++;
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
    poseDiagnosticWarningCount: poseDiagnosticWarning,
    stageClassDisagreementCount: stageClassDisagreement,
    directionSignDisagreementCount: directionSignDisagreement,
    identityNoMatchCount: identityNoMatch,
    abortedCount: aborted,
    interruptedCount: interrupted,
    unknownResultCount: unknownResult,
    unresolvedUnknownResultCount: unresolvedUnknownResult,
    upstreamUnavailableCount: upstreamUnavailable,
    protocolErrorCount: protocolError,
    unconfirmedCount: unconfirmed,
    mixedTestTypes,
    mixedSampleCategories,
    mixedDiagnosticRuleVersions,
    decidedPassRate: ratesComparable && decided > 0 ? Number((pass / decided).toFixed(4)) : null,
    decidedPassDenominator: ratesComparable ? decided : null,
    overallSuccessRatio: ratesComparable && total > 0 ? Number((pass / total).toFixed(4)) : null,
    overallSuccessDenominator: ratesComparable ? total : null,
    avgTransportDurationMs,
    medianTransportDurationMs,
    durationSampleCount: durations.length,
  };
}

function summarizeIdentityStats(rows, events, mixedDiagnosticRuleVersions) {
  const enroll = rows.filter((row) => row.testType === 'C1_TEMPORARY_ENROLL');
  const verify = rows.filter((row) => row.testType === 'C2_IDENTITY_VERIFY');
  const compared = verify.filter((row) => row.identityComparisonStatus === 'RAN'
    && COMPARED_OUTCOMES.includes(row.identityOutcome));
  const count = (rows, outcome) => rows.filter((row) => row.identityOutcome === outcome).length;
  const matchCount = count(compared, 'MATCH');
  const enrollSuccessCount = count(enroll, 'ENROLL_SUCCESS');
  const enrollLivenessRejectedCount = count(enroll, 'LIVENESS_REJECTED');
  const isInterrupted = (row) => row.overallResult === 'INTERRUPTED'
    || (row.overallResult === 'UNKNOWN_RESULT' && row.stopReason === 'BRIDGE_INTERRUPTED');
  const unconfirmed = verify.filter((row) => row.overallResult === 'UNKNOWN_RESULT' && !isInterrupted(row));
  return {
    enrollTotal: enroll.length, enrollSuccessCount, enrollLivenessRejectedCount,
    enrollOtherFailCount: enroll.length - enrollSuccessCount - enrollLivenessRejectedCount,
    verifyTotal: verify.length, verifyComparedCount: compared.length,
    matchCount, noMatchCount: count(compared, 'NO_MATCH'),
    verifyMatchRate: !mixedDiagnosticRuleVersions && compared.length && new Set(verify.map((row) => row.sampleCategory)).size === 1
      ? Number((matchCount / compared.length).toFixed(4)) : null,
    verifyNotRunCount: verify.length - compared.length,
    livenessRejectedCount: count(verify, 'LIVENESS_REJECTED'), noTemplateCount: count(verify, 'NO_TEMPLATE'),
    templateExpiredCount: count(verify, 'TEMPLATE_EXPIRED'), versionMismatchCount: count(verify, 'VERSION_MISMATCH'),
    abortedCount: verify.filter((row) => row.overallResult === 'ABORTED').length,
    interruptedCount: verify.filter(isInterrupted).length,
    unknownResultCount: unconfirmed.filter((row) => row.identityOutcome !== 'SERVICE_UNAVAILABLE').length,
    serviceUnavailableCount: count(unconfirmed, 'SERVICE_UNAVAILABLE'),
    templateClearCount: events.length,
  };
}

function diagnosticBreakdown(rows, events = []) {
  const versions = new Set([...rows, ...events].map((row) => row.diagnosticRuleVersion));
  return Object.fromEntries([...versions].map((version) => {
    const group = rows.filter((row) => row.diagnosticRuleVersion === version);
    return [version, { ...summarizeBucket(group), identityStats: summarizeIdentityStats(
      group, events.filter((event) => event.diagnosticRuleVersion === version), false,
    ) }];
  }));
}

/** Compute explicit-denominator statistics without dropping failed or unconfirmed trials. */
export function computeWorkbenchStats(trials, templateEvents = []) {
  const safeTrials = Array.isArray(trials) ? trials.map(projectSanitizedTrial) : [];
  const events = projectTemplateEvents(templateEvents);
  const overall = summarizeBucket(safeTrials);
  const byAction = Object.fromEntries([...ACTIONS, 'NONE'].map((action) => [
    action,
    summarizeBucket(safeTrials.filter((row) => row.physicalAction === action)),
  ]));
  const sampleBreakdown = (rows) => Object.fromEntries(SAMPLE_CATEGORIES.map((category) => [
    category, summarizeBucket(rows.filter((row) => row.sampleCategory === category)),
  ]));
  const byTestType = Object.fromEntries(TEST_TYPES.map((testType) => {
    const rows = safeTrials.filter((row) => row.testType === testType);
    return [testType, { ...summarizeBucket(rows), bySampleCategory: sampleBreakdown(rows),
      byDiagnosticRuleVersion: diagnosticBreakdown(rows) }];
  }));
  return {
    ...overall,
    byAction,
    byTestType,
    bySampleCategory: sampleBreakdown(safeTrials),
    byDiagnosticRuleVersion: diagnosticBreakdown(safeTrials, events),
    identityStats: summarizeIdentityStats(safeTrials, events, overall.mixedDiagnosticRuleVersions),
    disclaimer: '开发调试统计仅供工程排障，不代表模型真实准确率、FAR、FRR 或正式独立评测指标。',
  };
}

function projectTemplateEvents(events) {
  return Array.isArray(events) ? events.filter((event) => event?.kind === 'TEMPLATE_CLEARED' && safeIso(event.timeUtc))
    .map((event) => ({ kind: 'TEMPLATE_CLEARED', timeUtc: safeIso(event.timeUtc),
      diagnosticRuleVersion: safeDiagnosticRule(event.diagnosticRuleVersion),
      reason: ['OPERATOR', 'SESSION_CLOSED', 'SESSION_EXPIRED', 'MAX_TRIALS_REACHED', 'SECURITY_LOCK', 'BRIDGE_SHUTDOWN'].includes(event.reason)
        ? event.reason : null })) : [];
}

function projectSessionMeta(meta) {
  const safeVersion = (v) => (
    typeof v === 'string' && /^[a-z0-9._/-]{1,64}$/iu.test(v) ? v : null
  );
  return {
    schemaVersion: safeVersion(meta?.schemaVersion),
    spec: safeVersion(meta?.spec),
    mode: Object.values(RUN_MODES).includes(meta?.mode) ? meta.mode : null,
    diagnosticRuleVersion: safeDiagnosticRule(meta?.diagnosticRuleVersion),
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
export function formatSanitizedExport(sessionMeta, trials, format, templateEvents = []) {
  const safeMeta = projectSessionMeta(sessionMeta);
  const safeTrials = Array.isArray(trials) ? trials.map(projectSanitizedTrial) : [];
  const safeEvents = projectTemplateEvents(templateEvents);
  const stats = computeWorkbenchStats(safeTrials, safeEvents);
  if (format === 'json') {
    return JSON.stringify({
      exportedAtUtc: new Date().toISOString(),
      session: safeMeta,
      stats,
      trials: safeTrials,
      templateEvents: safeEvents,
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
      'testType', 'sampleCategory', 'resultScope', 'fullLivenessChainCompleted', 'failureCategory',
      'passivePadDetail_fusionStatus', 'passivePadDetail_v1seStatus', 'passivePadDetail_v2Status',
      'passivePadDetail_v1sePassedCount', 'passivePadDetail_v2PassedCount', 'passivePadDetail_evaluatedCount',
      'identityOutcome', 'identityComparisonStatus', 'templateId', 'modelVersion', 'modelBundleVersion',
      'preprocessVersion', 'policyVersion', 'diagnosticRuleVersion', 'backendGateOutcome', 'poseDiagnosticWarning',
      'poseStageClassStatus', 'poseDirectionSignStatus', 'poseStageClassMismatchCount', 'poseDirectionSignMismatchCount',
      'eventKind', 'eventReason',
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
        row.testType, row.sampleCategory, row.resultScope, row.fullLivenessChainCompleted, row.failureCategory,
        row.passivePadDetail.fusionStatus, row.passivePadDetail.v1seStatus, row.passivePadDetail.v2Status,
        row.passivePadDetail.v1sePassedCount, row.passivePadDetail.v2PassedCount, row.passivePadDetail.evaluatedCount,
        row.identityOutcome, row.identityComparisonStatus, row.templateId, row.versions?.modelVersion,
        row.versions?.modelBundleVersion, row.versions?.preprocessVersion, row.versions?.policyVersion,
        row.diagnosticRuleVersion, row.backendGateOutcome, row.poseDiagnostic.hasWarning,
        row.poseDiagnostic.stageClassStatus, row.poseDiagnostic.directionSignStatus,
        row.poseDiagnostic.stageClassStatus === 'WARNING' ? row.comparison.stageClass.mismatch : 0,
        row.poseDiagnostic.directionSignStatus === 'WARNING' ? row.comparison.directionSign.mismatch : 0, null, null,
      ].map(csvCell).join(','));
    }
    for (const event of safeEvents) {
      lines.push(header.map((key) => csvCell(({ timeUtc: event.timeUtc, mode: safeMeta.mode,
        module: CONSOLE_MODULES.ENROLL_VERIFY, diagnosticRuleVersion: event.diagnosticRuleVersion,
        eventKind: event.kind, eventReason: event.reason })[key])).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
  throw new Error('INVALID_EXPORT_FORMAT');
}
