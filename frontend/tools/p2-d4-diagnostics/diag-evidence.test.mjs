import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createCalibrationRun, createExploratoryRun, summarizeCalibrationTrial, summarizeExploratoryTrial } from './diag-evidence.mjs';
import { imageYawForSyntheticAction, toImageAxisObservation } from './diag-direction.mjs';
import { startDiagnosticsBridge } from './diag-bridge-server.mjs';
import {
  CONSOLE_MODULES, DIAGNOSTIC_RULE_POSE, DIAGNOSTIC_RULE_STRICT, EXPECTED_VERSIONS, LEGACY_DIAGNOSTIC_RULE,
  RESULT_SCOPE_BY_TEST_TYPE, computeWorkbenchStats, formatSanitizedExport,
} from './diag-stats.mjs';

const page = randomUUID();
async function start(run, action) {
  await run.attach(page);
  await run.startCapture(page, action);
  return run.begin(page, run.pendingCapture(page), action);
}

function passingReceipt() {
  return { overallStatus: 'PASS', publicErrorCode: null,
    gates: { quality: { status: 'PASS', totalFrameCount: 6, validFrameCount: 6 }, directionAndAction: { status: 'PASS' },
      continuity: { status: 'PASS' }, passivePad: { status: 'PASS' }, alignmentAndEmbedding: { status: 'PASS' } },
    sameFrameComparison: { frames: Array.from({ length: 6 }, (_, frameIndex) => ({ frameIndex,
      clientFaceCount: 1, serviceFaceCount: 1, faceCountMatches: true, stageClassMatches: true, directionSignMatches: true })) },
  };
}

const A = 'A_POSE_CAPTURE', B1 = 'B1_FULL_LIVENESS', B2 = 'B2_PASSIVE_PAD_ONLY', B3 = 'B3_ACTIVE_CONTINUITY';
const C1 = 'C1_TEMPORARY_ENROLL', C2 = 'C2_IDENTITY_VERIFY';
function scopedReceipt(testType, diagnosticRuleVersion = DIAGNOSTIC_RULE_POSE, identityOutcome = 'MATCH') {
  const receipt = passingReceipt();
  Object.assign(receipt.gates.directionAndAction, { reverseTurnDetected: false, actionTripletPassed: true });
  Object.assign(receipt.gates.continuity, { embeddingContinuityPassed: true, geometryContinuityPassed: true });
  Object.assign(receipt.gates.alignmentAndEmbedding, { embeddingGenerated: true, unitNormValid: true });
  Object.assign(receipt.gates.passivePad, { allEligiblePassed: true, evaluatedCount: 6, passedCount: 6,
    fusion: { status: 'PASS', evaluatedCount: 6, passedCount: 6 } });
  const inapplicable = B2 === testType ? ['directionAndAction', 'continuity', 'alignmentAndEmbedding']
    : B3 === testType ? ['passivePad', 'alignmentAndEmbedding'] : [];
  for (const key of inapplicable) receipt.gates[key] = { status: 'NOT_RUN', notApplicable: true };
  if (B2 === testType) {
    receipt.gates.quality.totalFrameCount = receipt.gates.quality.validFrameCount = 3;
    receipt.sameFrameComparison.frames.length = 3;
  }
  const isIdentity = [C1, C2].includes(testType);
  return {
    ...receipt, diagnosticRuleVersion, testType, resultScope: RESULT_SCOPE_BY_TEST_TYPE[testType],
    fullAuthEligible: false, notProductionAuth: true, fullLivenessChainCompleted: isIdentity || testType === B1,
    failureCategory: 'NONE', sampleMode: 'SYNTHETIC_FIXTURE', versions: EXPECTED_VERSIONS.SYNTHETIC_FIXTURE,
    ...(isIdentity ? {
      identityOutcome: testType === C1 ? 'ENROLL_SUCCESS' : identityOutcome,
      identityComparisonStatus: testType === C1 ? 'NOT_RUN' : 'RAN', templateId: '1'.repeat(32),
    } : {}),
  };
}

function summarizeScope(testType, receipt, diagnosticRuleVersion = DIAGNOSTIC_RULE_POSE) {
  return summarizeExploratoryTrial({ trialId: randomUUID(), number: 1, testType, action: testType === B2 ? 'NONE' : 'TURN_LEFT',
    module: testType === A ? CONSOLE_MODULES.POSE_CAPTURE : [C1, C2].includes(testType) ? CONSOLE_MODULES.ENROLL_VERIFY : CONSOLE_MODULES.LIVENESS,
    diagnosticRuleVersion, httpStatus: 200, receipt });
}

test('P2-F-R03: a genuine pose disagreement remains an independent warning in B1/B3/C1/C2', () => {
  for (const [testType, identityOutcome] of [[B1], [B3], [C1], [C2, 'MATCH'], [C2, 'NO_MATCH']]) {
    for (const field of ['stageClassMatches', 'directionSignMatches']) {
      const receipt = scopedReceipt(testType, DIAGNOSTIC_RULE_POSE, identityOutcome);
      receipt.sameFrameComparison.frames[2][field] = false;
      const result = summarizeScope(testType, receipt);
      assert.equal(result.overallResult, identityOutcome === 'NO_MATCH' ? 'REJECT' : 'PASS');
      assert.equal(result.backendGateOutcome, 'PASS');
      assert.equal(result.fullLivenessChainCompleted, testType !== B3);
      assert.equal(result.failureCategory, 'NONE');
      assert.equal(result.poseDiagnostic.hasWarning, true);
      assert.equal(result.poseDiagnostic.stageClassStatus, field === 'stageClassMatches' ? 'WARNING' : 'MATCH');
      assert.equal(result.poseDiagnostic.directionSignStatus, field === 'directionSignMatches' ? 'WARNING' : 'MATCH');
      if (testType === C1) assert.equal(result.identityOutcome, 'ENROLL_SUCCESS');
      if (testType === C2) {
        assert.equal(result.identityComparisonStatus, 'RAN');
        assert.equal(result.identityOutcome, identityOutcome);
        if (identityOutcome === 'NO_MATCH') assert.equal(result.outcome, 'NO_MATCH');
      }
    }
  }
});

test('P2-F-R03: A and strict mode still block pose disagreement; B2 still compares only face counts', () => {
  for (const [type, version, expectedOutcome] of [[A, DIAGNOSTIC_RULE_POSE, 'SAME_FRAME_DISAGREEMENT'],
    [B1, DIAGNOSTIC_RULE_STRICT, 'SAME_FRAME_DISAGREEMENT'], [B3, DIAGNOSTIC_RULE_STRICT, 'SAME_FRAME_DISAGREEMENT'],
    [B2, DIAGNOSTIC_RULE_POSE, 'PASS']]) {
    const receipt = scopedReceipt(type, version);
    receipt.sameFrameComparison.frames[1].directionSignMatches = false;
    const result = summarizeScope(type, receipt, version);
    assert.equal(result.outcome, expectedOutcome);
    assert.equal(result.backendGateOutcome, 'PASS');
    assert.equal(result.poseDiagnostic.hasWarning, false);
  }
  const faceMismatch = scopedReceipt(B1);
  Object.assign(faceMismatch.sameFrameComparison.frames[0], { clientFaceCount: 0, faceCountMatches: false });
  assert.equal(summarizeScope(B1, faceMismatch).outcome, 'SAME_FRAME_DISAGREEMENT');
  const strictIdentity = scopedReceipt(C2, DIAGNOSTIC_RULE_STRICT);
  Object.assign(strictIdentity, { templateId: null, identityComparisonStatus: 'NOT_RUN', identityOutcome: 'UNKNOWN_RESULT',
    failureCategory: 'SAME_FRAME_DISAGREEMENT' });
  strictIdentity.sameFrameComparison.frames[1].directionSignMatches = false;
  assert.equal(summarizeScope(C2, strictIdentity, DIAGNOSTIC_RULE_STRICT).outcome, 'SAME_FRAME_DISAGREEMENT');
  assert.equal(summarizeScope(A, { ...passingReceipt(), sameFrameComparison: null }).outcome, 'SAME_FRAME_DISAGREEMENT');
});

test('P2-F-R03: incomplete or forged decisions are protocol errors, never pose warnings or comparisons', () => {
  const mutations = [
    (r) => { delete r.diagnosticRuleVersion; }, (r) => { r.diagnosticRuleVersion = DIAGNOSTIC_RULE_STRICT; },
    (r) => { r.sameFrameComparison.frames.pop(); }, (r) => { r.sameFrameComparison.frames[1].frameIndex = 0; },
    (r) => { r.sameFrameComparison.frames[0].stageClassMatches = null; },
    (r) => { r.sameFrameComparison.frames[0].directionSignMatches = null; },
    (r) => { r.sameFrameComparison.frames[0].faceCountMatches = 1; },
    (r) => { r.gates.quality.totalFrameCount = 5; }, (r) => { r.identityOutcome = 'FABRICATED'; },
    (r) => { r.sameFrameComparison.frames[0].serviceFaceCount = 2; },
    (r) => { r.publicErrorCode = 'LIVENESS_FAILED'; },
    (r) => { r.gates.quality.validFrameCount = 0; }, (r) => { r.gates.directionAndAction.reverseTurnDetected = true; },
    (r) => { r.gates.continuity.geometryContinuityPassed = false; }, (r) => { r.gates.passivePad.fusion.passedCount = 0; },
  ];
  for (const change of mutations) {
    const receipt = scopedReceipt(C2);
    change(receipt);
    const result = summarizeScope(C2, receipt);
    assert.equal(result.overallResult, 'UNKNOWN_RESULT');
    assert.equal(result.outcome, 'PROTOCOL_ERROR');
    assert.equal(result.identityComparisonStatus, 'NOT_RUN');
    assert.equal(result.poseDiagnostic.hasWarning, false);
  }
  for (const type of [B1, B3]) {
    const receipt = scopedReceipt(type);
    delete receipt.sameFrameComparison.frames[0].directionSignMatches;
    assert.equal(summarizeScope(type, receipt).outcome, 'PROTOCOL_ERROR');
    const fabricatedFaceCount = scopedReceipt(type);
    fabricatedFaceCount.sameFrameComparison.frames[0].serviceFaceCount = 2;
    assert.equal(summarizeScope(type, fabricatedFaceCount).outcome, 'PROTOCOL_ERROR');
    const contradictory = scopedReceipt(type);
    if (type === B1) contradictory.publicErrorCode = 'LIVENESS_FAILED';
    else delete contradictory.gates.passivePad.notApplicable;
    assert.equal(summarizeScope(type, contradictory).outcome, 'PROTOCOL_ERROR');
  }
});

test('P2-F-R03: evidence is versioned; mixed rule rates are suppressed and legacy outcomes are not rejudged', async () => {
  const ledger = [];
  const run = createExploratoryRun(async row => ledger.push(row), { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE });
  const trial = await run.startTrial(page, 'TURN_LEFT', CONSOLE_MODULES.ENROLL_VERIFY, C2);
  await run.beginSubmit(page, trial, 'TURN_LEFT', C2);
  const receipt = scopedReceipt(C2, DIAGNOSTIC_RULE_POSE, 'NO_MATCH');
  receipt.sameFrameComparison.frames[0].stageClassMatches = false;
  const result = await run.completeTrial(trial, 200, receipt);
  await run.closeSession(page);
  assert.equal(run.meta.diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);
  assert.equal(result.identityOutcome, 'NO_MATCH');
  assert.deepEqual(ledger.map((row) => [row.kind, row.diagnosticRuleVersion]),
    ['CAPTURE_STARTED', 'TRIAL_STARTED', 'TRIAL', 'SESSION_CLOSED'].map((kind) => [kind, DIAGNOSTIC_RULE_POSE]));
  const legacy = Object.freeze({ testType: C2, overallResult: 'REJECT', outcome: 'SAME_FRAME_DISAGREEMENT', submitted: true });
  const match = summarizeScope(C2, scopedReceipt(C2, DIAGNOSTIC_RULE_STRICT), DIAGNOSTIC_RULE_STRICT);
  const malformed = summarizeScope(C2, { ...receipt, diagnosticRuleVersion: null });
  const unresolved = { ...malformed, outcome: 'UNKNOWN_RESULT' };
  const trials = [legacy, result, match, malformed, unresolved];
  const stats = computeWorkbenchStats(trials);
  assert.equal(stats.decidedPassRate, null);
  assert.equal(stats.overallSuccessRatio, null);
  assert.equal(stats.identityStats.verifyMatchRate, null);
  assert.equal(stats.mixedDiagnosticRuleVersions, true);
  assert.equal(stats.poseDiagnosticWarningCount, 1);
  assert.equal(stats.stageClassDisagreementCount, 1);
  assert.equal(stats.directionSignDisagreementCount, 0);
  assert.equal(stats.sameFrameDisagreementCount, 1);
  assert.equal(stats.gateFailedCount, 0);
  assert.equal(stats.protocolErrorCount, 1);
  assert.equal(stats.identityNoMatchCount, 1);
  assert.equal(stats.unresolvedUnknownResultCount, 1);
  assert.equal(stats.byDiagnosticRuleVersion[DIAGNOSTIC_RULE_POSE].identityStats.verifyMatchRate, 0);
  assert.equal(stats.byDiagnosticRuleVersion[DIAGNOSTIC_RULE_STRICT].identityStats.verifyMatchRate, 1);
  assert.equal(stats.byDiagnosticRuleVersion[LEGACY_DIAGNOSTIC_RULE].sameFrameDisagreementCount, 1);
  const exported = JSON.parse(formatSanitizedExport(run.meta, trials, 'json'));
  assert.equal(exported.trials[0].diagnosticRuleVersion, LEGACY_DIAGNOSTIC_RULE);
  assert.equal(exported.trials[0].outcome, legacy.outcome);
  assert.equal('diagnosticRuleVersion' in legacy, false);
  const csv = formatSanitizedExport(run.meta, trials, 'csv');
  assert.match(csv, /diagnosticRuleVersion,backendGateOutcome,poseDiagnosticWarning/u);
  assert.match(csv, /p2-f-r03-pose-diagnostic-v1,PASS,true,WARNING,MATCH,1,0/u);
  assert.doesNotMatch(JSON.stringify(exported), /clientFaceCount|directionSignMatches|similarity|rawPose/u);
});

test('physical left is image right without changing original observations', () => {
  assert.equal(imageYawForSyntheticAction('TURN_LEFT'), 45);
  assert.equal(imageYawForSyntheticAction('TURN_RIGHT'), -45);
  const observed = { rawPose: { yaw: -24, pitch: 2, roll: 0 } };
  assert.deepEqual(toImageAxisObservation(observed), { rawPose: { yaw: 24, pitch: 2, roll: 0 } });
  assert.equal(observed.rawPose.yaw, -24);
});

test('whitelist excludes nested biometric data and unknown strings', () => {
  const input = passingReceipt();
  input.publicErrorCode = 'test-secret';
  input.gates.directionAndAction.yawRatioMin = -0.34;
  Object.assign(input.sameFrameComparison.frames[0], { bbox: [0, 0, 1, 1], embedding: Array(128).fill(1), token: 'test-secret' });
  input.image = '/9j/';
  const row = summarizeCalibrationTrial('TURN_LEFT', 1, 200, input, 120.1);
  assert.equal(row.outcome, 'PASS');
  assert.equal(row.transportDurationMs, 120);
  assert.deepEqual(row.comparison.directionSign, { match: 6, mismatch: 0, notCompared: 0 });
  assert.doesNotMatch(JSON.stringify(row), /test-secret|bbox|embedding|token|yawRatio|\/9j\//u);
});

test('only an entirely passing left trial unlocks right, and a third is blocked', async () => {
  const ledger = [];
  const run = createCalibrationRun(async row => ledger.push(row));
  await assert.rejects(start(run, 'TURN_RIGHT'), /D4_CALIBRATION_WRONG_ACTION/u);
  const left = await start(run, 'TURN_LEFT');
  await assert.rejects(start(run, 'TURN_LEFT'), /D4_CALIBRATION_STOPPED/u);
  await run.complete(left, 200, passingReceipt(), 7);
  assert.equal(run.view().nextAction, 'TURN_RIGHT');
  const right = await start(run, 'TURN_RIGHT');
  await run.complete(right, 200, passingReceipt(), 8);
  await assert.rejects(start(run, 'TURN_RIGHT'), /D4_CALIBRATION_STOPPED/u);
  assert.equal(run.view().stopped, 'COMPLETED');
  assert.deepEqual(ledger.map(r => [r.kind, r.number, r.physicalAction]), [
    ['CAPTURE_STARTED', 1, 'TURN_LEFT'], ['TRIAL_STARTED', 1, 'TURN_LEFT'], ['TRIAL', 1, 'TURN_LEFT'],
    ['CAPTURE_STARTED', 2, 'TURN_RIGHT'], ['TRIAL_STARTED', 2, 'TURN_RIGHT'], ['TRIAL', 2, 'TURN_RIGHT'],
  ]);
});

for (const [label, change, expected] of [
  ['a gate fails', r => { r.gates.passivePad.status = 'FAIL'; }, 'GATE_FAILED'],
  ['the receipt is incomplete', r => { r.sameFrameComparison.frames.pop(); }, 'SAME_FRAME_DISAGREEMENT'],
  ['direction disagrees', r => { r.sameFrameComparison.frames[2].directionSignMatches = false; }, 'SAME_FRAME_DISAGREEMENT'],
]) {
  test(`hard stop if ${label}`, async () => {
    const run = createCalibrationRun(async () => {});
    const left = await start(run, 'TURN_LEFT');
    const r = passingReceipt();
    change(r);
    const row = await run.complete(left, 200, r, 4);
    assert.equal(row.outcome, expected);
    assert.equal(run.view().stopped, expected);
    await assert.rejects(start(run, 'TURN_RIGHT'), /D4_CALIBRATION_STOPPED/u);
  });
}

for (const [reason, source] of [
  ['CLIENT_AUTO_DIRECTION_CONTRADICTION', 'CLIENT_AUTOMATIC'],
  ['OPERATOR_DIRECTION_MISMATCH', 'OPERATOR'],
]) {
  test(`direction stop is attributed to ${source} without inventing a right submission`, async () => {
    const ledger = [];
    const run = createCalibrationRun(async row => ledger.push(row));
    const left = await start(run, 'TURN_LEFT');
    await run.complete(left, 200, passingReceipt(), 7);
    await run.stop(page, reason, 'TURN');
    assert.deepEqual({ ...ledger.at(-1), timeUtc: undefined }, {
      kind: 'STOPPED', timeUtc: undefined, source, reason, phase: 'TURN', expectedAction: 'TURN_RIGHT', submissionsStarted: 1,
    });
    await assert.rejects(start(run, 'TURN_RIGHT'), /D4_CALIBRATION_STOPPED/u);
  });
}

test('stop route cannot persist arbitrary reason or phase strings', async () => {
  const ledger = [];
  const run = createCalibrationRun(async row => ledger.push(row));
  await run.attach(page);
  await assert.rejects(async () => run.stop(page, 'DIRECTION_CONTRADICTION', 'TURN'), /INVALID_REQUEST/u);
  await assert.rejects(async () => run.stop(page, 'OPERATOR_STOPPED', 'UNREVIEWED_VALUE'), /INVALID_REQUEST/u);
  assert.deepEqual(ledger, []);
  assert.equal(run.view().nextAction, 'TURN_LEFT');
});

test('evidence write failure stops before an upstream trial can be authorized', async () => {
  const run = createCalibrationRun(async () => { throw new Error('disk full'); });
  await assert.rejects(start(run, 'TURN_LEFT'), /D4_EVIDENCE_WRITE_FAILED/u);
  assert.equal(run.view().stopped, 'EVIDENCE_WRITE_FAILED');
});

async function withCameraBridge(check) {
  const root = await mkdtemp(join(tmpdir(), 'p2-d4-synth-evidence-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const requests = [];
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* synthetic fixture, never retain request bytes */ }
    requests.push(req.url);
    const reply = req.url === '/diag/v1/health' ? {
      status: 'UP', mode: 'ISOLATED_MODELS', diagnosticRuleVersion: DIAGNOSTIC_RULE_STRICT,
    } : passingReceipt();
    if (reply.gates) reply.gates.directionAndAction.yawRatioMin = -0.317;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  let bridge;
  try {
    await new Promise((done, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', done); });
    bridge = await startDiagnosticsBridge({ allowCamera: true, port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`, token: randomBytes(32).toString('base64url') });
    const config = async () => (await fetch(bridge.origin + '/bridge/config')).json();
    const control = (operation, owner, headers = {}) => fetch(`${bridge.origin}/bridge/calibration/${operation}`, {
      method: 'POST', headers: { Origin: bridge.origin, 'X-D4-Page': owner, ...headers },
    });
    const { evidenceId } = await config();
    const send = (action, count = 6) => {
      const body = new FormData();
      body.append('expectedAction', action);
      body.append('clientSummary', '[]');
      for (let i = 0; i < count; i++) body.append('frames', new Blob([Uint8Array.of(255, 216, 217)], { type: 'image/jpeg' }), 'synthetic.jpg');
      return fetch(bridge.origin + '/bridge/diag/analyze', { method: 'POST', headers: { Origin: bridge.origin, 'X-D4-Page': page }, body });
    };
    await check({ bridge, config, control, send, requests, async ledger() {
      const raw = await readFile(join(root, 'yixun', 'p2-d4-evidence', evidenceId), 'utf8');
      assert.doesNotMatch(raw, /yawRatio|synthetic\.jpg|\[-|rawPose|frameIndex/u);
      return raw.trim().split('\n').map(value => JSON.parse(value));
    } });
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await bridge?.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
}

test('camera Bridge preserves a filtered receipt on disk and refuses wrong-order, wrong-count and extra HTTP submissions', async () => {
  await withCameraBridge(async ({ config, control, send, requests, ledger }) => {
    assert.equal((await control('page', page)).status, 200);
    assert.equal((await send('TURN_LEFT')).status, 409);
    assert.equal((await control('start', page, { 'X-D4-Action': 'TURN_RIGHT' })).status, 409);
    const reserved = (await (await control('start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).calibration;
    assert.equal(reserved.captureInProgress, true);
    assert.equal(reserved.nextAction, null);
    assert.equal(reserved.submissionsStarted, 0);
    assert.equal((await send('TURN_RIGHT')).status, 409);
    assert.equal((await send('TURN_LEFT', 5)).status, 400);
    assert.equal(requests.length, 0);
    assert.equal((await send('TURN_LEFT')).status, 200);
    assert.equal((await config()).calibration.nextAction, 'TURN_RIGHT');
    assert.equal((await control('start', page, { 'X-D4-Action': 'TURN_RIGHT' })).status, 200);
    assert.equal((await send('TURN_RIGHT')).status, 200);
    assert.equal((await send('TURN_RIGHT')).status, 409);
    assert.equal(requests.length, 2);
    const rows = await ledger();
    assert.deepEqual(rows.map(event => event.kind), ['SESSION_OPENED', 'CAPTURE_STARTED', 'TRIAL_STARTED', 'TRIAL', 'CAPTURE_STARTED', 'TRIAL_STARTED', 'TRIAL']);
    assert.deepEqual(rows.filter(event => event.kind === 'TRIAL').map(event => event.outcome), ['PASS', 'PASS']);
  });
});

test('reloading after a lost stop never reopens a captured round', async () => {
  await withCameraBridge(async ({ config, control, send, requests, ledger }) => {
    assert.equal((await control('page', page)).status, 200);
    assert.equal((await control('start', page, { 'X-D4-Action': 'TURN_LEFT' })).status, 200);
    const replacement = randomUUID(); // No stop request from the previous document reached the Bridge.
    assert.equal((await config()).calibration.nextAction, null);
    assert.equal((await (await control('page', replacement)).json()).calibration.stopped, 'BRIDGE_INTERRUPTED');
    assert.equal((await control('start', replacement, { 'X-D4-Action': 'TURN_LEFT' })).status, 409);
    assert.equal((await send('TURN_LEFT')).status, 409);
    assert.deepEqual(requests, []);
    const rows = await ledger();
    assert.deepEqual(rows.map(row => row.kind), ['SESSION_OPENED', 'CAPTURE_STARTED', 'STOPPED']);
    assert.equal(rows.at(-1).submissionsStarted, 0);
    assert.equal(rows.at(-1).phase, 'CAPTURE');
    assert(!JSON.stringify(rows).includes(page));
  });
});

test('an interrupted HTTP upload hard stops the reserved capture without reaching inference', async () => {
  await withCameraBridge(async ({ bridge, config, control, send, requests }) => {
    assert.equal((await control('page', page)).status, 200);
    assert.equal((await control('start', page, { 'X-D4-Action': 'TURN_LEFT' })).status, 200);
    await new Promise((resolve, reject) => {
      const upload = request(`${bridge.origin}/bridge/diag/analyze`, { method: 'POST', headers: {
        Origin: bridge.origin, 'X-D4-Page': page, 'Content-Type': 'multipart/form-data; boundary=synthetic-boundary',
        'Content-Length': 4096, Expect: '100-continue',
      } });
      upload.on('error', error => error.code === 'ECONNRESET' ? resolve() : reject(error));
      upload.on('continue', () => upload.write('--synthetic-boundary\r\n', () => upload.destroy()));
      upload.flushHeaders();
    });
    const deadline = Date.now() + 2000;
    let plan;
    do { plan = (await config()).calibration; } while (!plan.stopped && Date.now() < deadline);
    assert.equal(plan.stopped, 'BRIDGE_INTERRUPTED');
    assert.equal(plan.nextAction, null);
    assert.equal((await send('TURN_LEFT')).status, 409);
    assert.deepEqual(requests, []);
  });
});

test('a late result or another stop cannot supersede a stop during analysis', async () => {
  const run = createCalibrationRun(async () => {});
  const left = await start(run, 'TURN_LEFT');
  await run.attach(randomUUID());
  await run.complete(left, 200, passingReceipt(), 7);
  await run.stop(page, 'CLIENT_INTERRUPTED', 'SUBMIT');
  assert.equal(run.view().stopped, 'BRIDGE_INTERRUPTED');
  assert.equal(run.view().nextAction, null);
});

test('a replacement page cannot take over between a passing left trial and the right capture', async () => {
  const run = createCalibrationRun(async () => {});
  const left = await start(run, 'TURN_LEFT');
  await run.complete(left, 200, passingReceipt(), 7);
  assert.equal(run.view().nextAction, 'TURN_RIGHT');
  const replacement = randomUUID();
  await run.attach(replacement);
  await assert.rejects(run.startCapture(replacement, 'TURN_RIGHT'), /D4_CALIBRATION_STOPPED/u);
  assert.equal(run.view().submissionsStarted, 1);
  assert.equal(run.view().nextAction, null);
});
