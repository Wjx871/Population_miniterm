import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  CALIBRATION_SPEC,
  EXPLORATORY_SPEC,
  RUN_MODES,
  createExploratoryRun,
  normalizeRunMode,
  summarizeExploratoryTrial,
} from './diag-evidence.mjs';
import { DIAGNOSTIC_RULE_POSE, DIAGNOSTIC_RULE_STRICT, EXPECTED_VERSIONS, computeWorkbenchStats,
  formatSanitizedExport } from './diag-stats.mjs';
import { startDiagnosticsBridge } from './diag-bridge-server.mjs';
import { formatDiagnosticFailure } from './diag-ui.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const V2_RECEIPT_PATH = join(REPO_ROOT, 'doc', 'course', 'face-auth', 'evidence', 'p2-d4-v2-sanitized-receipt.jsonl');
const V2_RECEIPT_SHA256 = '48d1a94e14a40bf8825d9b3e7a7600da2671bf04bc705be8e350635a7b42bb93';

function makeReceipt({ pass = true, errorCode = null, directionMatch = true } = {}) {
  return {
    overallStatus: pass ? 'PASS' : 'REJECT',
    publicErrorCode: pass ? null : (errorCode ?? 'LIVENESS_FAILED'),
    gates: {
      quality: { status: 'PASS', totalFrameCount: 6, validFrameCount: 6 },
      directionAndAction: {
        status: pass ? 'PASS' : 'FAIL',
        reverseTurnDetected: !pass,
        actionTripletPassed: pass,
      },
      continuity: { status: pass ? 'PASS' : 'NOT_RUN', geometryContinuityPassed: pass, embeddingContinuityPassed: pass },
      passivePad: { status: pass ? 'PASS' : 'NOT_RUN', evaluatedCount: pass ? 6 : 0, passedCount: pass ? 6 : 0 },
      alignmentAndEmbedding: { status: pass ? 'PASS' : 'NOT_RUN', unitNormValid: pass },
    },
    sameFrameComparison: {
      frames: Array.from({ length: 6 }, (_, frameIndex) => ({
        frameIndex,
        clientFaceCount: 1,
        serviceFaceCount: 1,
        faceCountMatches: true,
        stageClassMatches: pass,
        directionSignMatches: directionMatch,
      })),
    },
  };
}

const B1 = 'B1_FULL_LIVENESS';
const B2 = 'B2_PASSIVE_PAD_ONLY';
const B3 = 'B3_ACTIVE_CONTINUITY';
const B_SCOPES = { [B1]: 'FULL_LIVENESS_DIAGNOSTIC', [B2]: 'PAD_ONLY_DIAGNOSTIC', [B3]: 'ACTIVE_CONTINUITY_ONLY_DIAGNOSTIC' };

function makeBReceipt(testType, options) {
  const receipt = makeReceipt(options);
  const padOnly = testType === B2;
  const frameCount = padOnly ? 3 : 6;
  const activeOnly = testType === B3;
  const notApplicable = { status: 'NOT_RUN', notApplicable: true };
  receipt.gates.quality = { status: 'PASS', totalFrameCount: frameCount, validFrameCount: frameCount };
  receipt.gates.passivePad = activeOnly ? notApplicable : {
    status: 'PASS', passedCount: frameCount, evaluatedCount: frameCount,
    fusion: { status: 'PASS', passedCount: frameCount, evaluatedCount: frameCount },
    minifasnetV1se: { status: 'PASS', passedCount: frameCount, evaluatedCount: frameCount },
    minifasnetV2: { status: 'NOT_OBSERVABLE', passedCount: null, evaluatedCount: null },
  };
  if (padOnly || activeOnly) receipt.gates.alignmentAndEmbedding = notApplicable;
  if (padOnly) {
    receipt.gates.directionAndAction = notApplicable;
    receipt.gates.continuity = notApplicable;
    receipt.sameFrameComparison.frames = receipt.sameFrameComparison.frames.slice(0, 3);
  }
  return {
    ...receipt,
    testType,
    resultScope: B_SCOPES[testType],
    fullLivenessChainCompleted: testType === B1 && receipt.overallStatus === 'PASS',
    fullAuthEligible: false,
    notProductionAuth: true,
    failureCategory: receipt.overallStatus === 'PASS' ? 'NONE' : 'ACTION_NOT_COMPLETED',
    sampleMode: 'SYNTHETIC_FIXTURE',
    diagnosticRuleVersion: DIAGNOSTIC_RULE_STRICT,
    versions: { ...EXPECTED_VERSIONS.SYNTHETIC_FIXTURE },
  };
}

const C1 = 'C1_TEMPORARY_ENROLL';
const C2 = 'C2_IDENTITY_VERIFY';
const IDENTITY_UPSTREAM = '/diag/v1/identity/template';
const IDENTITY_BRIDGE = '/bridge/diag/identity/template';
const TEMPLATE_ID = '0123456789abcdef0123456789abcdef';
const C_SCOPES = { [C1]: 'TEMPORARY_ENROLL_DIAGNOSTIC', [C2]: 'IDENTITY_VERIFY_1TO1_DIAGNOSTIC' };

function activeTemplate() {
  return {
    status: 'TEMPLATE_ACTIVE', templateId: TEMPLATE_ID, sampleMode: 'SYNTHETIC_FIXTURE',
    createdAtUtc: new Date().toISOString(), expiresAtUtc: new Date(Date.now() + 120_000).toISOString(),
    remainingTtlSec: 120, versions: { ...EXPECTED_VERSIONS.SYNTHETIC_FIXTURE },
  };
}

function makeCReceipt(type, outcome) {
  const compared = ['MATCH', 'NO_MATCH'].includes(outcome);
  const gatesPassed = compared || outcome === 'ENROLL_SUCCESS';
  const livenessRejected = outcome === 'LIVENESS_REJECTED';
  const receipt = makeReceipt({ pass: gatesPassed });
  if (!gatesPassed && !livenessRejected) {
    for (const key of Object.keys(receipt.gates)) receipt.gates[key] = { status: 'NOT_RUN' };
    receipt.sameFrameComparison.frames = [];
    receipt.publicErrorCode = null;
  }
  return {
    ...receipt,
    testType: type,
    resultScope: C_SCOPES[type],
    fullAuthEligible: false,
    notProductionAuth: true,
    fullLivenessChainCompleted: gatesPassed,
    failureCategory: gatesPassed ? 'NONE' : livenessRejected ? 'REVERSE_TURN' : outcome,
    diagnosticRuleVersion: DIAGNOSTIC_RULE_STRICT,
    versions: { ...EXPECTED_VERSIONS.SYNTHETIC_FIXTURE },
    sampleMode: 'SYNTHETIC_FIXTURE',
    identityOutcome: outcome,
    identityComparisonStatus: compared ? 'RAN' : 'NOT_RUN',
    templateId: gatesPassed ? TEMPLATE_ID : null,
    template: outcome === 'ENROLL_SUCCESS' ? activeTemplate() : null,
  };
}

function cStartHeaders(type, action = 'TURN_LEFT', sampleCategory = 'SYNTHETIC_FIXTURE') {
  return {
    'X-D4-Module': 'C_ENROLL_VERIFY', 'X-D4-Test-Type': type,
    'X-D4-Action': action, 'X-D4-Sample-Category': sampleCategory,
  };
}

function identityControl(bridge, page, operation, requestOptions = {}) {
  const method = operation === 'status' ? 'GET' : 'POST';
  return fetch(`${bridge.origin}${IDENTITY_BRIDGE}/${operation}${requestOptions.query ?? ''}`, {
    ...requestOptions, method,
    headers: { Origin: bridge.origin, 'X-D4-Page': page, ...requestOptions.headers },
  });
}

function identitySubmit(bridge, page, trial, {
  operation = trial.testType === C1 ? 'enroll' : 'verify', action = trial.action, replace, frameCount = 6,
  summary = Array.from({ length: frameCount }, (_, frameIndex) => ({ frameIndex, faceCount: 1 })),
  extra = {}, query = '',
} = {}) {
  const headers = { Origin: bridge.origin, 'X-D4-Page': page, 'X-D4-Trial-Id': trial.trialId };
  if (replace !== undefined) headers['X-D4-Replace-Existing'] = replace;
  const body = makeUploadBody(action, frameCount, { summary });
  for (const [key, value] of Object.entries(extra)) body.append(key, value);
  return fetch(`${bridge.origin}${IDENTITY_BRIDGE}/${operation}${query}`, { method: 'POST', body, headers });
}

function makeUploadBody(action, frameCount = 6, { testType = null, summary = null } = {}) {
  const body = new FormData();
  body.append('expectedAction', action);
  if (testType) body.append('testType', testType);
  body.append('clientSummary', JSON.stringify(summary ?? (testType
    ? Array.from({ length: frameCount }, (_, frameIndex) => ({ frameIndex, faceCount: 1 })) : [])));
  for (let i = 0; i < frameCount; i++) {
    body.append('frames', new Blob([Uint8Array.of(255, 216, 255, 217)], { type: 'image/jpeg' }), `frame-00${i}.jpg`);
  }
  return body;
}

function opsSession(bridge, page, action, payload, headers = {}) {
  return fetch(`${bridge.origin}/bridge/workbench/session/${action}`, {
    method: 'POST',
    headers: { Origin: bridge.origin, 'X-D4-Page': page, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

function sendShutdown(pipeName) {
  const pipe = createConnection(`\\\\.\\pipe\\${pipeName}`);
  const receipt = new Promise((resolve, reject) => {
    let raw = '';
    pipe.on('error', reject);
    pipe.on('data', (chunk) => { raw += chunk; });
    pipe.on('end', () => {
      try { resolve({ raw, result: JSON.parse(raw) }); } catch (error) { reject(error); }
    });
    pipe.on('close', () => reject(new Error('D4_TEST_PIPE_CLOSED_BEFORE_RECEIPT')));
    pipe.on('connect', () => pipe.write('{"action":"SHUTDOWN"}\n'));
  });
  // Cleanup still waits for the receipt promise when a preceding assertion fails.
  receipt.catch(() => {});
  return { pipe, receipt };
}

async function withExploratoryBridge({ responder, options = {}, healthStatus = () => 200, healthHeaders = {},
  healthRuleVersion = () => options.diagnosticRuleVersion ?? DIAGNOSTIC_RULE_STRICT,
  observeRequest, observeConnection,
}, check) {
  const root = await mkdtemp(join(tmpdir(), 'p2-d4-exploratory-test-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const requests = [];
  const token = randomBytes(32).toString('base64url');
  const upstream = createServer(async (req, res) => {
    observeRequest?.(req);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    requests.push({ method: req.method, url: req.url, bytes: buf.length });
    if (req.url === '/diag/v1/health') {
      assert.equal(req.headers['x-face-diag-token'], token);
      res.writeHead(healthStatus(), { 'content-type': 'application/json', ...healthHeaders }).end(JSON.stringify({
        status: 'UP',
        mode: options.allowCamera ? 'ISOLATED_MODELS' : 'SYNTHETIC_FIXTURE',
        diagnosticRuleVersion: await healthRuleVersion(),
      }));
      return;
    }
    if (responder) {
      await responder(req, res, buf, requests.length);
      return;
    }
    if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"NO_TEMPLATE"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt({ pass: true })));
  });
  if (observeConnection) upstream.on('connection', observeConnection);

  let bridge;
  try {
    await new Promise((done, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', done); });
    bridge = await startDiagnosticsBridge({
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      token,
      mode: 'exploratory',
      allowCamera: false,
      ...options,
    });
    const config = async () => (await fetch(`${bridge.origin}/bridge/config`)).json();
    const control = (op, page, headers = {}) => fetch(`${bridge.origin}/bridge/workbench/${op}`, {
      method: 'POST',
      headers: { Origin: bridge.origin, 'X-D4-Page': page, ...headers },
    });
    const submit = (page, trialId, action, {
      testType = null, livenessRoute = !!testType, frameCount = testType === B2 ? 3 : 6, summary = null,
      captureMs = '1200', reviewMs = '140', headers = {}, query = '', extra = {},
    } = {}) => {
      const body = makeUploadBody(action, frameCount, { testType, summary });
      for (const [key, value] of Object.entries(extra)) body.append(key, value);
      return fetch(`${bridge.origin}/bridge/diag/${livenessRoute ? 'liveness/' : ''}analyze${query}`, {
        method: 'POST',
        headers: {
          Origin: bridge.origin,
          'X-D4-Page': page,
          'X-D4-Trial-Id': trialId,
          'X-D4-Capture-Ms': captureMs,
          'X-D4-Review-Ms': reviewMs,
          ...headers,
        },
        body,
      });
    };
    const readLedger = async (evidenceId = bridge.evidenceId) => {
      assert(evidenceId.startsWith('exploratory/p2-d4-exploratory-'));
      const fullPath = join(root, 'yixun', 'p2-d4-evidence', evidenceId);
      const raw = await readFile(fullPath, 'utf8');
      return { raw, rows: raw.trim().split('\n').map((line) => JSON.parse(line)) };
    };
    await check({ bridge, config, control, submit, requests, readLedger, token });
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await bridge?.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

test('A: mode normalization defaults to PREREGISTERED and accepts exploratory explicitly', () => {
  assert.equal(normalizeRunMode(undefined), RUN_MODES.PREREGISTERED);
  assert.equal(normalizeRunMode('preregistered'), RUN_MODES.PREREGISTERED);
  assert.equal(normalizeRunMode('exploratory'), RUN_MODES.EXPLORATORY);
  assert.throws(() => normalizeRunMode('invalid-mode'), /D4_INVALID_OPTIONS/u);
});

test('A: exploratory allows right-first, repeated same direction, post-fail continuation, post-cancel continuation, >2 trials, no concurrency', async () => {
  let seq = 0;
  await withExploratoryBridge({
    responder: async (_req, res) => {
      seq++;
      // Trial 1 (TURN_RIGHT): PASS; Trial 2 (TURN_LEFT): REJECT; Trial 3 (TURN_RIGHT): REJECT; Trial 4 (TURN_RIGHT): PASS
      const pass = seq === 1 || seq === 4;
      const body = makeReceipt({ pass, errorCode: pass ? null : 'LIVENESS_FAILED', directionMatch: pass });
      res.writeHead(pass ? 200 : 422, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    },
  }, async ({ config, control, submit, requests, readLedger }) => {
    const page = randomUUID();
    const initial = await (await control('page', page)).json();
    assert.equal(initial.mode, RUN_MODES.EXPLORATORY);
    assert.equal(initial.spec, EXPLORATORY_SPEC);
    assert.notEqual(initial.spec, CALIBRATION_SPEC);

    // 1. Start right-first and test concurrent start rejection
    const r1 = await (await control('trial/start', page, { 'X-D4-Action': 'TURN_RIGHT' })).json();
    const t1 = r1.workbench.activeTrial.trialId;
    assert.equal((await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).status, 409);
    const sub1 = await submit(page, t1, 'TURN_RIGHT');
    assert.equal(sub1.status, 200);
    // Duplicate submission with used trialId must be rejected (no double submit)
    assert.equal((await submit(page, t1, 'TURN_RIGHT')).status, 409);

    // 2. Left fails -> does NOT lock session, can immediately test right
    const t2 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    const sub2 = await submit(page, t2, 'TURN_LEFT');
    assert.equal(sub2.status, 422);

    // 3. Operator cancels an active trial -> can immediately start a fresh trial
    const tCancel = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    const abortRes = await control('trial/abort', page, {
      'X-D4-Trial-Id': tCancel,
      'X-D4-Stop-Reason': 'OPERATOR_STOPPED',
      'X-D4-Stop-Phase': 'FRONT',
      'X-D4-Capture-Ms': '650',
    });
    assert.equal(abortRes.status, 200);
    assert.equal((await abortRes.json()).workbench.status, 'ACTIVE');

    // 4. Third submitted trial (TURN_RIGHT -> REJECT)
    const t3 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_RIGHT' })).json()).workbench.activeTrial.trialId;
    assert.equal((await submit(page, t3, 'TURN_RIGHT')).status, 422);

    // 5. Fourth submitted trial (same direction TURN_RIGHT -> PASS, well past old 2-trial cap)
    const t4 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_RIGHT' })).json()).workbench.activeTrial.trialId;
    assert.equal((await submit(page, t4, 'TURN_RIGHT')).status, 200);

    const cfg = await config();
    assert.equal(cfg.workbench.status, 'ACTIVE');
    assert.equal(cfg.workbench.trialCount, 5);
    assert.equal(cfg.workbench.stats.totalTrials, 5);
    assert.equal(cfg.workbench.stats.submittedTrials, 4);
    assert.equal(cfg.workbench.stats.decidedTrials, 4);
    assert.equal(cfg.workbench.stats.passCount, 2);
    assert.equal(cfg.workbench.stats.rejectCount, 2);
    assert.equal(cfg.workbench.stats.abortedCount, 1);
    assert.equal(cfg.workbench.stats.decidedPassRate, 0.5);
    assert.equal(cfg.workbench.stats.overallSuccessRatio, 0.4);
    assert.equal(cfg.workbench.stats.byAction.TURN_RIGHT.totalTrials, 3);
    assert.equal(cfg.workbench.stats.byAction.TURN_LEFT.totalTrials, 2);
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 4);

    const { rows } = await readLedger();
    assert.equal(rows[0].kind, 'SESSION_OPENED');
    assert.equal(rows[0].mode, 'EXPLORATORY');
    assert.equal(rows[0].countsTowardFormalCp, false);
    assert.equal(rows.filter((r) => r.kind === 'TRIAL').length, 4);
    assert.equal(rows.filter((r) => r.kind === 'TRIAL_ABORTED').length, 1);
  });
});

test('B: page reload interrupts active trial without resuming it and lets replacement page start a new independent trial', async () => {
  await withExploratoryBridge({}, async ({ config, control, submit, readLedger }) => {
    const page1 = randomUUID();
    const page2 = randomUUID();
    await control('page', page1);
    const t1 = (await (await control('trial/start', page1, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;

    // Reload: new page attaches without abort from page1 -> t1 must be marked INTERRUPTED, never resumed.
    const afterReload = await (await control('page', page2)).json();
    assert.equal(afterReload.workbench.status, 'ACTIVE');
    assert.equal(afterReload.workbench.activeTrial, null);
    assert.equal(afterReload.workbench.trials.length, 1);
    assert.equal(afterReload.workbench.trials[0].trialId, t1);
    assert.equal(afterReload.workbench.trials[0].overallResult, 'INTERRUPTED');
    assert.equal(afterReload.workbench.trials[0].stopReason, 'BRIDGE_INTERRUPTED');

    // Old page1 cannot submit t1 anymore
    assert.equal((await submit(page1, t1, 'TURN_LEFT')).status, 409);

    // New page2 can start and complete a completely independent trial t2
    const t2 = (await (await control('trial/start', page2, { 'X-D4-Action': 'TURN_RIGHT' })).json()).workbench.activeTrial.trialId;
    assert.notEqual(t2, t1);
    assert.equal((await submit(page2, t2, 'TURN_RIGHT')).status, 200);

    const cfg = await config();
    assert.equal(cfg.workbench.trials.length, 2);
    assert.equal(cfg.workbench.stats.interruptedCount, 1);
    assert.equal(cfg.workbench.stats.passCount, 1);
    const { rows } = await readLedger();
    assert(rows.some((r) => r.kind === 'TRIAL_INTERRUPTED' && r.trialId === t1));
  });
});

test('B: interrupted HTTP upload records TRIAL_INTERRUPTED without reaching upstream; upstream failure records UNKNOWN_RESULT without retry', async () => {
  let upstreamFail = true;
  await withExploratoryBridge({
    responder: async (_req, res) => {
      if (upstreamFail) {
        res.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt({ pass: true })));
    },
  }, async ({ bridge, config, control, submit, requests }) => {
    const page = randomUUID();
    await control('page', page);

    // 1. Mid-upload disconnect before upstream is reached
    const t1 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    await new Promise((resolve, reject) => {
      const upload = request(`${bridge.origin}/bridge/diag/analyze`, {
        method: 'POST',
        headers: {
          Origin: bridge.origin,
          'X-D4-Page': page,
          'X-D4-Trial-Id': t1,
          'Content-Type': 'multipart/form-data; boundary=synthetic-boundary',
          'Content-Length': 4096,
          Expect: '100-continue',
        },
      });
      upload.on('error', (err) => (err.code === 'ECONNRESET' ? resolve() : reject(err)));
      upload.on('continue', () => upload.write('--synthetic-boundary\r\n', () => upload.destroy()));
      upload.flushHeaders();
    });
    const deadline = Date.now() + 2000;
    let wb;
    do { wb = (await config()).workbench; } while (wb.activeTrial && Date.now() < deadline);
    assert.equal(wb.trials[0].overallResult, 'INTERRUPTED');
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 0);

    // 2. Upstream drops connection after receiving upload -> UNKNOWN_RESULT, zero auto-retries
    const t2 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_RIGHT' })).json()).workbench.activeTrial.trialId;
    const failedRes = await submit(page, t2, 'TURN_RIGHT');
    assert.equal(failedRes.status, 502);
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 1);

    const afterUnknown = (await config()).workbench;
    assert.equal(afterUnknown.status, 'ACTIVE');
    assert.equal(afterUnknown.trials[1].overallResult, 'UNKNOWN_RESULT');
    assert.equal(afterUnknown.trials[1].stopReason, 'UPSTREAM_UNREACHABLE');
    assert.equal(afterUnknown.stats.unknownResultCount, 1);

    // No HTTP response means inference completion is unknown, even if health is UP.
    upstreamFail = false;
    const blockedBeforeRecovery = await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' });
    assert.equal(blockedBeforeRecovery.status, 409);
    assert.equal((await blockedBeforeRecovery.json()).publicErrorCode, 'D4_UPSTREAM_RECOVERY_REQUIRED');
    const health = await fetch(`${bridge.origin}/bridge/diag/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(
      (({ status, recoveryRequired, remoteCompletionUnverified, healthUpDoesNotConfirmRemoteIdle }) =>
        ({ status, recoveryRequired, remoteCompletionUnverified, healthUpDoesNotConfirmRemoteIdle }))(await health.json()),
      { status: 'UP', recoveryRequired: true, remoteCompletionUnverified: true, healthUpDoesNotConfirmRemoteIdle: true },
    );
    assert.equal((await config()).upstreamGate.remoteCompletionUnverified, true);
    assert.equal((await config()).upstreamGate.healthUpDoesNotConfirmRemoteIdle, true);
    assert.equal((await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).status, 409);
    assert.equal((await control('session/close', page)).status, 200);
    assert.equal((await opsSession(bridge, page, 'new', { sessionTtlMin: 5, maxTrials: 1 })).status, 409);
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 1);
  });
});

test('B: late upstream completion cannot overwrite an interrupted trial or release a newer trial; security lock & TTL block new trials', async () => {
  const ledger = [];
  let now = 1_000_000;
  const run = createExploratoryRun(async (row) => ledger.push(row), {
    openedAtMs: now,
    sessionTtlMs: 60_000,
    nowMs: () => now,
  });
  const page1 = randomUUID();
  const page2 = randomUUID();
  await run.attach(page1);
  const t1 = await run.startTrial(page1, 'TURN_LEFT');
  const attempt1 = await run.beginSubmit(page1, run.pendingTrial(page1, t1.trialId), 'TURN_LEFT');

  // Reload happens while attempt1 is in flight -> t1 becomes UNKNOWN_RESULT
  await run.attach(page2);
  const t2 = await run.startTrial(page2, 'TURN_RIGHT');

  // Late response for attempt1 arrives -> ignored, does not overwrite t1 or unlock t2
  const late = await run.completeTrial(attempt1, 200, makeReceipt({ pass: true }), { transportDurationMs: 55 });
  assert.equal(late, null);
  assert.equal(run.view().activeTrial.trialId, t2.trialId);
  assert.equal(run.view().trials[0].overallResult, 'UNKNOWN_RESULT');

  // Security lock (bystander) freezes entire session without auto recovery
  await run.abortTrial(page2, t2.trialId, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT', 'TURN');
  assert.equal(run.view().status, 'LOCKED');
  assert.equal(run.view().lockReason, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
  await assert.rejects(run.startTrial(page2, 'TURN_LEFT'), /D4_SESSION_NOT_ACTIVE/u);

  // Separate run tests TTL expiration
  const expiring = createExploratoryRun(async () => {}, { openedAtMs: now, sessionTtlMs: 5_000, nowMs: () => now });
  await expiring.attach(page1);
  now += 6_000;
  assert.equal(expiring.view().status, 'EXPIRED');
  await assert.rejects(expiring.startTrial(page1, 'TURN_LEFT'), /D4_SESSION_NOT_ACTIVE/u);
});

test('C: evidence write failure locks session before forwarding upstream; export allowlist strips sensitive fields', async () => {
  let failWrite = false;
  const run = createExploratoryRun(async () => {
    if (failWrite) throw new Error('disk full');
  });
  const page = randomUUID();
  await run.attach(page);
  failWrite = true;
  await assert.rejects(run.startTrial(page, 'TURN_LEFT'), /D4_EVIDENCE_WRITE_FAILED/u);
  assert.equal(run.view().status, 'LOCKED');
  assert.equal(run.view().lockReason, 'EVIDENCE_WRITE_FAILED');

  // Verify Bridge export endpoints & JSONL allowlist
  await withExploratoryBridge({
    responder: async (_req, res) => {
      const reply = makeReceipt({ pass: true });
      reply.gates.directionAndAction.yawRatioMin = -0.412;
      reply.sameFrameComparison.frames[0].yawRatio = -0.333;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    },
  }, async ({ bridge, control, submit, readLedger, token }) => {
    const p = randomUUID();
    await control('page', p);
    const t = (await (await control('trial/start', p, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    assert.equal((await submit(p, t, 'TURN_LEFT')).status, 200);

    const { raw } = await readLedger();
    assert.doesNotMatch(raw, /yawRatio|frame-000\.jpg|rawPose|bbox|embedding|base64|\/9j\//u);
    assert(!raw.includes(token));
    assert(!raw.includes(p));

    const jsonRes = await fetch(`${bridge.origin}/bridge/workbench/export?format=json`);
    assert.equal(jsonRes.status, 200);
    const exportedJson = await jsonRes.text();
    assert.doesNotMatch(exportedJson, /yawRatio|frame-000\.jpg|rawPose|bbox|embedding|base64|\/9j\//u);
    assert(!exportedJson.includes(token));
    const parsed = JSON.parse(exportedJson);
    assert.equal(parsed.session.mode, 'EXPLORATORY');
    assert.equal(parsed.session.countsTowardFormalCp, false);
    assert.equal(parsed.stats.passCount, 1);
    assert.equal(parsed.trials.length, 1);

    const csvRes = await fetch(`${bridge.origin}/bridge/workbench/export?format=csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, /^number,trialId,timeUtc,mode,module,physicalAction/u);
    assert.match(csvText, /EXPLORATORY,A_POSE_CAPTURE,TURN_LEFT,true,PASS/u);
    assert.doesNotMatch(csvText, /yawRatio|bbox|embedding|base64/u);

    // Also verify direct formatter rejects unknown sensitive properties
    const tainted = formatSanitizedExport(
      { mode: 'EXPLORATORY', secretToken: 'leak-me' },
      [{ number: 1, physicalAction: 'TURN_LEFT', overallResult: 'PASS', submitted: true, embedding: [0.1, 0.2], rawFrame: '/9j/abc' }],
      'json',
    );
    assert.doesNotMatch(tainted, /leak-me|embedding|rawFrame|\/9j\//u);

    // Explicit session close writes SESSION_CLOSED and blocks further trials
    const closeRes = await control('session/close', p);
    assert.equal(closeRes.status, 200);
    assert.equal((await closeRes.json()).workbench.status, 'CLOSED');
    assert.equal((await control('trial/start', p, { 'X-D4-Action': 'TURN_LEFT' })).status, 409);
  });
});

test('C: stats computation matches events and preserves explicit denominators', () => {
  const stats = computeWorkbenchStats([
    { number: 1, physicalAction: 'TURN_LEFT', submitted: true, overallResult: 'PASS', transportDurationMs: 100 },
    { number: 2, physicalAction: 'TURN_RIGHT', submitted: true, overallResult: 'REJECT', transportDurationMs: 300 },
    { number: 3, physicalAction: 'TURN_LEFT', submitted: false, overallResult: 'ABORTED', transportDurationMs: null },
    { number: 4, physicalAction: 'TURN_RIGHT', submitted: true, overallResult: 'UNKNOWN_RESULT', transportDurationMs: 200 },
  ]);
  assert.equal(stats.totalTrials, 4);
  assert.equal(stats.submittedTrials, 3);
  assert.equal(stats.decidedTrials, 2);
  assert.equal(stats.passCount, 1);
  assert.equal(stats.rejectCount, 1);
  assert.equal(stats.abortedCount, 1);
  assert.equal(stats.unknownResultCount, 1);
  assert.equal(stats.unconfirmedCount, 1);
  assert.equal(stats.decidedPassRate, 0.5);
  assert.equal(stats.overallSuccessRatio, 0.25);
  assert.equal(stats.avgTransportDurationMs, 200);
  assert.equal(stats.medianTransportDurationMs, 200);
});

test('C: archived v2 real-human sanitized receipt remains byte-identical', async () => {
  const bytes = await readFile(V2_RECEIPT_PATH);
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest, V2_RECEIPT_SHA256);
});

const bStartHeaders = (testType, action, sampleCategory = 'SYNTHETIC_FIXTURE') => ({
  'X-D4-Module': 'B_LIVENESS',
  'X-D4-Test-Type': testType,
  'X-D4-Action': action,
  'X-D4-Sample-Category': sampleCategory,
});

test('Module B binds test type, action, sample and frame counts, writes a start receipt before forwarding, and exports scoped results', async () => {
  let readLedger;
  await withExploratoryBridge({
    responder: async (req, res, body) => {
      assert.equal(req.url, '/diag/v1/liveness/analyze');
      const parts = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      const testType = parts.get('testType');
      const frameCount = testType === B2 ? 3 : 6;
      const { rows } = await readLedger();
      const started = rows.at(-1);
      assert.equal(started.kind, 'TRIAL_STARTED');
      assert.equal(started.testType, testType);
      assert.equal(started.sampleCategory, 'SYNTHETIC_FIXTURE');
      assert.equal(started.expectedFrames, frameCount);
      assert.equal(parts.getAll('frames').length, frameCount);
      assert.equal(parts.get('expectedAction'), started.physicalAction);
      const reply = makeBReceipt(testType);
      if (testType === B2) {
        reply.sameFrameComparison.frames.forEach((row) => { row.directionSignMatches = false; row.stageClassMatches = false; });
        reply.gates.passivePad.minifasnetV1se.extraObservation = 'not part of exported evidence';
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    },
  }, async ({ bridge, config, control, submit, requests, readLedger: ledger }) => {
    readLedger = ledger;
    const page = randomUUID();
    await control('page', page);
    for (const headers of [
      bStartHeaders(B2, 'TURN_LEFT'), bStartHeaders(B3, 'NONE'), bStartHeaders(B1, 'TURN_LEFT', 'LIVE_HUMAN'),
      bStartHeaders(B2, 'NONE', 'APPROVED_NON_LIVE_SAMPLE'), bStartHeaders('A_POSE_CAPTURE', 'TURN_RIGHT'),
      { ...bStartHeaders(B1, 'TURN_LEFT'), 'X-D4-Module': 'A_POSE_CAPTURE' },
    ]) {
      const response = await control('trial/start', page, headers);
      assert.equal(response.status, 400);
    }
    for (const [type, action] of [[B2, 'NONE'], [B3, 'TURN_RIGHT'], [B1, 'TURN_LEFT']]) {
      const response = await control('trial/start', page, bStartHeaders(type, action));
      assert.equal(response.status, 200);
      const active = (await response.json()).workbench.activeTrial;
      assert.equal(active.testType, type);
      assert.equal(active.resultScope, B_SCOPES[type]);
      const id = active.trialId;
      if (type === B2) {
        assert.equal((await submit(page, id, action, { testType: B2, frameCount: 6 })).status, 400);
        assert.equal((await submit(page, id, action, { testType: B2, summary: [] })).status, 400);
        assert.equal((await submit(page, id, 'TURN_LEFT', { testType: B2 })).status, 400);
        assert.equal((await submit(page, id, 'TURN_LEFT')).status, 400);
        assert.equal((await submit(page, id, 'TURN_LEFT', { testType: B3 })).status, 400);
        assert.equal(requests.length, 0);
      } else {
        assert.equal((await submit(page, id, action, { testType: type, frameCount: 3 })).status, 400);
        const opposite = action === 'TURN_LEFT' ? 'TURN_RIGHT' : 'TURN_LEFT';
        const wrongAction = await submit(page, id, opposite, { testType: type });
        assert.equal(wrongAction.status, 409);
        assert.equal((await wrongAction.json()).publicErrorCode, 'D4_WRONG_ACTION');
      }
      const result = await submit(page, id, action, { testType: type });
      assert.equal(result.status, 200);
      const trial = (await result.json()).workbenchTrial;
      assert.equal(trial.overallResult, 'PASS');
      assert.deepEqual(trial.versions, EXPECTED_VERSIONS.SYNTHETIC_FIXTURE);
      assert.equal(trial.fullLivenessChainCompleted, type === B1);
      assert.equal(trial.failureCategory, 'NONE');
      assert.equal(trial.comparison.faceCount.match, type === B2 ? 3 : 6);
      if (type === B2) {
        assert.equal(trial.physicalAction, 'NONE');
        assert.equal(trial.passivePassedCount, 3);
        assert.equal(trial.passiveEvaluatedCount, 3);
        assert.deepEqual(trial.comparison.directionSign, { match: 0, mismatch: 0, notCompared: 3 });
        assert.deepEqual(trial.comparison.stageClass, { match: 0, mismatch: 0, notCompared: 3 });
        assert.deepEqual(trial.passivePadDetail, {
          fusionStatus: 'PASS', v1seStatus: 'PASS', v2Status: 'NOT_OBSERVABLE',
          v1sePassedCount: 3, v2PassedCount: null, evaluatedCount: 3,
        });
      }
      if (type === B3) assert.equal(trial.passivePadDetail.fusionStatus, 'NOT_RUN');
    }
    const { workbench } = await config();
    assert.equal(workbench.stats.totalTrials, 3);
    assert.equal(workbench.stats.decidedPassRate, null);
    assert.equal(workbench.stats.bySampleCategory.SYNTHETIC_FIXTURE.overallSuccessRatio, null);
    assert.equal(workbench.stats.byTestType[B2].decidedPassRate, 1);
    assert.deepEqual(requests.map(({ url }) => url), Array.from({ length: 3 }, () => [
      '/diag/v1/health', '/diag/v1/liveness/analyze',
    ]).flat());

    const exportedJson = await (await fetch(`${bridge.origin}/bridge/workbench/export?format=json`)).text();
    const exportedCsv = await (await fetch(`${bridge.origin}/bridge/workbench/export?format=csv`)).text();
    const { raw, rows } = await readLedger();
    assert.equal(JSON.parse(exportedJson).trials[0].resultScope, 'PAD_ONLY_DIAGNOSTIC');
    assert.deepEqual(JSON.parse(exportedJson).trials[0].versions, EXPECTED_VERSIONS.SYNTHETIC_FIXTURE);
    assert.deepEqual(rows.find((row) => row.kind === 'TRIAL').versions, EXPECTED_VERSIONS.SYNTHETIC_FIXTURE);
    assert.match(exportedCsv, /fixture-bundle-1,fixture-bundle-1,r02-bgr112-sface-minifas80-v1,r02-policy-v1/u);
    assert.match(exportedCsv, /B2_PASSIVE_PAD_ONLY,SYNTHETIC_FIXTURE,PAD_ONLY_DIAGNOSTIC,false,NONE,PASS,PASS,NOT_OBSERVABLE,3,,3/u);
    for (const body of [raw, exportedJson, exportedCsv]) assert.doesNotMatch(body, /extraObservation|clientSummary|frame-000\.jpg/u);
  });
});

test('Module B scoped outcomes reject missing applicable gates or mismatched frames and distinguish malformed scope from biometric failure', () => {
  const summarize = (type, receipt, httpStatus = 200, sampleCategory = 'SYNTHETIC_FIXTURE') => summarizeExploratoryTrial({
    trialId: randomUUID(), number: 1, module: 'B_LIVENESS', testType: type, sampleCategory,
    action: type === B2 ? 'NONE' : 'TURN_LEFT', httpStatus, receipt,
  });
  const disagrees = makeBReceipt(B1, { directionMatch: false });
  const failedCompare = summarize(B1, disagrees);
  assert.equal(failedCompare.kind, 'TRIAL');
  assert.equal(failedCompare.overallResult, 'REJECT');
  assert.equal(failedCompare.outcome, 'SAME_FRAME_DISAGREEMENT');
  assert.equal(failedCompare.fullLivenessChainCompleted, false);
  assert.equal(failedCompare.failureCategory, 'NONE');
  assert(Object.values(failedCompare.gates).every((status) => status === 'PASS'));
  assert.match(formatDiagnosticFailure(failedCompare), /^失败类别：SAME_FRAME_DISAGREEMENT.*推理门禁/u);
  const repeatedFrame = makeBReceipt(B2);
  repeatedFrame.sameFrameComparison.frames[2].frameIndex = 1;
  const padCompare = summarize(B2, repeatedFrame);
  assert.equal(padCompare.outcome, 'SAME_FRAME_DISAGREEMENT');
  assert.equal(padCompare.gates.passivePad, 'PASS');
  assert.match(formatDiagnosticFailure(padCompare), /^失败类别：SAME_FRAME_DISAGREEMENT/u);
  const missingScopeGate = makeBReceipt(B3);
  delete missingScopeGate.gates.passivePad.notApplicable;
  assert.equal(summarize(B3, missingScopeGate).outcome, 'GATE_FAILED');
  for (const type of [B1, B3]) {
    const malformed = makeBReceipt(type);
    malformed.sameFrameComparison.frames[2].frameIndex = 1;
    assert.equal(summarize(type, malformed).outcome, 'PROTOCOL_ERROR');
  }

  const rejected = summarize(B3, makeBReceipt(B3, { pass: false }), 422);
  assert.equal(rejected.kind, 'TRIAL');
  assert.equal(rejected.overallResult, 'REJECT');
  assert.equal(rejected.failureCategory, 'ACTION_NOT_COMPLETED');
  assert.equal(formatDiagnosticFailure(rejected), '失败类别：ACTION_NOT_COMPLETED');
  const wrongVersion = makeBReceipt(B2);
  wrongVersion.versions = { ...wrongVersion.versions, extra: 'unexpected' };
  const fabricatedChain = makeBReceipt(B1);
  fabricatedChain.gates.continuity = { status: 'FAIL' };
  for (const row of [summarize(B2, wrongVersion), summarize(B1, fabricatedChain),
    summarize(B2, { ...makeBReceipt(B2), fullLivenessChainCompleted: true }),
    summarize(B2, makeBReceipt(B2), 200, 'LIVE_HUMAN')]) {
    assert.equal(row.kind, 'TRIAL_INTERRUPTED');
    assert.equal(row.outcome, 'PROTOCOL_ERROR');
    assert.equal(row.fullLivenessChainCompleted, false);
  }
  const legitimateNonLive = makeBReceipt(B2);
  legitimateNonLive.sampleMode = 'ISOLATED_MODELS';
  legitimateNonLive.versions = { ...EXPECTED_VERSIONS.ISOLATED_MODELS };
  assert.equal(summarize(B2, legitimateNonLive, 200, 'APPROVED_NON_LIVE_SAMPLE').outcome, 'PASS');
});

test('Module B buckets keep sample counts and only compute rates for one type and one sample category', () => {
  const sample = (sampleCategory, testType, overallResult) => ({
    sampleCategory, testType, overallResult, submitted: true, physicalAction: 'TURN_LEFT',
  });
  const stats = computeWorkbenchStats([
    sample('SYNTHETIC_FIXTURE', B1, 'PASS'), sample('LIVE_HUMAN', B1, 'REJECT'),
    sample('LIVE_HUMAN', B3, 'PASS'), sample('APPROVED_NON_LIVE_SAMPLE', B2, 'PASS'),
  ]);
  assert.equal(stats.mixedTestTypes, true);
  assert.equal(stats.mixedSampleCategories, true);
  assert.equal(stats.decidedPassRate, null);
  assert.equal(stats.byAction.TURN_LEFT.overallSuccessRatio, null);
  assert.equal(stats.byAction.NONE.overallSuccessRatio, 1);
  assert.equal(stats.bySampleCategory.LIVE_HUMAN.decidedPassRate, null);
  assert.equal(stats.byTestType[B1].overallSuccessRatio, null);
  assert.equal(stats.byTestType[B1].bySampleCategory.SYNTHETIC_FIXTURE.overallSuccessRatio, 1);
  assert.equal(stats.byTestType[B1].bySampleCategory.LIVE_HUMAN.decidedPassRate, 0);
  assert.equal(stats.bySampleCategory.APPROVED_NON_LIVE_SAMPLE.decidedPassRate, 1);
});

test('Module B is excluded from strict v3; B2 bystander hits are recorded without forwarding', async () => {
  await withExploratoryBridge({ options: { mode: 'preregistered' } }, async ({ bridge, control, requests }) => {
    const page = randomUUID();
    assert.equal((await control('trial/start', page, bStartHeaders(B2, 'NONE'))).status, 404);
    const rejected = await fetch(`${bridge.origin}/bridge/diag/liveness/analyze`, {
      method: 'POST', headers: { Origin: bridge.origin, 'X-D4-Page': page, 'X-D4-Trial-Id': randomUUID() },
    });
    assert.equal(rejected.status, 404);
    assert.equal(requests.length, 0);
  });
  await withExploratoryBridge({}, async ({ control, submit, config, requests, readLedger }) => {
    const page = randomUUID();
    await control('page', page);
    const response = await control('trial/start', page, bStartHeaders(B2, 'NONE'));
    const active = (await response.json()).workbench.activeTrial;
    const result = await submit(page, active.trialId, 'NONE', { testType: B2, summary: [
      { frameIndex: 0, faceCount: 1 }, { frameIndex: 1, faceCount: 2 }, { frameIndex: 2, faceCount: 1 },
    ] });
    assert.equal(result.status, 409);
    assert.equal((await result.json()).publicErrorCode, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
    assert.equal((await config()).workbench.status, 'LOCKED');
    const { rows } = await readLedger();
    const aborted = rows.find((row) => row.kind === 'TRIAL_ABORTED');
    assert.equal(aborted.testType, B2);
    assert.equal(aborted.failureCategory, 'MULTI_FACE');
    assert.equal(aborted.comparison.faceCount.notCompared, 3);
    assert.equal(requests.length, 0);
  });
});

test('Module B R02 shares upstream occupancy and recovery with A after a B2 submission is interrupted', async () => {
  let entered;
  let release;
  const reachedUpstream = new Promise((resolve) => { entered = resolve; });
  const waitForRelease = new Promise((resolve) => { release = resolve; });
  await withExploratoryBridge({
    responder: async (req, res) => {
      if (req.url === '/diag/v1/liveness/analyze') {
        entered();
        await waitForRelease;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeBReceipt(B2)));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt()));
      }
    },
  }, async ({ bridge, config, control, submit, requests, readLedger }) => {
    const first = randomUUID();
    const next = randomUUID();
    await control('page', first);
    const pad = await (await control('trial/start', first, bStartHeaders(B2, 'NONE'))).json();
    const inFlight = submit(first, pad.workbench.activeTrial.trialId, 'NONE', { testType: B2 });
    await reachedUpstream;
    const startA = () => control('trial/start', next, { 'X-D4-Action': 'TURN_RIGHT' });
    try {
      const afterReload = await (await control('page', next)).json();
      assert.equal(afterReload.workbench.activeTrial, null);
      assert.equal(afterReload.upstreamGate.busy, true);
      const blocked = await startA();
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).publicErrorCode, 'D4_UPSTREAM_BUSY');
    } finally { release(); }
    const lateResponse = await (await inFlight).json();
    assert.equal(lateResponse.workbenchTrial, undefined);
    assert.equal((await config()).upstreamGate.recoveryRequired, true);
    const stillBlocked = await startA();
    assert.equal(stillBlocked.status, 409);
    assert.equal((await stillBlocked.json()).publicErrorCode, 'D4_UPSTREAM_RECOVERY_REQUIRED');
    const health = await (await fetch(`${bridge.origin}/bridge/diag/health`)).json();
    assert.equal(health.recoveryRequired, false);
    const a = await (await startA()).json();
    assert.equal((await submit(next, a.workbench.activeTrial.trialId, 'TURN_RIGHT')).status, 200);
    const { rows } = await readLedger();
    assert.deepEqual(rows.filter((row) => row.kind === 'TRIAL_INTERRUPTED' || row.kind === 'TRIAL')
      .map(({ kind, testType, overallResult }) => [kind, testType, overallResult]), [
      ['TRIAL_INTERRUPTED', B2, 'UNKNOWN_RESULT'], ['TRIAL', 'A_POSE_CAPTURE', 'PASS'],
    ]);
    assert.deepEqual(requests.map((r) => r.url), [
      '/diag/v1/health', '/diag/v1/liveness/analyze', '/diag/v1/health', '/diag/v1/analyze',
    ]);
  });
});

test('Module B rejects continuous scores and vectors at the browser boundary and records a protocol interruption', async () => {
  let taintedKey;
  await withExploratoryBridge({
    responder: async (_req, res) => {
      const receipt = makeBReceipt(B2);
      receipt.gates.passivePad.minifasnetV1se[taintedKey] = [0.1, 0.9];
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    },
  }, async ({ bridge, config, control, submit, readLedger }) => {
    const page = randomUUID();
    await control('page', page);
    for (const key of ['scores', 'probabilities', 'rawLogits', 'featureVector']) {
      taintedKey = key;
      const start = await (await control('trial/start', page, bStartHeaders(B2, 'NONE'))).json();
      const result = await submit(page, start.workbench.activeTrial.trialId, 'NONE', { testType: B2 });
      assert.equal(result.status, 502);
      assert.deepEqual(await result.json(), { overallStatus: 'REJECT', publicErrorCode: 'UPSTREAM_PROTOCOL_ERROR' });
      assert.equal((await config()).upstreamGate.recoveryRequired, true);
      await fetch(`${bridge.origin}/bridge/diag/health`);
    }
    const { rows, raw } = await readLedger();
    const interrupted = rows.filter((row) => row.kind === 'TRIAL_INTERRUPTED');
    assert.equal(interrupted.length, 4);
    assert(interrupted.every((row) => row.testType === B2 && row.failureCategory === 'INTERNAL_ERROR'
      && row.outcome === 'PROTOCOL_ERROR' && row.overallResult === 'UNKNOWN_RESULT'));
    assert.doesNotMatch(raw, /scores|probabilities|rawLogits|featureVector/u);
  });
});

test('P2-F-R03: the Bridge rule is fixed at startup and browser headers, query and multipart fields cannot select it', async () => {
  const token = randomBytes(32).toString('base64url');
  for (const options of [
    { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE },
    { mode: 'exploratory', diagnosticRuleVersion: 'unknown-v1' },
    { mode: 'exploratory', diagnosticRuleVersion: null },
  ]) {
    await assert.rejects(startDiagnosticsBridge({ port: 0, token, ...options }), /D4_INVALID_OPTIONS/u);
  }
  await withExploratoryBridge({
    responder: async (req, res, body) => {
      assert.equal(req.url, '/diag/v1/liveness/analyze');
      assert.equal(req.headers['x-diagnostic-rule-version'], undefined);
      const parts = await new Response(body, {
        headers: { 'content-type': req.headers['content-type'] },
      }).formData();
      assert.equal(parts.get('diagnosticRuleVersion'), null);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeBReceipt(B2)));
    },
  }, async ({ bridge, control, submit, requests }) => {
    const query = `?diagnosticRuleVersion=${DIAGNOSTIC_RULE_POSE}`;
    const headers = { 'X-Diagnostic-Rule-Version': DIAGNOSTIC_RULE_POSE };
    const config = await (await fetch(`${bridge.origin}/bridge/config${query}`, { headers })).json();
    assert.equal(config.diagnosticRuleVersion, DIAGNOSTIC_RULE_STRICT);
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    const { workbench: { activeTrial } } = await (await control('trial/start', page, bStartHeaders(B2, 'NONE'))).json();
    const attempt = (extra) => submit(page, activeTrial.trialId, 'NONE', { testType: B2, headers, query, extra });
    const rejected = await attempt({ diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).publicErrorCode, 'INVALID_REQUEST');
    assert.equal(requests.length, 0);
    const accepted = await attempt();
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).diagnosticRuleVersion, DIAGNOSTIC_RULE_STRICT);
    assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
      ['GET', '/diag/v1/health'], ['POST', '/diag/v1/liveness/analyze'],
    ]);
  });
});

test('P2-F-R03: missing or mismatched health rule blocks B and C images and cannot clear recovery', async () => {
  let healthVersion;
  await withExploratoryBridge({
    options: { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE },
    healthRuleVersion: () => healthVersion,
    responder: async (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"unexpectedPost":true}');
    },
  }, async ({ bridge, config, control, submit, requests, readLedger }) => {
    const page = randomUUID();
    const health = () => fetch(`${bridge.origin}/bridge/diag/health`);
    assert.equal((await config()).diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);
    const resume = await (await fetch(`${bridge.origin}/bridge/config?view=browser-resume`)).json();
    assert.equal(resume.browserResume, 'UNAVAILABLE');
    assert.equal(resume.publicErrorCode, 'DIAGNOSTIC_RULE_VERSION_MISMATCH');
    assert.equal((await control('page', page)).status, 200);
    const types = [[B1, 'TURN_LEFT'], [B2, 'NONE'], [B3, 'TURN_RIGHT'], [C1, 'TURN_LEFT'], [C2, 'TURN_RIGHT']];
    let expectedCount = 0;
    for (const [type, action] of types) {
      const identity = [C1, C2].includes(type);
      for (const ruleVersion of [undefined, DIAGNOSTIC_RULE_STRICT]) {
        healthVersion = ruleVersion;
        const started = await control('trial/start', page, identity ? cStartHeaders(type, action) : bStartHeaders(type, action));
        assert.equal(started.status, 200);
        const { workbench: { activeTrial } } = await started.json();
        const result = identity ? await identitySubmit(bridge, page, activeTrial, type === C1 ? { replace: 'false' } : {})
          : await submit(page, activeTrial.trialId, action, { testType: type });
        assert.equal(result.status, 502);
        assert.deepEqual(await result.json(), { overallStatus: 'REJECT', publicErrorCode: 'UPSTREAM_PROTOCOL_ERROR' });
        expectedCount++;
        const failedHealth = await health();
        assert.equal(failedHealth.status, 502);
        const failed = await failedHealth.json();
        assert.equal(failed.publicErrorCode, 'DIAGNOSTIC_RULE_VERSION_MISMATCH');
        assert.equal(failed.status, undefined);
        assert.equal(failed.recoveryRequired, true);
        assert.equal(failed.remoteCompletionUnverified, false);
        assert.equal((await config()).upstreamGate.lastFaultCode, 'UPSTREAM_PROTOCOL_ERROR');
        healthVersion = DIAGNOSTIC_RULE_POSE;
        const recovered = await health();
        assert.equal(recovered.status, 200);
        const { status, diagnosticRuleVersion, recoveryRequired } = await recovered.json();
        assert.deepEqual({ status, diagnosticRuleVersion, recoveryRequired }, {
          status: 'UP', diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE, recoveryRequired: false,
        });
      }
    }
    assert.equal(requests.length, 1 + 3 * expectedCount);
    assert(requests.every(({ method, url, bytes }) => method === 'GET' && url === '/diag/v1/health' && bytes === 0));
    const { rows } = await readLedger();
    const failures = rows.filter(({ kind }) => kind === 'TRIAL_INTERRUPTED');
    assert.equal(failures.length, expectedCount);
    assert(failures.every(({ outcome, stopReason }) => outcome === 'PROTOCOL_ERROR' && stopReason === 'UPSTREAM_PROTOCOL_ERROR'));
  });
});

test('P2-F-R03: older matching health does not clear recovery after a newer rule mismatch', async () => {
  let entered;
  let release;
  let count = 0;
  const firstHealthEntered = new Promise((resolve) => { entered = resolve; });
  const firstHealthMayFinish = new Promise((resolve) => { release = resolve; });
  await withExploratoryBridge({
    options: { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE },
    healthRuleVersion: async () => {
      switch (++count) {
        case 1: entered(); await firstHealthMayFinish; return DIAGNOSTIC_RULE_POSE;
        case 2: return DIAGNOSTIC_RULE_STRICT;
        default: return DIAGNOSTIC_RULE_POSE;
      }
    },
  }, async ({ bridge, config, control, submit, requests }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    const start = await control('trial/start', page, bStartHeaders(B2, 'NONE'));
    assert.equal(start.status, 200);
    const { workbench: { activeTrial } } = await start.json();
    const health = () => fetch(`${bridge.origin}/bridge/diag/health`);
    const stale = health();
    try {
      await firstHealthEntered;
      const failed = await submit(page, activeTrial.trialId, 'NONE', { testType: B2 });
      assert.equal(failed.status, 502);
      assert.equal((await failed.json()).publicErrorCode, 'UPSTREAM_PROTOCOL_ERROR');
      assert.equal((await config()).upstreamGate.recoveryRequired, true);
    } finally { release(); }
    const older = await stale;
    assert.equal(older.status, 200);
    assert.equal((await older.json()).recoveryRequired, true);
    assert.equal((await config()).upstreamGate.lastFaultCode, 'UPSTREAM_PROTOCOL_ERROR');
    assert.equal((await (await health()).json()).recoveryRequired, false);
    assert(requests.every(({ method, bytes }) => method === 'GET' && bytes === 0));
  });
});

test('P2-F-R03: C1 completes multipart serialization before health and dispatches on that keep-alive connection', async () => {
  const steps = [];
  const upstreamRequests = [];
  let posted;
  await withExploratoryBridge({
    options: { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE, sessionTtlMs: 300_000 },
    healthHeaders: { Connection: 'keep-alive' },
    healthRuleVersion: async () => {
      await delay(15);
      return DIAGNOSTIC_RULE_POSE;
    },
    observeRequest: (req) => {
      steps.push(`${req.method} ${req.url}`);
      upstreamRequests.push(req);
    },
    responder: async (req, res, body) => {
      if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"NO_TEMPLATE"}');
        return;
      }
      posted = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      const receipt = { ...makeCReceipt(C1, 'ENROLL_SUCCESS'), diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE };
      receipt.gates.alignmentAndEmbedding.embeddingGenerated = true;
      Object.assign(receipt.gates.passivePad, { allEligiblePassed: true,
        fusion: { status: 'PASS', evaluatedCount: 6, passedCount: 6 } });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    },
  }, async ({ bridge, control, token }) => {
    const page = randomUUID();
    const attached = await control('page', page);
    assert.equal(attached.status, 200);
    const { workbench: { sessionId } } = await attached.json();
    const started = await control('trial/start', page, cStartHeaders(C1));
    assert.equal(started.status, 200);
    const { workbench: { activeTrial } } = await started.json();
    // Only delay the Bridge's own multipart Request; the browser submit has a different URL.
    const NativeRequest = globalThis.Request;
    globalThis.Request = class extends NativeRequest {
      async arrayBuffer() {
        if (this.url !== `${bridge.origin}/` || this.method !== 'POST' ||
          !this.headers.get('content-type')?.startsWith('multipart/form-data;')) return super.arrayBuffer();
        steps.push('serialization entered');
        await delay(20);
        const bytes = await super.arrayBuffer();
        steps.push('serialization completed');
        return bytes;
      }
    };
    let result;
    try { result = await identitySubmit(bridge, page, activeTrial, { replace: 'false' }); }
    finally { globalThis.Request = NativeRequest; }

    assert.deepEqual(steps, [
      'serialization entered', 'serialization completed', 'GET /diag/v1/health', `POST ${IDENTITY_UPSTREAM}/enroll`,
    ]);
    const receipt = await result.json();
    assert.equal(result.status, 200, receipt.publicErrorCode ?? 'enrollment must complete');
    assert.equal(receipt.diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);
    assert.equal(receipt.workbenchTrial.identityOutcome, 'ENROLL_SUCCESS');
    assert.equal(upstreamRequests[1].socket, upstreamRequests[0].socket);
    assert.equal(upstreamRequests[1].headers['x-face-diag-token'], token);
    assert.equal(upstreamRequests[1].headers['x-d4-page'], undefined);
    assert.equal(upstreamRequests[1].headers['x-d4-replace-existing'], undefined);
    assert.deepEqual(posted.getAll('sessionId'), [sessionId]);
    assert.deepEqual(posted.getAll('replaceExisting'), ['false']);
    assert.deepEqual(posted.getAll('expectedAction'), [activeTrial.action]);
    assert.equal(posted.get('diagnosticRuleVersion'), null);
    const ttl = posted.getAll('sessionRemainingTtlSec');
    assert.equal(ttl.length, 1);
    assert.match(ttl[0], /^\d+$/u);
    assert(Number(ttl[0]) > 0 && Number(ttl[0]) <= 279);
    const frames = posted.getAll('frames');
    assert.equal(frames.length, 6);
    for (const frame of frames) assert.deepEqual(Buffer.from(await frame.arrayBuffer()), Buffer.from([255, 216, 255, 217]));
  });
});

test('P2-F-R03: closing the C1 preflight connection prevents POST headers and frames on any connection', async () => {
  const upstreamRequests = [];
  const received = new Map();
  await withExploratoryBridge({
    options: { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE },
    healthHeaders: { Connection: 'close' },
    observeRequest: (req) => upstreamRequests.push(req),
    observeConnection: (socket) => {
      const chunks = [];
      received.set(socket, chunks);
      socket.on('data', (chunk) => chunks.push(chunk));
    },
    responder: async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ...makeCReceipt(C1, 'ENROLL_SUCCESS'), diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE,
      }));
    },
  }, async ({ bridge, config, control, requests }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    const started = await control('trial/start', page, cStartHeaders(C1));
    assert.equal(started.status, 200);
    const { workbench: { activeTrial } } = await started.json();
    const result = await identitySubmit(bridge, page, activeTrial, { replace: 'false' });
    assert.equal(result.status, 502);
    assert.deepEqual(await result.json(), { overallStatus: 'REJECT', publicErrorCode: 'UPSTREAM_PROTOCOL_ERROR' });
    const { upstreamGate, workbench } = await config();
    assert.equal(upstreamGate.recoveryRequired, true);
    assert.equal(upstreamGate.remoteCompletionUnverified, false);
    assert.equal(workbench.trials.at(-1).outcome, 'PROTOCOL_ERROR');
    assert.deepEqual(requests, [{ method: 'GET', url: '/diag/v1/health', bytes: 0 }]);
  });
  assert.deepEqual(upstreamRequests.map(({ method, url }) => [method, url]), [['GET', '/diag/v1/health']]);
  for (const [socket, chunks] of received) {
    const bytes = Buffer.concat(chunks);
    if (socket === upstreamRequests[0].socket) {
      const endOfHeaders = bytes.indexOf('\r\n\r\n');
      assert(endOfHeaders >= 0);
      assert.equal(bytes.length, endOfHeaders + 4, 'only the health request headers may reach its socket');
    } else assert.equal(bytes.length, 0, 'no HTTP bytes may reach a replacement connection');
  }
});

test('P2-F-R03: matching pose-rule health and receipt permit B2 while legacy A keeps strict comparison', async () => {
  await withExploratoryBridge({
    options: { diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE },
    responder: async (req, res) => {
      const receipt = req.url === '/diag/v1/liveness/analyze'
        ? { ...makeBReceipt(B2, { directionMatch: false }), diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE }
        : makeReceipt({ directionMatch: false });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    },
  }, async ({ config, control, submit, requests }) => {
    const page = randomUUID();
    assert.equal((await config()).diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);
    assert.equal((await control('page', page)).status, 200);
    const { workbench: { activeTrial: b } } = await (await control('trial/start', page, bStartHeaders(B2, 'NONE'))).json();
    const pad = await (await submit(page, b.trialId, 'NONE', { testType: B2 })).json();
    assert.equal(pad.diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);
    assert.equal(pad.workbenchTrial.outcome, 'PASS');
    const { workbench: { activeTrial: a } } = await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json();
    const legacy = await (await submit(page, a.trialId, 'TURN_LEFT')).json();
    assert.equal(legacy.diagnosticRuleVersion, undefined);
    assert.equal(legacy.workbenchTrial.outcome, 'SAME_FRAME_DISAGREEMENT');
    assert.deepEqual(requests.map(({ url }) => url), ['/diag/v1/health', '/diag/v1/liveness/analyze', '/diag/v1/analyze']);
  });
});

test('P2-F-R03: a mismatched or missing B/C analysis rule never exposes the structured upstream result', async () => {
  const cases = [
    [200, { ...makeBReceipt(B1), diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE }],
    [422, { ...makeBReceipt(B3, { pass: false }), diagnosticRuleVersion: undefined }],
    [200, { ...makeCReceipt(C1, 'ENROLL_SUCCESS'), diagnosticRuleVersion: undefined }],
    [503, { ...makeCReceipt(C2, 'SERVICE_UNAVAILABLE'), publicErrorCode: 'SERVICE_NOT_READY',
      diagnosticRuleVersion: 'unsafe/body/version/v9' }],
    [500, { ...makeCReceipt(C2, 'UNKNOWN_RESULT'), publicErrorCode: 'INTERNAL_ERROR',
      failureCategory: 'UPSTREAM_PROTOCOL_ERROR' }],
  ];
  let index = 0;
  await withExploratoryBridge({
    responder: async (req, res) => {
      if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"NO_TEMPLATE"}');
        return;
      }
      const [status, receipt] = cases[index++];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    },
  }, async ({ bridge, config, control, submit, requests, readLedger }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    for (const [, receipt] of cases) {
      const type = receipt.testType;
      const identity = [C1, C2].includes(type);
      const started = await control('trial/start', page, identity ? cStartHeaders(type) : bStartHeaders(type, 'TURN_LEFT'));
      assert.equal(started.status, 200);
      const { workbench: { activeTrial } } = await started.json();
      const result = identity ? await identitySubmit(bridge, page, activeTrial, type === C1 ? { replace: 'false' } : {})
        : await submit(page, activeTrial.trialId, 'TURN_LEFT', { testType: type });
      assert.equal(result.status, 502);
      assert.deepEqual(await result.json(), { overallStatus: 'REJECT', publicErrorCode: 'UPSTREAM_PROTOCOL_ERROR' });
      const { workbench, upstreamGate } = await config();
      assert.equal(upstreamGate.recoveryRequired, true);
      assert.equal(upstreamGate.remoteCompletionUnverified, false);
      assert.equal(workbench.trials.at(-1).outcome, 'PROTOCOL_ERROR');
      assert.equal(workbench.trials.at(-1).stopReason, 'UPSTREAM_PROTOCOL_ERROR');
      assert.equal((await fetch(`${bridge.origin}/bridge/diag/health`)).status, 200);
    }
    assert.equal(requests.filter(({ method, bytes }) => method === 'POST' && bytes > 0).length, cases.length);
    const { raw } = await readLedger();
    const exported = await (await fetch(`${bridge.origin}/bridge/workbench/export?format=json`)).text();
    for (const data of [raw, exported]) assert.doesNotMatch(data, /unsafe\/body|ENROLL_SUCCESS|SERVICE_NOT_READY/u);
  });
});

test('P2-F-R03: a page change during liveness health preflight never dispatches the old images', async () => {
  let entered;
  let release;
  const enteredHealth = new Promise((resolve) => { entered = resolve; });
  const healthMayFinish = new Promise((resolve) => { release = resolve; });
  await withExploratoryBridge({ healthRuleVersion: async () => {
    entered();
    await healthMayFinish;
    return DIAGNOSTIC_RULE_STRICT;
  } }, async ({ config, control, submit, requests }) => {
    const page = randomUUID();
    const replacement = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    const start = (owner) => control('trial/start', owner, bStartHeaders(B2, 'NONE'));
    const { workbench: { activeTrial } } = await (await start(page)).json();
    const pending = submit(page, activeTrial.trialId, 'NONE', { testType: B2 });
    try {
      await enteredHealth;
      assert.equal((await control('page', replacement)).status, 200);
      const { upstreamGate } = await config();
      assert.equal(upstreamGate.inFlight, 1);
      const blocked = await start(replacement);
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).publicErrorCode, 'D4_UPSTREAM_BUSY');
    } finally { release(); }
    const response = await pending;
    assert.equal(response.status, 502);
    assert.deepEqual(requests, [{ method: 'GET', url: '/diag/v1/health', bytes: 0 }]);
    assert.equal((await config()).upstreamGate.remoteCompletionUnverified, false);
  });
});

test('R01: Bridge defense-in-depth refuses upload and security-locks session when reviewed clientSummary has >1 face', async () => {
  await withExploratoryBridge({}, async ({ bridge, config, control, requests, readLedger }) => {
    const page = randomUUID();
    await control('page', page);
    const t1 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    const body = new FormData();
    body.append('expectedAction', 'TURN_LEFT');
    body.append('clientSummary', JSON.stringify([
      { frameIndex: 0, faceCount: 1 },
      { frameIndex: 1, faceCount: 2 },
    ]));
    for (let i = 0; i < 6; i++) {
      body.append('frames', new Blob([Uint8Array.of(255, 216, 255, 217)], { type: 'image/jpeg' }), `frame-00${i}.jpg`);
    }
    const res = await fetch(`${bridge.origin}/bridge/diag/analyze`, {
      method: 'POST',
      headers: { Origin: bridge.origin, 'X-D4-Page': page, 'X-D4-Trial-Id': t1 },
      body,
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).publicErrorCode, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 0);

    const cfg = await config();
    assert.equal(cfg.workbench.status, 'LOCKED');
    assert.equal(cfg.workbench.lockReason, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
    assert.equal(cfg.workbench.activeTrial, null);
    assert.equal((await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).status, 409);

    const { rows } = await readLedger();
    assert(rows.some((r) => r.kind === 'TRIAL_ABORTED' && r.stopReason === 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT'));
    assert(rows.some((r) => r.kind === 'SESSION_CLOSED' && r.status === 'LOCKED' && r.reason === 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT'));
  });
});

test('OPS2-R02: guarded reopen rechecks idleness, preserves the active page, and attaches once idle', async () => {
  let upstreamHealthStatus = 200;
  await withExploratoryBridge({ healthStatus: () => upstreamHealthStatus }, async ({ bridge, config, control, readLedger }) => {
    const original = randomUUID();
    const resumed = randomUUID();
    const observe = async () => (await fetch(`${bridge.origin}/bridge/config?view=browser-resume`)).json();
    const authority = async (page) => (await (await fetch(`${bridge.origin}/bridge/config`, {
      headers: { 'X-D4-Page': page },
    })).json()).pageAuthority;
    const initialConfig = await (await control('page', original)).json();
    upstreamHealthStatus = 503;
    assert.equal((await observe()).browserResume, 'UNAVAILABLE');
    upstreamHealthStatus = 200;
    assert.equal((await observe()).browserResume, 'READY');

    // The original page starts a trial after PowerShell's idle check.
    const trial = (await (await control('trial/start', original, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial;
    assert.equal((await observe()).browserResume, 'BUSY');
    const blocked = await control('page/resume', resumed);
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).publicErrorCode, 'D4_BROWSER_RESUME_BUSY');
    assert.equal((await config()).workbench.activeTrial.trialId, trial.trialId);
    assert.equal(await authority(original), true);
    assert.equal(await authority(resumed), false);
    assert(!(await readLedger()).rows.some((row) => row.kind === 'TRIAL_INTERRUPTED'));

    assert.equal((await control('trial/abort', original, {
      'X-D4-Trial-Id': trial.trialId, 'X-D4-Stop-Reason': 'OPERATOR_STOPPED', 'X-D4-Stop-Phase': 'FRONT',
    })).status, 200);
    const reopened = await (await control('page/resume', resumed)).json();
    assert.equal(reopened.pageAuthority, true);
    assert.equal(await authority(original), false);
    assert.equal(reopened.workbench.sessionId, initialConfig.workbench.sessionId);
    assert.equal(reopened.evidenceId, initialConfig.evidenceId);
  });
});

test('R02: decoupled upstream occupancy blocks concurrent analyze after in-flight trial interruption and requires health recovery, while ordinary rejects stay fast', async () => {
  let releaseSlowUpstream = null;
  let slowReached = null;
  const slowEntered = new Promise((resolve) => { slowReached = resolve; });
  let mode = 'slow';

  await withExploratoryBridge({
    responder: async (_req, res) => {
      if (mode === 'slow') {
        slowReached();
        await new Promise((resolve) => { releaseSlowUpstream = resolve; });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt({ pass: true })));
        return;
      }
      if (mode === 'reject') {
        res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt({ pass: false, errorCode: 'LIVENESS_FAILED' })));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt({ pass: true })));
    },
  }, async ({ bridge, config, control, submit, requests }) => {
    const page1 = randomUUID();
    const page2 = randomUUID();
    await control('page', page1);
    const t1 = (await (await control('trial/start', page1, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;

    // Kick off slow upstream submission (keep HTTP connection open while another page interrupts the trial)
    const slowSubmitPromise = submit(page1, t1, 'TURN_LEFT').catch(() => null);
    await slowEntered;
    const resumePage = randomUUID();
    const observeResume = async () => (await fetch(`${bridge.origin}/bridge/config?view=browser-resume`)).json();
    try {
      assert.equal((await observeResume()).browserResume, 'BUSY');
      assert.equal((await control('page/resume', resumePage)).status, 409);
      assert.equal((await config()).workbench.activeTrial.trialId, t1);
    } catch (error) {
      releaseSlowUpstream();
      await slowSubmitPromise;
      throw error;
    }

    // Reload interrupts & releases activeTrial while old upstream request is STILL in flight
    const afterReload = await (await control('page', page2)).json();
    assert.equal(afterReload.workbench.activeTrial, null);
    assert.equal(afterReload.upstreamGate.busy, true);
    assert.equal(afterReload.upstreamGate.inFlight, 1);
    try {
      assert.equal((await observeResume()).browserResume, 'BUSY');
      assert.equal((await control('page/resume', resumePage)).status, 409);
    } catch (error) {
      releaseSlowUpstream();
      await slowSubmitPromise;
      throw error;
    }

    // Starting a new trial while old upstream is still in flight MUST be rejected (no concurrent forward)
    const blockedStart = await control('trial/start', page2, { 'X-D4-Action': 'TURN_RIGHT' });
    assert.equal(blockedStart.status, 409);
    assert.equal((await blockedStart.json()).publicErrorCode, 'D4_UPSTREAM_BUSY');
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 1);

    // Health check while still busy reports upstreamBusy=true and does not clear gate
    const busyHealth = await (await fetch(`${bridge.origin}/bridge/diag/health`)).json();
    assert.equal(busyHealth.upstreamBusy, true);

    // Now let the old upstream request exit cleanly
    releaseSlowUpstream();
    await slowSubmitPromise;

    // After abnormal interruption, Bridge requires explicit health recovery before next start/submit
    const postExitCfg = await config();
    assert.equal(postExitCfg.upstreamGate.busy, false);
    assert.equal(postExitCfg.upstreamGate.recoveryRequired, true);
    assert.equal((await observeResume()).browserResume, 'UNAVAILABLE');
    assert.equal((await config()).upstreamGate.recoveryRequired, true);
    const blockedBeforeHealth = await control('trial/start', page2, { 'X-D4-Action': 'TURN_RIGHT' });
    assert.equal(blockedBeforeHealth.status, 409);
    assert.equal((await blockedBeforeHealth.json()).publicErrorCode, 'D4_UPSTREAM_RECOVERY_REQUIRED');

    // Explicit health recovery clears recoveryRequired
    const recoveredHealth = await fetch(`${bridge.origin}/bridge/diag/health`);
    assert.equal(recoveredHealth.status, 200);
    assert.equal((await recoveredHealth.json()).recoveryRequired, false);

    // Ordinary model REJECT (422 LIVENESS_FAILED) does NOT trigger recoveryRequired or session stop
    mode = 'reject';
    const t2 = (await (await control('trial/start', page2, { 'X-D4-Action': 'TURN_RIGHT' })).json()).workbench.activeTrial.trialId;
    assert.equal((await submit(page2, t2, 'TURN_RIGHT')).status, 422);
    assert.equal((await config()).upstreamGate.recoveryRequired, false);

    // Immediately start next trial without extra health ceremony -> PASS
    mode = 'pass';
    const t3 = (await (await control('trial/start', page2, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    assert.equal((await submit(page2, t3, 'TURN_LEFT')).status, 200);
    assert.equal(requests.filter((r) => r.url === '/diag/v1/analyze').length, 3);
  });
});

test('R03-1 & R03-4: summarizeExploratoryTrial preserves TRIAL_INTERRUPTED kind and strictly separates model reject, same-frame disagreement, upstream unavailable, and protocol error', () => {
  const realReject = summarizeExploratoryTrial({
    trialId: randomUUID(), number: 1, action: 'TURN_LEFT', httpStatus: 422,
    receipt: makeReceipt({ pass: false, errorCode: 'LIVENESS_FAILED' }), transportDurationMs: 80,
  });
  assert.equal(realReject.kind, 'TRIAL');
  assert.equal(realReject.overallResult, 'REJECT');
  assert.equal(realReject.outcome, 'GATE_FAILED');

  const sameFrameFail = summarizeExploratoryTrial({
    trialId: randomUUID(), number: 2, action: 'TURN_LEFT', httpStatus: 200,
    receipt: makeReceipt({ pass: true, directionMatch: false }), transportDurationMs: 90,
  });
  assert.equal(sameFrameFail.kind, 'TRIAL');
  assert.equal(sameFrameFail.overallResult, 'REJECT');
  assert.equal(sameFrameFail.outcome, 'SAME_FRAME_DISAGREEMENT');

  const upstream503 = summarizeExploratoryTrial({
    trialId: randomUUID(), number: 3, action: 'TURN_LEFT', httpStatus: 503,
    receipt: { overallStatus: 'REJECT', publicErrorCode: 'SERVICE_NOT_READY', gates: { quality: { status: 'NOT_RUN' } } },
    transportDurationMs: 40,
  });
  assert.equal(upstream503.kind, 'TRIAL_INTERRUPTED');
  assert.equal(upstream503.overallResult, 'UNKNOWN_RESULT');
  assert.equal(upstream503.outcome, 'UPSTREAM_UNAVAILABLE');
  assert.equal(upstream503.stopReason, 'UPSTREAM_UNREACHABLE');

  const protocol400 = summarizeExploratoryTrial({
    trialId: randomUUID(), number: 4, action: 'TURN_LEFT', httpStatus: 400,
    receipt: { overallStatus: 'REJECT', publicErrorCode: 'INVALID_REQUEST', gates: { quality: { status: 'NOT_RUN' } } },
    transportDurationMs: 25,
  });
  assert.equal(protocol400.kind, 'TRIAL_INTERRUPTED');
  assert.equal(protocol400.overallResult, 'UNKNOWN_RESULT');
  assert.equal(protocol400.outcome, 'PROTOCOL_ERROR');
  assert.equal(protocol400.stopReason, 'UPSTREAM_PROTOCOL_ERROR');

  const malformed = summarizeExploratoryTrial({
    trialId: randomUUID(), number: 5, action: 'TURN_LEFT', httpStatus: 200,
    receipt: null, transportDurationMs: 20, protocolError: true,
  });
  assert.equal(malformed.kind, 'TRIAL_INTERRUPTED');
  assert.equal(malformed.overallResult, 'UNKNOWN_RESULT');
  assert.equal(malformed.outcome, 'PROTOCOL_ERROR');

  const stats = computeWorkbenchStats([realReject, sameFrameFail, upstream503, protocol400, malformed]);
  assert.equal(stats.totalTrials, 5);
  assert.equal(stats.decidedTrials, 2);
  assert.equal(stats.rejectCount, 2);
  assert.equal(stats.gateFailedCount, 1);
  assert.equal(stats.sameFrameDisagreementCount, 1);
  assert.equal(stats.unknownResultCount, 3);
  assert.equal(stats.upstreamUnavailableCount, 1);
  assert.equal(stats.protocolErrorCount, 2);
});

test('R03-4: Bridge records PROTOCOL_ERROR when upstream returns malformed non-JSON response', async () => {
  await withExploratoryBridge({
    responder: async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('not-json');
    },
  }, async ({ bridge, config, control, submit, readLedger }) => {
    const page = randomUUID();
    await control('page', page);
    const t1 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    const res = await submit(page, t1, 'TURN_LEFT');
    assert.equal(res.status, 502);
    assert.equal((await res.json()).publicErrorCode, 'UPSTREAM_PROTOCOL_ERROR');

    const cfg = await config();
    assert.equal(cfg.workbench.trials[0].overallResult, 'UNKNOWN_RESULT');
    assert.equal(cfg.workbench.trials[0].outcome, 'PROTOCOL_ERROR');
    assert.equal(cfg.workbench.stats.rejectCount, 0);
    assert.equal(cfg.workbench.stats.protocolErrorCount, 1);
    assert.equal(cfg.upstreamGate.recoveryRequired, true);

    const { rows } = await readLedger();
    assert(rows.some((r) => r.kind === 'TRIAL_INTERRUPTED' && r.outcome === 'PROTOCOL_ERROR' && r.stopReason === 'UPSTREAM_PROTOCOL_ERROR'));

    // Recover via health check
    assert.equal((await fetch(`${bridge.origin}/bridge/diag/health`)).status, 200);
    assert.equal((await config()).upstreamGate.recoveryRequired, false);
  });
});

test('R03-5: TTL expiry releases active trial and writes both TRIAL_INTERRUPTED and SESSION_CLOSED records', async () => {
  const ledger = [];
  let now = 2_000_000;
  const run = createExploratoryRun(async (row) => ledger.push(row), {
    openedAtMs: now,
    sessionTtlMs: 10_000,
    nowMs: () => now,
  });
  const page = randomUUID();
  await run.attach(page);
  const t1 = await run.startTrial(page, 'TURN_LEFT');
  assert.equal(run.view().activeTrial.trialId, t1.trialId);

  now += 15_000;
  await run.ensureExpiryRecorded();

  assert.equal(run.view().status, 'EXPIRED');
  assert.equal(run.view().activeTrial, null);
  assert.equal(run.view().trials.length, 1);
  assert.equal(run.view().trials[0].overallResult, 'INTERRUPTED');
  assert.equal(run.view().trials[0].stopReason, 'SESSION_EXPIRED');
  assert.deepEqual(ledger.map((r) => r.kind), ['CAPTURE_STARTED', 'TRIAL_INTERRUPTED', 'SESSION_CLOSED']);
  assert.equal(ledger.at(-1).status, 'EXPIRED');
  assert.equal(ledger.at(-1).reason, 'SESSION_EXPIRED');

  // Idempotent on second call
  await run.ensureExpiryRecorded();
  assert.equal(ledger.length, 3);
});

test('R03-5: lost start acknowledgement releases orphaned trial when client disconnects mid-start', async () => {
  await withExploratoryBridge({}, async ({ bridge, config, control, readLedger }) => {
    const page = randomUUID();
    await control('page', page);

    // Send a trial/start request and abort the socket immediately after headers flush
    await new Promise((resolve) => {
      const req = request(`${bridge.origin}/bridge/workbench/trial/start`, {
        method: 'POST',
        headers: {
          Origin: bridge.origin,
          'X-D4-Page': page,
          'X-D4-Action': 'TURN_LEFT',
          'Content-Length': 0,
        },
      });
      req.on('error', () => resolve());
      req.on('response', () => resolve());
      req.end();
      setImmediate(() => req.destroy());
    });

    // Wait briefly for server close handler to finish writing any interruption record
    await new Promise((r) => setTimeout(r, 80));
    const cfg = await config();
    // Either the request never arrived before destroy OR it was cleanly interrupted and released
    if (cfg.workbench.activeTrial) {
      // If response had already been written before destroy, client can explicitly abort with the trialId
      await control('trial/abort', page, {
        'X-D4-Trial-Id': cfg.workbench.activeTrial.trialId,
        'X-D4-Stop-Reason': 'OPERATOR_STOPPED',
        'X-D4-Stop-Phase': 'STARTING',
      });
    }
    const nextStart = await control('trial/start', page, { 'X-D4-Action': 'TURN_RIGHT' });
    assert.equal(nextStart.status, 200);
    const { rows } = await readLedger();
    assert(rows.every((r) => r.kind !== 'SESSION_CLOSED'));
  });
});

test('Module B and C reject missing, swapped, or unknown versions against each exact runtime mode', () => {
  for (const type of [B1, C2]) {
    for (const mode of Object.keys(EXPECTED_VERSIONS)) {
      const report = type === B1 ? makeBReceipt(type) : makeCReceipt(type, 'MATCH');
      report.sampleMode = mode;
      report.versions = { ...EXPECTED_VERSIONS[mode] };
      const category = mode === 'SYNTHETIC_FIXTURE' ? mode : 'LIVE_HUMAN';
      const summarize = (receipt, sampleCategory = category) => summarizeExploratoryTrial({
        trialId: randomUUID(), number: 1, action: 'TURN_LEFT', httpStatus: 200,
        testType: type, sampleCategory, module: type === B1 ? 'B_LIVENESS' : 'C_ENROLL_VERIFY', receipt,
      });
      assert.equal(summarize(report).overallResult, 'PASS');
      assert.deepEqual(summarize(report).versions, EXPECTED_VERSIONS[mode]);
      assert.equal(summarize(report, category === 'LIVE_HUMAN' ? 'SYNTHETIC_FIXTURE' : 'APPROVED_NON_LIVE_SAMPLE').outcome,
        'PROTOCOL_ERROR');
      for (const key of Object.keys(report.versions)) {
        const wrong = { ...report.versions, [key]: 'syntactically-valid-but-not-pinned-v9' };
        const omitted = { ...report.versions };
        delete omitted[key];
        for (const versions of [wrong, omitted]) {
          const row = summarize({ ...report, versions });
          assert.equal(row.outcome, 'PROTOCOL_ERROR', key);
          assert.equal(row.versions ?? null, null);
          if (type === C2) assert.equal(row.identityComparisonStatus, 'NOT_RUN');
        }
      }
    }
  }
});

test('Module C identity counts are independent of A/B and exclude comparisons that never ran', () => {
  const nonDecisions = { ABORTED: 'ABORTED', UNKNOWN_RESULT: 'UNKNOWN_RESULT', SERVICE_UNAVAILABLE: 'UNKNOWN_RESULT' };
  const row = (testType, identityOutcome, extra = {}) => ({
    testType, module: 'C_ENROLL_VERIFY', identityOutcome, submitted: true,
    identityComparisonStatus: ['MATCH', 'NO_MATCH'].includes(identityOutcome) ? 'RAN' : 'NOT_RUN',
    overallResult: nonDecisions[identityOutcome] ?? (['MATCH', 'ENROLL_SUCCESS'].includes(identityOutcome) ? 'PASS' : 'REJECT'),
    ...extra,
  });
  const trials = [
    { testType: 'A_POSE_CAPTURE', overallResult: 'PASS' },
    { testType: B1, overallResult: 'PASS' },
    ...['ENROLL_SUCCESS', 'LIVENESS_REJECTED', 'TEMPLATE_ALREADY_EXISTS'].map((outcome) => row(C1, outcome)),
    ...['MATCH', 'NO_MATCH', 'LIVENESS_REJECTED', 'NO_TEMPLATE', 'TEMPLATE_EXPIRED', 'VERSION_MISMATCH',
      'ABORTED', 'UNKNOWN_RESULT', 'SERVICE_UNAVAILABLE'].map((outcome) => row(C2, outcome,
      outcome === 'LIVENESS_REJECTED' ? { identityComparisonStatus: 'RAN' } : {})),
    row(C2, 'UNKNOWN_RESULT', { overallResult: 'INTERRUPTED', stopReason: 'BRIDGE_INTERRUPTED' }),
  ];
  const events = [{ kind: 'TEMPLATE_CLEARED', timeUtc: new Date().toISOString(), reason: 'OPERATOR',
    plaintext: 'DO_NOT_LEAK' }];
  const report = computeWorkbenchStats(trials, events);
  assert.equal(report.decidedPassRate, null);
  assert.equal(report.overallSuccessRatio, null);
  assert.equal(report.byTestType[B1].decidedPassRate, 1);
  assert.deepEqual(report.identityStats, {
    enrollTotal: 3, enrollSuccessCount: 1, enrollLivenessRejectedCount: 1, enrollOtherFailCount: 1,
    verifyTotal: 10, verifyComparedCount: 2, matchCount: 1, noMatchCount: 1, verifyMatchRate: 0.5,
    verifyNotRunCount: 8, livenessRejectedCount: 1, noTemplateCount: 1, templateExpiredCount: 1,
    versionMismatchCount: 1, abortedCount: 1, interruptedCount: 1, unknownResultCount: 1,
    serviceUnavailableCount: 1, templateClearCount: 1,
  });
  const mixed = [...trials, row(C2, 'NO_MATCH', { sampleCategory: 'APPROVED_NON_LIVE_SAMPLE' })];
  assert.equal(computeWorkbenchStats(mixed, events).identityStats.verifyMatchRate, null);
  const json = formatSanitizedExport({}, [{ ...row(C2, 'MATCH'), similarity: 0.929, templateBytes: 'DO_NOT_LEAK' }], 'json', events);
  const csv = formatSanitizedExport({}, [row(C2, 'MATCH')], 'csv', events);
  assert.doesNotMatch(json, /similarity|0\.929|templateBytes|DO_NOT_LEAK|plaintext/u);
  assert.equal(JSON.parse(json).templateEvents[0].kind, 'TEMPLATE_CLEARED');
  const widths = csv.trimEnd().split('\r\n').map((line) => line.split(',').length);
  assert.equal(new Set(widths).size, 1, `CSV header, trial and event row widths differ: ${widths}`);
});

test('C-R01: Module C post-upload non-decisions remain distinct in receipts, ledger, history and export', async () => {
  const completedWithoutMatch = (outcome, category = outcome) => {
    const receipt = {
      ...makeCReceipt(C2, 'MATCH'), identityOutcome: outcome, failureCategory: category,
      identityComparisonStatus: 'NOT_RUN', templateId: null,
    };
    if (category === 'SAME_FRAME_DISAGREEMENT') receipt.sameFrameComparison.frames[1].directionSignMatches = false;
    return receipt;
  };
  const cases = [
    [200, makeCReceipt(C1, 'ABORTED'), 'ABORTED', 'ABORTED'],
    [200, completedWithoutMatch('ABORTED'), 'ABORTED', 'ABORTED'],
    [200, makeCReceipt(C2, 'UNKNOWN_RESULT'), 'UNKNOWN_RESULT', 'UNKNOWN_RESULT'],
    [200, completedWithoutMatch('UNKNOWN_RESULT', 'SAME_FRAME_DISAGREEMENT'), 'UNKNOWN_RESULT', 'SAME_FRAME_DISAGREEMENT'],
    [503, { ...makeCReceipt(C2, 'SERVICE_UNAVAILABLE'), publicErrorCode: 'SERVICE_NOT_READY' }, 'UNKNOWN_RESULT', 'UPSTREAM_UNAVAILABLE'],
    [200, makeCReceipt(C2, 'MATCH'), 'PASS', 'PASS'],
    [200, makeCReceipt(C2, 'NO_MATCH'), 'REJECT', 'NO_MATCH'],
  ];
  let responseIndex = 0;
  await withExploratoryBridge({
    responder: async (req, res) => {
      if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'NO_TEMPLATE' }));
        return;
      }
      const [status, receipt] = cases[responseIndex++];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    },
  }, async ({ bridge, control, config, readLedger }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    const expectedRows = [];
    const observation = ({ submitted, overallResult, outcome, fullLivenessChainCompleted,
      identityOutcome, identityComparisonStatus }) => ({
      submitted, overallResult, outcome, fullLivenessChainCompleted,
      identityOutcome, identityComparisonStatus,
    });
    for (const [status, receipt, overallResult, outcome] of cases) {
      const started = await control('trial/start', page, cStartHeaders(receipt.testType));
      assert.equal(started.status, 200);
      const { activeTrial } = (await started.json()).workbench;
      const result = await identitySubmit(bridge, page, activeTrial, receipt.testType === C1 ? { replace: 'false' } : {});
      assert.equal(result.status, status);
      const { workbenchTrial } = await result.json();
      const expected = {
        submitted: true, overallResult, outcome, fullLivenessChainCompleted: receipt.fullLivenessChainCompleted,
        identityOutcome: receipt.identityOutcome, identityComparisonStatus: receipt.identityComparisonStatus,
      };
      assert.deepEqual(observation(workbenchTrial), expected, `${receipt.testType}: ${outcome}`);
      expectedRows.push(expected);
      if (status === 503) assert.equal((await fetch(`${bridge.origin}/bridge/diag/health`)).status, 200);
    }
    const { workbench } = await config();
    assert.deepEqual(workbench.trials.map(observation), expectedRows);
    const { rows } = await readLedger();
    assert.deepEqual(rows.filter((row) => ['TRIAL', 'TRIAL_ABORTED', 'TRIAL_INTERRUPTED'].includes(row.kind)).map((row) => {
      const expectedKind = row.overallResult === 'ABORTED' ? 'TRIAL_ABORTED'
        : row.overallResult === 'UNKNOWN_RESULT' ? 'TRIAL_INTERRUPTED' : 'TRIAL';
      assert.equal(row.kind, expectedKind);
      return observation(row);
    }), expectedRows);
    const exported = await (await fetch(`${bridge.origin}/bridge/workbench/export?format=json`)).json();
    assert.deepEqual(exported.trials.map(observation), expectedRows);
    const { stats } = exported;
    assert.equal(stats.submittedTrials, 7);
    assert.equal(stats.decidedTrials, 2);
    assert.equal(stats.rejectCount, 1);
    assert.equal(stats.abortedCount, 2);
    assert.equal(stats.sameFrameDisagreementCount, 1);
    assert.equal(stats.identityStats.verifyComparedCount, 2);
    assert.equal(stats.identityStats.verifyMatchRate, 0.5);
    assert.equal(stats.identityStats.unknownResultCount, 2);
    assert.equal(stats.identityStats.serviceUnavailableCount, 1);
  });
});

test('C-R01: contradictory history cannot add a comparison or make unconfirmed counts negative', () => {
  const row = (identityOutcome, extra) => ({
    testType: C2, submitted: true, identityOutcome, identityComparisonStatus: 'RAN',
    overallResult: 'REJECT', outcome: 'NO_MATCH', ...extra,
  });
  const trials = [
    row('NO_MATCH', { outcome: 'SAME_FRAME_DISAGREEMENT' }),
    row('NO_MATCH', { failureCategory: 'SAME_FRAME_DISAGREEMENT' }),
    row('MATCH', { overallResult: 'UNKNOWN_RESULT', outcome: 'UPSTREAM_UNAVAILABLE' }),
    row('NO_MATCH', { submitted: false }),
    row('NO_MATCH', { identityComparisonStatus: 'NOT_RUN' }),
    row('ABORTED', { overallResult: 'INTERRUPTED', outcome: 'INTERRUPTED', stopReason: 'BRIDGE_INTERRUPTED' }),
  ];
  const { identityStats } = computeWorkbenchStats(trials);
  assert.equal(identityStats.verifyComparedCount, 0);
  assert.equal(identityStats.verifyNotRunCount, trials.length);
  assert.equal(identityStats.verifyMatchRate, null);
  assert.equal(identityStats.interruptedCount, 1);
  assert.equal(identityStats.unknownResultCount, 2);
  assert.equal(identityStats.serviceUnavailableCount, 1);
  assert.equal(computeWorkbenchStats([trials.at(-1)]).identityStats.unknownResultCount, 0);

  const legacy = [
    row('ABORTED', { outcome: 'ABORTED', failureCategory: 'ABORTED' }),
    row('UNKNOWN_RESULT', { outcome: 'UNKNOWN_RESULT', failureCategory: 'UNKNOWN_RESULT' }),
    row('NO_MATCH', { outcome: 'SAME_FRAME_DISAGREEMENT', failureCategory: 'SAME_FRAME_DISAGREEMENT' }),
    row('SERVICE_UNAVAILABLE', { outcome: 'UPSTREAM_UNAVAILABLE', failureCategory: 'INTERNAL_ERROR' }),
    row('UNKNOWN_RESULT', { outcome: 'PROTOCOL_ERROR', failureCategory: 'INTERNAL_ERROR' }),
  ];
  const { trials: projected, stats } = JSON.parse(formatSanitizedExport({}, legacy, 'json'));
  assert.deepEqual(projected.map(({ overallResult, outcome, identityOutcome }) => [overallResult, outcome, identityOutcome]), [
    ['ABORTED', 'ABORTED', 'ABORTED'],
    ['UNKNOWN_RESULT', 'UNKNOWN_RESULT', 'UNKNOWN_RESULT'],
    ['UNKNOWN_RESULT', 'SAME_FRAME_DISAGREEMENT', 'UNKNOWN_RESULT'],
    ['UNKNOWN_RESULT', 'UPSTREAM_UNAVAILABLE', 'SERVICE_UNAVAILABLE'],
    ['UNKNOWN_RESULT', 'PROTOCOL_ERROR', 'UNKNOWN_RESULT'],
  ]);
  assert(projected.every((row) => row.submitted && row.identityComparisonStatus === 'NOT_RUN'));
  assert.deepEqual(projected.map((row) => row.failureCategory), legacy.map((row) => row.failureCategory));
  assert.equal(stats.decidedTrials, 0);
  assert.equal(stats.rejectCount, 0);
  assert.equal(stats.identityStats.verifyComparedCount, 0);
});

test('Module C is locked in PREREGISTERED and browser requests cannot override session or category', async () => {
  await withExploratoryBridge({ options: { mode: 'preregistered' } }, async ({ bridge, control, requests }) => {
    const page = randomUUID();
    assert.equal((await control('trial/start', page, cStartHeaders(C1))).status, 404);
    for (const op of ['status', 'clear', 'enroll', 'verify']) {
      assert.equal((await identityControl(bridge, page, op)).status, 404, op);
    }
    assert.equal(requests.length, 0);
  });
  await withExploratoryBridge({}, async ({ bridge, control, requests }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    for (const category of ['LIVE_HUMAN', 'APPROVED_NON_LIVE_SAMPLE']) {
      assert.equal((await control('trial/start', page, cStartHeaders(C1, 'TURN_LEFT', category))).status, 400);
      assert.equal((await control('trial/start', page, cStartHeaders(C2, 'TURN_LEFT', category))).status, 400);
    }
    assert.equal((await control('trial/start', page, cStartHeaders(C2, 'NONE'))).status, 400);
    assert.equal((await identityControl(bridge, page, 'status', { query: `?sessionId=${randomUUID()}` })).status, 400);
    assert.equal((await identityControl(bridge, page, 'clear', { body: JSON.stringify({ sessionId: randomUUID() }) })).status, 413);
    const start = await control('trial/start', page, cStartHeaders(C1));
    assert.equal(start.status, 200);
    const { activeTrial } = (await start.json()).workbench;
    for (const options of [
      { replace: 'invalid' }, { replace: 'true', extra: { sessionId: randomUUID() } },
      { replace: 'false', extra: { sessionRemainingTtlSec: '99999' } },
      { replace: 'true', frameCount: 3 }, { replace: 'true', summary: [] },
      { replace: 'true', query: `?sessionId=${randomUUID()}` },
      { operation: 'verify' },
    ]) {
      assert((await identitySubmit(bridge, page, activeTrial, options)).status >= 400, JSON.stringify(options));
    }
    assert.equal(requests.length, 0);
  });
});

test('Module C Bridge injects one authoritative session, preserves known outcomes, and records clear separately', async () => {
  let authoritativeId;
  let upstreamToken;
  let generation = 0;
  let readLedger;
  const outcomes = ['NO_TEMPLATE', 'ENROLL_SUCCESS', 'MATCH', 'NO_MATCH', 'LIVENESS_REJECTED', 'TEMPLATE_ALREADY_EXISTS'];
  const reply = (res, status, payload) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  await withExploratoryBridge({
    options: { sessionTtlMs: 300_000 },
    responder: async (req, res, buf) => {
      assert.equal(req.headers['x-face-diag-token'], upstreamToken);
      assert.equal(req.headers['x-d4-page'], undefined);
      assert.equal(req.headers['x-d4-replace-existing'], undefined);
      if (req.method === 'GET') {
        assert.equal(req.url, `${IDENTITY_UPSTREAM}/status?sessionId=${authoritativeId}`);
        reply(res, 200, generation ? activeTemplate() : { status: 'NO_TEMPLATE' });
        return;
      }
      if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
        assert.deepEqual(JSON.parse(buf), { sessionId: authoritativeId });
        generation = 0;
        reply(res, 200, { status: 'NO_TEMPLATE' });
        return;
      }
      const type = req.url === `${IDENTITY_UPSTREAM}/enroll` ? C1 : C2;
      if (type === C2) assert.equal(req.url, `${IDENTITY_UPSTREAM}/verify`);
      const parts = await new Response(buf, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      assert.equal(parts.getAll('frames').length, 6);
      assert.deepEqual(parts.getAll('sessionId'), [authoritativeId]);
      assert.equal(parts.get('testType'), null);
      if (type === C1) {
        assert.deepEqual(parts.getAll('replaceExisting'), ['false']);
        const ttl = parts.get('sessionRemainingTtlSec');
        assert.match(ttl, /^\d+$/u);
        assert(Number(ttl) >= 1 && Number(ttl) <= 300);
      } else {
        assert.equal(parts.get('replaceExisting'), null);
        assert.equal(parts.get('sessionRemainingTtlSec'), null);
      }
      const { rows } = await readLedger();
      assert.equal(rows.at(-1).kind, 'TRIAL_STARTED');
      assert.equal(rows.at(-1).testType, type);
      const outcome = outcomes.shift();
      if (outcome === 'ENROLL_SUCCESS') generation++;
      reply(res, outcome === 'LIVENESS_REJECTED' ? 422 : 200, makeCReceipt(type, outcome));
    },
  }, async ({ bridge, config, control, readLedger: ledger, token }) => {
    upstreamToken = token;
    readLedger = ledger;
    const page = randomUUID();
    const attach = await control('page', page);
    assert.equal(attach.status, 200);
    authoritativeId = (await attach.json()).workbench.sessionId;
    const status = await identityControl(bridge, page, 'status');
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { status: 'NO_TEMPLATE' });
    const wrongPage = await identityControl(bridge, randomUUID(), 'status');
    assert(wrongPage.status >= 400);
    const trial = async (type, outcome, action = 'TURN_LEFT') => {
      const start = await control('trial/start', page, cStartHeaders(type, action));
      assert.equal(start.status, 200);
      const { activeTrial } = (await start.json()).workbench;
      const result = await identitySubmit(bridge, page, activeTrial, type === C1 ? { replace: 'false' } : {});
      assert.equal(result.status, outcome === 'LIVENESS_REJECTED' ? 422 : 200);
      assert.match(result.headers.get('cache-control'), /no-store/u);
      const observed = await result.json();
      assert.equal(observed.identityOutcome, outcome);
      assert.equal(observed.workbenchTrial.identityOutcome, outcome);
      assert.deepEqual(observed.workbenchTrial.versions, EXPECTED_VERSIONS.SYNTHETIC_FIXTURE);
      assert.equal(observed.workbenchTrial.identityComparisonStatus, ['MATCH', 'NO_MATCH'].includes(outcome) ? 'RAN' : 'NOT_RUN');
      assert.equal(observed.fullAuthEligible, false);
      assert.equal(observed.notProductionAuth, true);
    };
    await trial(C2, 'NO_TEMPLATE');
    await trial(C1, 'ENROLL_SUCCESS');
    const active = await identityControl(bridge, page, 'status');
    assert.equal(active.status, 200);
    assert.equal((await active.json()).templateId, TEMPLATE_ID);
    await trial(C2, 'MATCH');
    await trial(C2, 'NO_MATCH');
    await trial(C2, 'LIVENESS_REJECTED', 'TURN_RIGHT');
    await trial(C1, 'TEMPLATE_ALREADY_EXISTS');
    assert.equal(outcomes.length, 0);
    const cleared = await identityControl(bridge, page, 'clear');
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).status, 'NO_TEMPLATE');
    const { workbench } = await config();
    assert.equal(workbench.trials.length, 6);
    assert.equal(workbench.stats.identityStats.verifyMatchRate, 0.5);
    assert.equal(workbench.stats.identityStats.verifyNotRunCount, 2);
    assert.equal(workbench.stats.identityStats.templateClearCount, 1);
    const { raw, rows } = await readLedger();
    assert.equal(rows.filter((row) => row.kind === 'TRIAL').length, 6);
    assert.equal(rows.filter((row) => row.kind === 'TEMPLATE_CLEARED').length, 1);
    assert.doesNotMatch(raw, /sessionRemainingTtlSec|replaceExisting|"template":|"embedding":|"publicSimilarity":/u);
    assert(!raw.includes(upstreamToken));
  });
});

test('Module C Bridge refuses sensitive upstream fields and malformed version receipts', async () => {
  const fields = ['matchScore', 'similarity', 'cosine', 'distance', 'plainText', 'templateBytes', 'myEmbedding'];
  let field;
  await withExploratoryBridge({
    responder: async (_req, res) => {
      const report = makeCReceipt(C2, 'MATCH');
      if (field) report.gates.continuity[field] = 0.875;
      else report.versions.modelVersion = 'unexpected-v9';
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(report));
    },
  }, async ({ bridge, config, control, readLedger }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    for (field of [...fields, null]) {
      const start = await control('trial/start', page, cStartHeaders(C2));
      assert.equal(start.status, 200);
      const { activeTrial } = (await start.json()).workbench;
      const result = await identitySubmit(bridge, page, activeTrial);
      assert.equal(result.status, 502, field);
      assert.deepEqual(await result.json(), { overallStatus: 'REJECT', publicErrorCode: 'UPSTREAM_PROTOCOL_ERROR' });
      assert.equal((await config()).upstreamGate.recoveryRequired, true);
      assert.equal((await fetch(`${bridge.origin}/bridge/diag/health`)).status, 200);
    }
    const { raw, rows } = await readLedger();
    assert.equal(rows.filter((row) => row.kind === 'TRIAL_INTERRUPTED').length, fields.length + 1);
    assert(rows.filter((row) => row.kind === 'TRIAL_INTERRUPTED').every((row) => row.identityComparisonStatus === 'NOT_RUN'));
    for (const forbidden of [...fields, '0.875', 'unexpected-v9']) assert(!raw.includes(forbidden));
  });
});

test('Module C terminal session close or R01 safety lock clears the upstream template once', async () => {
  for (const terminal of ['SESSION_CLOSED', 'SECURITY_LOCK']) {
    let authoritativeId;
    let cleared = 0;
    let enrolled = false;
    await withExploratoryBridge({
      responder: async (req, res, buf) => {
        if (req.url === `${IDENTITY_UPSTREAM}/enroll`) {
          assert.equal(enrolled, false);
          enrolled = true;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeCReceipt(C1, 'ENROLL_SUCCESS')));
        } else {
          assert.equal(req.url, `${IDENTITY_UPSTREAM}/clear`);
          assert.deepEqual(JSON.parse(buf), { sessionId: authoritativeId });
          assert.equal(enrolled, true);
          enrolled = false;
          cleared++;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'NO_TEMPLATE' }));
        }
      },
    }, async ({ bridge, config, control, requests, readLedger }) => {
      const page = randomUUID();
      const attach = await control('page', page);
      assert.equal(attach.status, 200);
      authoritativeId = (await attach.json()).workbench.sessionId;
      const start = await control('trial/start', page, cStartHeaders(C1));
      assert.equal(start.status, 200);
      const { activeTrial } = (await start.json()).workbench;
      const enroll = await identitySubmit(bridge, page, activeTrial, { replace: 'false' });
      assert.equal(enroll.status, 200);
      assert.equal((await enroll.json()).identityOutcome, 'ENROLL_SUCCESS');
      assert.equal(enrolled, true);
      if (terminal === 'SESSION_CLOSED') {
        assert.equal((await control('session/close', page)).status, 200);
      } else {
        const verify = await control('trial/start', page, cStartHeaders(C2));
        assert.equal(verify.status, 200);
        const pending = (await verify.json()).workbench.activeTrial;
        const multiFace = await identitySubmit(bridge, page, pending, {
          summary: Array.from({ length: 6 }, (_, frameIndex) => ({ frameIndex, faceCount: frameIndex === 1 ? 2 : 1 })),
        });
        assert.equal(multiFace.status, 409);
        assert.equal((await multiFace.json()).publicErrorCode, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
        assert(!requests.some((r) => r.url === `${IDENTITY_UPSTREAM}/verify`));
      }
      assert.equal(enrolled, false);
      assert.equal(cleared, 1);
      assert.equal((await config()).workbench.status, terminal === 'SESSION_CLOSED' ? 'CLOSED' : 'LOCKED');
      assert.equal((await control('trial/start', page, cStartHeaders(C2))).status, 409);
      assert.equal((await identityControl(bridge, page, 'status')).status, 409);
      assert.equal((await identityControl(bridge, page, 'clear')).status, 409);
      const { raw, rows } = await readLedger();
      const events = rows.filter((row) => row.kind === 'TEMPLATE_CLEARED');
      assert.equal(events.length, 1);
      assert.equal(events[0].reason, terminal);
      assert.doesNotMatch(raw, /"template":|"templateBytes":|"embedding":|"vector":|"similarity":/u);
    });
    assert.equal(cleared, 1, 'closing the Bridge must not repeat a confirmed upstream clear');
  }
});

test('Module C close during enroll suppresses the late receipt and rechecks the upstream clear', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const clearedAgain = Promise.withResolvers();
  let authoritativeId;
  let clearCalls = 0;
  let upstreamHasTemplate = false;
  await withExploratoryBridge({
    responder: async (req, res, buf) => {
      if (req.url === `${IDENTITY_UPSTREAM}/enroll`) {
        entered.resolve();
        await release.promise;
        upstreamHasTemplate = true;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeCReceipt(C1, 'ENROLL_SUCCESS')));
      } else {
        assert.equal(req.url, `${IDENTITY_UPSTREAM}/clear`);
        assert.deepEqual(JSON.parse(buf), { sessionId: authoritativeId });
        if (clearCalls === 0) assert.equal(upstreamHasTemplate, false);
        else assert.equal(upstreamHasTemplate, true);
        clearCalls++;
        upstreamHasTemplate = false;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'NO_TEMPLATE' }));
        if (clearCalls === 2) clearedAgain.resolve();
      }
    },
  }, async ({ bridge, config, control, readLedger }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    authoritativeId = (await config()).workbench.sessionId;
    const start = await control('trial/start', page, cStartHeaders(C1));
    assert.equal(start.status, 200);
    const { activeTrial } = (await start.json()).workbench;
    const pending = identitySubmit(bridge, page, activeTrial, { replace: 'false' });
    let close;
    try {
      await entered.promise;
      close = await control('session/close', page);
      assert.equal(clearCalls, 1);
    } finally { release.resolve(); }
    assert.equal(close.status, 200);
    const late = await pending;
    assert.equal(late.status, 409);
    assert.doesNotMatch(await late.text(), /ENROLL_SUCCESS|templateId/u);
    await clearedAgain.promise;
    const deadline = Date.now() + 1000;
    let history;
    do {
      history = (await config()).workbench;
      if (history.templateEvents.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    assert.equal(clearCalls, 2);
    assert.equal(upstreamHasTemplate, false);
    assert.equal(history.status, 'CLOSED');
    assert.equal(history.templateEvents.length, 1);
    const { raw, rows } = await readLedger();
    assert.equal(rows.filter((row) => row.kind === 'TEMPLATE_CLEARED').length, 1);
    assert.equal(rows.filter((row) => row.kind === 'TRIAL_INTERRUPTED').length, 1);
    assert.doesNotMatch(raw, /ENROLL_SUCCESS|0123456789abcdef0123456789abcdef/u);
  });
});

test('OPS.2 requires per-session real-input scope, bounds session settings, and records a distinct ledger at the trial limit', async () => {
  await withExploratoryBridge({ options: { allowCamera: true } }, async ({ bridge, config, control, readLedger, token }) => {
    const page = randomUUID();
    assert.equal((await control('page', page)).status, 200);
    const first = await config();
    assert.equal(first.operatorScope.subjectScope, 'SELF_ONLY');
    assert.equal(first.operatorScope.confirmed, false);
    assert.equal(first.serverModels.modelVersion, 'r02-bundle-v1');
    const start = () => control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' });
    const premature = await start();
    assert.equal(premature.status, 409);
    assert.equal((await premature.json()).publicErrorCode, 'D4_SCOPE_NOT_CONFIRMED');
    const valid = { subjectScope: 'SELF_ONLY', sessionTtlMin: 5, maxTrials: 1 };
    const confirm = (data = valid, headers) => opsSession(bridge, page, 'confirm-scope', data, headers);
    const denied = await confirm({ ...valid, subjectScope: 'OTHER_PERSON' });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).publicErrorCode, 'D4_SCOPE_REQUIRES_SEPARATE_ADMISSION');
    for (const changes of [{ sessionTtlMin: 4 }, { sessionTtlMin: 721 }, { maxTrials: 0 },
      { maxTrials: 501 }, { maxTrials: '3' }, { other: 1 }, { other: 'x'.repeat(513) }]) {
      assert.equal((await confirm({ ...valid, ...changes })).ok, false);
    }
    assert.equal((await confirm(valid, { Origin: 'https://not-the-bridge.invalid' })).ok, false);
    assert.equal((await confirm(valid, { 'X-Face-Diag-Token': token })).ok, false);
    assert.equal((await confirm(valid, { 'X-D4-Page': 'invalid' })).ok, false);
    assert.equal((await confirm()).status, 200);
    const confirmed = await config();
    assert.equal(confirmed.operatorScope.confirmed, true);
    assert(Number.isFinite(Date.parse(confirmed.operatorScope.confirmedAtUtc)));
    assert.equal(confirmed.workbench.maxTrials, 1);
    assert.equal((await confirm({ ...valid, maxTrials: 100 })).ok, false);
    const otherSample = await control('trial/start', page, bStartHeaders(B2, 'NONE', 'APPROVED_NON_LIVE_SAMPLE'));
    assert.equal(otherSample.ok, false);
    assert.equal((await config()).workbench.trialCount, 0);
    const activeNew = await opsSession(bridge, page, 'new', { sessionTtlMin: 6, maxTrials: 2 });
    assert.equal(activeNew.status, 409);
    assert.equal((await activeNew.json()).publicErrorCode, 'D4_SESSION_STILL_ACTIVE');
    const trial = (await (await start()).json()).workbench.activeTrial;
    assert(trial);
    assert.equal((await control('trial/abort', page, {
      'X-D4-Trial-Id': trial.trialId, 'X-D4-Stop-Reason': 'OPERATOR_STOPPED', 'X-D4-Stop-Phase': 'FRONT',
    })).status, 200);

    const original = await readLedger(first.evidenceId);
    const receipt = original.rows.find((row) => row.kind === 'OPERATOR_SCOPE_CONFIRMED');
    assert.equal(receipt.sessionId, first.workbench.sessionId);
    assert.equal(receipt.subjectScope, 'SELF_ONLY');
    assert.equal(receipt.allowCamera, true);
    assert.equal(receipt.sessionTtlMin, 5);
    assert.equal(receipt.maxTrials, 1);
    assert.equal(receipt.countsTowardFormalCp, false);
    assert.equal(original.rows.find((row) => row.kind === 'SESSION_CLOSED').reason, 'MAX_TRIALS_REACHED');
    assert(!original.raw.includes(token));
    assert.equal((await opsSession(bridge, page, 'new', { sessionTtlMin: 6, maxTrials: 501 })).ok, false);
    const newResponse = await opsSession(bridge, page, 'new', { sessionTtlMin: 6, maxTrials: 2 });
    assert.equal(newResponse.status, 200);
    const next = await config();
    assert.equal(next.workbench.status, 'ACTIVE');
    assert.notEqual(next.evidenceId, first.evidenceId);
    assert.notEqual(next.workbench.sessionId, first.workbench.sessionId);
    assert.equal(next.workbench.maxTrials, 2);
    assert.deepEqual(next.workbench.trials, []);
    assert.equal(next.operatorScope.confirmed, false);
    assert.equal((await start()).status, 409);
    assert.equal((await readLedger(first.evidenceId)).raw, original.raw);
    assert.deepEqual((await readLedger(next.evidenceId)).rows.map((row) => row.kind), ['SESSION_OPENED']);
  });
});

test('OPS.2 refuses a new session after a bystander safety lock', async () => {
  await withExploratoryBridge({}, async ({ bridge, config, control }) => {
    const page = randomUUID();
    await control('page', page);
    const first = await config();
    const start = await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' });
    const id = (await start.json()).workbench.activeTrial.trialId;
    const response = await control('trial/abort', page, {
      'X-D4-Trial-Id': id, 'X-D4-Stop-Reason': 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT',
      'X-D4-Stop-Phase': 'FRONT',
    });
    assert.equal(response.status, 200);
    const denial = await opsSession(bridge, page, 'new', { sessionTtlMin: 5, maxTrials: 1 });
    assert.equal(denial.status, 409);
    assert.equal((await denial.json()).publicErrorCode, 'D4_SECURITY_LOCKED');
    const locked = await config();
    assert.equal(locked.bridgeSecurityLocked, true);
    assert.equal(locked.workbench.status, 'LOCKED');
    assert.equal(locked.evidenceId, first.evidenceId);
  });
});

test('OPS.2 named-pipe shutdown rejects new operations, waits for a submitted trial, and flushes evidence', {
  skip: process.platform !== 'win32' && 'Windows named pipe',
  timeout: 9000,
}, async () => {
  const controlPipe = `yixun-face-bridge-${randomUUID()}`;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let clearCalls = 0;
  await withExploratoryBridge({
    options: { controlPipe },
    responder: async (req, res) => {
      if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
        clearCalls++;
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"NO_TEMPLATE"}');
        return;
      }
      entered.resolve();
      await release.promise;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt()));
    },
  }, async ({ bridge, config, control, submit, readLedger, token }) => {
    const page = randomUUID();
    await control('page', page);
    const active = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial;
    const pending = submit(page, active.trialId, active.action);
    await entered.promise;
    const { pipe, receipt: stopped } = sendShutdown(controlPipe);
    try {
      const deadline = Date.now() + 2000;
      while (!(await config()).shuttingDown && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.equal((await config()).shuttingDown, true);
      assert.equal((await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).status, 503);
      assert.equal((await opsSession(bridge, page, 'new', { sessionTtlMin: 5, maxTrials: 1 })).status, 503);
      release.resolve();
      assert.equal((await pending).status, 200);
      const { result: receipt, raw } = await stopped;
      assert.equal(receipt.status, 'SHUTDOWN_COMPLETE');
      assert.equal(receipt.inFlightSettled, true);
      assert.equal(receipt.templateCleared, true);
      assert.equal(receipt.evidenceFlushed, true);
      assert.equal(receipt.remoteCompletionUnverified, false);
      assert.equal(clearCalls, 1);
      assert(!raw.includes(token));
      const { rows } = await readLedger();
      assert(rows.some((row) => row.kind === 'TRIAL' && row.overallResult === 'PASS'));
      assert(rows.some((row) => row.kind === 'SESSION_CLOSED' && row.reason === 'BRIDGE_SHUTDOWN'));
    } finally {
      release.resolve();
      pipe.destroy();
      await Promise.allSettled([pending, stopped]);
    }
  });
});

test('OPS.2 shutdown receipt does not claim a hung remote request completed', {
  skip: process.platform !== 'win32' && 'Windows named pipe',
  timeout: 20_000,
}, async () => {
  const controlPipe = `yixun-face-bridge-${randomUUID()}`;
  const entered = Promise.withResolvers();
  await withExploratoryBridge({
    options: { controlPipe },
    responder: async (req, res) => {
      if (req.url === `${IDENTITY_UPSTREAM}/clear`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"NO_TEMPLATE"}');
      } else entered.resolve(); // Keep the socket open without sending any HTTP response.
    },
  }, async ({ config, control, submit, readLedger }) => {
    const page = randomUUID();
    await control('page', page);
    const active = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial;
    const pending = submit(page, active.trialId, active.action).then((r) => r.status, () => null);
    await entered.promise;
    assert.equal((await config()).upstreamGate.inFlight, 1);
    const { pipe, receipt } = sendShutdown(controlPipe);
    try {
      const { result } = await receipt;
      assert.equal(result.inFlightSettled, false);
      assert.equal(result.remoteCompletionUnverified, true);
      assert.equal(result.evidenceFlushed, true);
      assert.notEqual(await pending, 200);
      const { rows } = await readLedger();
      assert(rows.some((row) => row.kind === 'TRIAL_INTERRUPTED' && row.submitted
        && row.overallResult === 'UNKNOWN_RESULT'));
      assert(rows.some((row) => row.kind === 'SESSION_CLOSED'));
    } finally { pipe.destroy(); }
  });
});

const BUSINESS_ROOT = '/bridge/business/';
const BUSINESS_TEST_CHALLENGE = randomBytes(32).toString('base64url');
const BUSINESS_PROOF_PATH = '/_d1/instance';
const BUSINESS_PROFILE = 'ISOLATED_H2';
const MYSQL_PROFILE = 'ISOLATED_MYSQL';
const MYSQL_DIGEST = createHash('sha256').update('isolated synthetic MySQL fixture').digest('hex');
const BUSINESS_UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
const BUSINESS_HEALTH = { database: 'UP', revocationMode: 'SINGLE_INSTANCE_LOCAL', revocationStoreStatus: 'LOCAL_MEMORY' };

function makeBusinessIdentity() {
  return { secret: randomBytes(32).toString('base64url'), instanceId: randomUUID(), pid: process.pid };
}

// Build the wire proof independently of Bridge code so the transport test checks the actual contract.
function businessProof(identity, nonce, port, operationId, operationState, profile = BUSINESS_PROFILE) {
  const { instanceId, pid } = identity;
  const address = '127.0.0.1';
  const proof = createHmac('sha256', Buffer.from(identity.secret, 'base64url')).update([
    'D1-HARNESS-V1', nonce, instanceId, String(pid), address, String(port), profile, operationId ?? '-', operationState,
  ].join('\n'), 'utf8').digest('hex');
  return { instanceId, pid, address, port, profile, operationState, proof };
}

function mysqlBusinessProof(identity, nonce, port, operationId, operationState) {
  const { instanceId, pid, configDigest } = identity;
  const address = '127.0.0.1';
  const proof = createHmac('sha256', Buffer.from(identity.secret, 'base64url')).update(
    `D2-HARNESS-V1\n${nonce}\n${instanceId}\n${pid}\n${address}\n${port}\n${MYSQL_PROFILE}\n${configDigest}\n${operationId ?? '-'}\n${operationState}`,
    'utf8',
  ).digest('hex');
  return { instanceId, pid, address, port, profile: MYSQL_PROFILE, configDigest, operationState, proof };
}

function writeBusinessProof(res, proof, headers = {}) {
  res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(proof));
}

async function businessError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).publicErrorCode, code);
}

function businessUpload({ frames = 3, mime = 'image/jpeg', bytes = [255, 216, 255, 217], login = true, extra = [] } = {}) {
  const form = new FormData();
  form.append('challengeId', BUSINESS_TEST_CHALLENGE);
  if (login) form.append('username', 'viewer');
  for (let i = 0; i < frames; i++) form.append('frames', new Blob([Uint8Array.from(bytes)], { type: mime }), `f-${i}.jpg`);
  for (const [key, value] of extra) form.append(key, value);
  return form;
}

function businessApiResponse(res, status, data, extra = {}) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({
    code: status, message: 'not forwarded', data, timestamp: Date.now(), ...extra,
  }));
}

async function withBusinessBridge(responder, check, options = {}, upstream = {}) {
  const calls = [];
  const proofs = [];
  const traffic = [];
  const profile = options.businessProfile ?? BUSINESS_PROFILE;
  const mysql = profile === MYSQL_PROFILE;
  const identity = options.businessIdentity ?? { ...makeBusinessIdentity(), ...(mysql ? { configDigest: MYSQL_DIGEST } : {}) };
  const proofBySocket = new WeakMap();
  const java = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (req.url === BUSINESS_PROOF_PATH) {
        const nonce = req.headers['x-d1-nonce'];
        const operationId = req.headers['x-d1-operation-id'];
        const cleanHeaders = req.method === 'GET' && body.length === 0 && !('authorization' in req.headers)
          && !('x-face-diag-token' in req.headers) && !('x-d4-page' in req.headers)
          && /^[A-Za-z0-9_-]{43}$/u.test(nonce ?? '') && (operationId === undefined || BUSINESS_UUID.test(operationId));
        const payload = (mysql ? mysqlBusinessProof : businessProof)(identity, nonce, req.socket.localPort, operationId,
          operationId === undefined ? 'NONE' : (upstream.operationState?.(operationId) ?? 'UNKNOWN'));
        const earlierProof = proofBySocket.get(req.socket);
        const entry = { nonce, operationId, cleanHeaders, proof: payload.proof,
          sameSocketAsNonceProof: Boolean(earlierProof && earlierProof.operationId === undefined) };
        proofs.push(entry);
        proofBySocket.set(req.socket, entry);
        if (upstream.respondToProof) await upstream.respondToProof({ req, res, payload, identity, java, nonce });
        else writeBusinessProof(res, payload);
        return;
      }
      calls.push({ method: req.method, url: req.url });
      const previousProof = proofBySocket.get(req.socket);
      proofBySocket.delete(req.socket);
      traffic.push({ proof: previousProof, operationId: req.headers['x-d1-operation-id'],
        leakedNonce: 'x-d1-nonce' in req.headers });
      await responder(req, res, body);
    } catch {
      if (!res.headersSent && !res.destroyed) businessApiResponse(res, 500, null);
      else res.destroy();
    }
  });
  try {
    await new Promise((resolve, reject) => { java.once('error', reject); java.listen(0, '127.0.0.1', resolve); });
    await withExploratoryBridge({
      options: { businessUpstream: `http://127.0.0.1:${java.address().port}`,
        businessProfile: profile, businessIdentity: identity, ...options },
    }, async (fixture) => {
      const page = randomUUID();
      const call = (route, {
        method = 'GET', data, body, headers = {}, who = page, origin = fixture.bridge.origin, signal,
      } = {}) =>
        fetch(fixture.bridge.origin + BUSINESS_ROOT + route, {
          method, redirect: 'manual', signal,
          headers: { ...(origin === null ? {} : { Origin: origin }), 'X-D4-Page': who,
            ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
          body: data === undefined ? body : JSON.stringify(data),
        });
      await check({ ...fixture, page, call, calls, identity, proofs, traffic });
      assert(proofs.every((entry) => entry.cleanHeaders), 'Bridge proof must never carry business credentials');
      assert.equal(new Set(proofs.map(({ nonce }) => nonce)).size, proofs.length, 'Proof nonces must not be reused');
      assert(traffic.every((entry, index) => entry.proof && !entry.leakedNonce
        && (calls[index].method === 'POST' ? BUSINESS_UUID.test(entry.operationId ?? '') : entry.operationId === undefined)),
      'Every forwarded request must use its authenticated socket, and every POST must have an operation ID');
    });
  } finally {
    java.closeAllConnections();
    await new Promise((resolve) => java.close(resolve));
  }
}

test('D: business options require an exploratory mode, a paired profile, and a separate literal loopback port', async () => {
  const token = randomBytes(32).toString('base64url');
  const address = 'http://127.0.0.1:18790';
  const identity = makeBusinessIdentity();
  for (const settings of [
    { businessUpstream: address }, { businessProfile: 'ISOLATED_H2' },
    { businessIdentity: identity },
    { businessUpstream: address, businessProfile: BUSINESS_PROFILE },
    ...['PROD', 'ISOLATED_MYSQL', 'FACE_MOCK'].map((businessProfile) =>
      ({ businessUpstream: address, businessProfile, businessIdentity: identity })),
    ...['http://127.0.0.1:8879', 'http://localhost:18790', 'http://127.0.0.1:18790/health'].map((businessUpstream) =>
      ({ businessUpstream, businessProfile: BUSINESS_PROFILE, businessIdentity: identity })),
    ...[{ secret: 'bad' }, { instanceId: 'bad' }, { pid: 0 }].map((invalidIdentity) =>
      ({ businessUpstream: address, businessProfile: BUSINESS_PROFILE, businessIdentity: { ...identity, ...invalidIdentity } })),
    { businessUpstream: address, businessProfile: BUSINESS_PROFILE, businessIdentity: identity, mode: 'preregistered' },
  ]) {
    await assert.rejects(startDiagnosticsBridge({ port: 0, token, mode: 'exploratory', ...settings }), /D4_INVALID_OPTIONS/u);
  }
  for (const [mode, status, reason] of [
    ['exploratory', 503, 'BUSINESS_UPSTREAM_NOT_CONFIGURED'],
    ['preregistered', 404, 'PREREGISTERED_MODE_LOCKED'],
  ]) {
    await withExploratoryBridge({ options: { mode } }, async ({ bridge, config, requests }) => {
      assert.deepEqual((await config()).businessAuth, { enabled: false, profile: null, reason });
      const response = await fetch(bridge.origin + BUSINESS_ROOT + 'health');
      assert.equal(response.status, status);
      assert.equal(requests.length, 0);
    });
  }
});

test('D: business routes require current page, exact same origin and fixed paths; health is forward-only', async () => {
  await withBusinessBridge((req, res) => businessApiResponse(res, 200, {
    database: 'DOWN', revocationMode: 'DURABLE_DB_REQUIRED', revocationStoreStatus: 'DB_PRIMARY_DOWN',
  }), async ({ call, calls, config, control, page }) => {
    assert.deepEqual((await config()).businessAuth, { enabled: true, profile: 'ISOLATED_H2', reason: null });
    assert.equal((await call('health')).status, 409);
    assert.equal((await control('page', page)).status, 200);
    for (const [route, options, expected] of [
      ['health', { who: randomUUID() }, 409],
      ['health', { origin: null }, 403],
      ['health', { origin: '', headers: { 'Sec-Fetch-Site': 'same-origin' } }, 403],
      ['health', { origin: 'http://127.0.0.1:1111' }, 403],
      ['health', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
      ['health', { headers: { 'X-Face-Diag-Token': '' } }, 403],
      ['health?baseUrl=ignored', {}, 400],
      ['health', { headers: { Authorization: 'Bearer caller' } }, 400],
      ['health', { headers: { 'X-D1-Nonce': 'caller' } }, 400],
      ['health', { headers: { 'X-D1-Operation-Id': randomUUID() } }, 400],
      ['health', { method: 'POST', origin: null, headers: { 'Sec-Fetch-Site': 'same-origin' } }, 403],
      ['health', { method: 'POST' }, 404],
      ['auth/anything', {}, 404],
    ]) {
      assert.equal((await call(route, options)).status, expected);
    }
    assert.equal(calls.length, 0);
    const health = await call('health', { origin: null, headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).data.database, 'DOWN');
    assert.deepEqual(calls, [{ method: 'GET', url: '/api/health' }]);
  });
});

for (const [label, respondToProof] of [
  ['signed claims for another loopback port', ({ res, req, identity, nonce }) => {
    const wrongPort = req.socket.localPort === 1 ? 2 : 1;
    writeBusinessProof(res, businessProof(identity, nonce, wrongPort, undefined, 'NONE'));
  }],
  ['ordinary loopback service with UP health', ({ res }) => res.writeHead(404).end()],
  ['signed claims for a different profile', ({ res, req, identity, nonce }) => {
    writeBusinessProof(res, businessProof(identity, nonce, req.socket.localPort, undefined, 'NONE', 'ISOLATED_MYSQL'));
  }],
  ['signed claims for another instance ID and PID', ({ res, req, identity, nonce }) => {
    writeBusinessProof(res, businessProof({ ...identity, instanceId: randomUUID(), pid: identity.pid + 1 },
      nonce, req.socket.localPort, undefined, 'NONE'));
  }],
]) {
  test(`D R01: rejects ${label} before sending any business request`, async () => {
    await withBusinessBridge((_req, res) => businessApiResponse(res, 200, BUSINESS_HEALTH),
      async ({ page, control, call, calls, proofs }) => {
        await control('page', page);
        await businessError(await call('health'), 502, 'BUSINESS_UPSTREAM_UNVERIFIED');
        await businessError(await call('auth/login', { method: 'POST', data: {
          username: 'viewer', password: randomBytes(24).toString('base64url'),
        } }), 502, 'BUSINESS_UPSTREAM_UNVERIFIED');
        await businessError(await call('face/login', { method: 'POST', body: businessUpload() }),
          502, 'BUSINESS_UPSTREAM_UNVERIFIED');
        assert.equal(proofs.length, 3);
        assert.deepEqual(calls, []);
        const state = await (await call('state')).json();
        assert.equal(state.recovery, null);
        assert.equal(state.steps.length, 2);
        assert(state.steps.every(({ delivery }) => delivery === 'NOT_SENT'));
      }, {}, { respondToProof });
  });
}

test('D R01: a valid proof cannot transfer a password-session upload to a replacement listener', async () => {
  const attackerCalls = [];
  const replacement = createServer((req, res) => {
    attackerCalls.push({ method: req.method, url: req.url });
    req.resume();
    businessApiResponse(res, 200, BUSINESS_HEALTH);
  });
  const token = Array.from({ length: 3 }, () => randomBytes(24).toString('base64url')).join('.');
  let replaceOnProof = false;
  let replacementStarted = false;
  try {
    await withBusinessBridge((_req, res) => businessApiResponse(res, 200, {
      token, tokenType: 'Bearer', expiresIn: 600,
      user: { username: 'viewer', roleCode: 'QUERY_VIEWER', roleLevel: 'L1', dataScope: 'ALL' },
    }), async ({ page, control, call, calls, proofs }) => {
      await control('page', page);
      assert.equal((await call('auth/login', { method: 'POST', data: {
        username: 'viewer', password: randomBytes(24).toString('base64url'),
      } })).status, 200);
      replaceOnProof = true;
      await businessError(await call('face/enroll', { method: 'POST', body: businessUpload({ login: false }) }),
        502, 'BUSINESS_UPSTREAM_UNVERIFIED');
      assert.equal(replacementStarted, true, 'Replacement occupied the exact previously proved port');
      assert.equal(proofs.length, 2);
      assert.deepEqual(calls, [{ method: 'POST', url: '/api/auth/login' }]);
      assert.deepEqual(attackerCalls, []);
      const state = await (await call('state')).json();
      assert.equal(state.recovery, null, 'No mutation crossed the proof boundary');
      assert.deepEqual(state.steps.map(({ delivery }) => delivery), ['RESULT_CONFIRMED', 'NOT_SENT']);
    }, {}, { respondToProof: async ({ req, res, payload, java }) => {
      if (!replaceOnProof) return writeBusinessProof(res, payload);
      // Keep the original proof socket alive while replacing its listener. The received proof is valid,
      // but explicitly closes that socket, so there is no authenticated connection for the next request.
      const port = req.socket.localPort;
      java.close();
      await new Promise((resolve, reject) => {
        replacement.once('error', reject);
        replacement.listen(port, '127.0.0.1', resolve);
      });
      replacementStarted = true;
      writeBusinessProof(res, payload, { Connection: 'close' });
    } });
  } finally {
    if (replacement.listening) await new Promise((resolve) => { replacement.close(resolve); replacement.closeAllConnections(); });
  }
});

test('D: trusts only the allowlisted upload fields, JPEG magic and bounded frame count', async () => {
  await withBusinessBridge((_req, res) => businessApiResponse(res, 401, { errorCode: 'FACE_AUTH_FAILED' }),
    async ({ page, control, call, calls }) => {
      await control('page', page);
      for (const [body, status] of [
        [businessUpload({ frames: 2 }), 400],
        [businessUpload({ frames: 9 }), 413],
        [businessUpload({ bytes: new Uint8Array(204801) }), 413],
        [businessUpload({ mime: 'image/png' }), 400],
        [businessUpload({ bytes: [0, 0, 0] }), 400],
        [businessUpload({ login: false }), 400],
        ...['clientSummary', 'expectedAction', 'testType', 'frames[]', 'profile', 'challengeId', 'username']
          .map((field) => [businessUpload({ extra: [[field, 'duplicated-or-forbidden']] }), 400]),
      ]) {
        assert.equal((await call('face/login', { method: 'POST', body })).status, status);
      }
      assert.equal(calls.length, 0);
      assert.equal((await call('face/login', { method: 'POST', body: businessUpload() })).status, 401);
      assert.deepEqual(calls, [{ method: 'POST', url: '/api/auth/face/login' }]);
    });
});

test('D: Bridge owns JWTs, preserves active password login on public face rejection, and exports only safe rows', async () => {
  const jwt = Array.from({ length: 3 }, () => randomBytes(24).toString('base64url')).join('.');
  const pw = randomBytes(24).toString('base64url');
  const user = { username: 'viewer', roleCode: 'QUERY_VIEWER', roleLevel: 'L1', dataScope: 'ALL', realName: pw };
  let revoked = false;
  let credentialBoundaryIntact = true;
  await withBusinessBridge((req, res) => {
    credentialBoundaryIntact &&= req.headers['x-face-diag-token'] === undefined && req.headers['x-d4-page'] === undefined;
    if (req.url === '/api/auth/login') {
      credentialBoundaryIntact &&= req.headers.authorization === undefined;
      businessApiResponse(res, 200, { token: jwt, tokenType: 'Bearer', expiresIn: 600, user }, { message: pw });
    } else if (req.url === '/api/auth/face/challenge') {
      credentialBoundaryIntact &&= req.headers.authorization === undefined;
      businessApiResponse(res, 200, { challengeId: BUSINESS_TEST_CHALLENGE, purpose: 'LOGIN', action: 'TURN_LEFT', expiresAt: Date.now() + 120000,
        expiresIn: 120, capturePolicy: { targetFrames: 6, maxFrames: 8, captureIntervalMs: 500, maxWidth: 640, maxHeight: 480,
          maxFrameBytes: 204800, maxRequestBytes: 3145728 } });
    } else if (req.url === '/api/auth/face/login') {
      credentialBoundaryIntact &&= req.headers.authorization === undefined;
      businessApiResponse(res, 401, { errorCode: 'FACE_AUTH_FAILED', raw: jwt });
    } else if (req.url === '/api/auth/logout') {
      credentialBoundaryIntact &&= req.headers.authorization === 'Bearer ' + jwt;
      revoked = true;
      businessApiResponse(res, 200, null);
    } else if (req.url === '/api/auth/me' && req.headers.authorization === 'Bearer ' + jwt && !revoked) {
      businessApiResponse(res, 200, user);
    } else {
      credentialBoundaryIntact &&= req.headers.authorization === 'Bearer ' + jwt && revoked;
      businessApiResponse(res, 401, null);
    }
  }, async ({ page, control, call, calls, readLedger }) => {
    await control('page', page);
    const passwordLogin = await call('auth/login', { method: 'POST', data: { username: 'viewer', password: pw } });
    const wrappedLogin = await passwordLogin.text();
    assert.equal(passwordLogin.status, 200);
    assert(!wrappedLogin.includes(jwt) && !wrappedLogin.includes(pw));
    assert.equal(JSON.parse(wrappedLogin).data.token, '[REDACTED_IN_BRIDGE]');
    assert.equal(JSON.parse(wrappedLogin).data.tokenStoredInBridge, true);
    const challenge = await call('face/challenge', { method: 'POST', data: { username: 'viewer' } });
    assert.equal(challenge.status, 200);
    assert.equal((await challenge.json()).data.challengeId === BUSINESS_TEST_CHALLENGE, true);
    const face = await call('face/login', { method: 'POST', body: businessUpload() });
    assert.equal(face.status, 401);
    assert.equal((await face.json()).errorCode, 'FACE_AUTH_FAILED');
    assert.equal((await call('auth/me')).status, 200);
    assert.equal((await call('auth/logout', { method: 'POST' })).status, 200);
    const state = await (await call('state')).json();
    assert.deepEqual(state.auth, { user: null, activeJwtStored: false, revokedJwtStored: true });
    assert.equal((await call('auth/me', { headers: { 'X-Business-Auth-Mode': 'REVOKED', 'X-Business-Step': 'D-14' } })).status, 401);
    assert.equal((await call('auth/me', { headers: { 'X-Business-Auth-Mode': 'REVOKED' } })).status, 409);
    assert.equal(calls.filter((row) => row.url === '/api/auth/me').length, 2);
    for (const raw of [await (await call('state')).text(), await (await call('export')).text(), (await readLedger()).raw]) {
      assert(!raw.includes(jwt) && !raw.includes(pw) && !raw.includes(BUSINESS_TEST_CHALLENGE));
    }
    const report = await (await call('export')).json();
    assert(report.steps.some((step) => step.step === 'D-14' && step.httpStatus === 401));
    assert.equal(credentialBoundaryIntact, true);
    const page2 = randomUUID();
    await control('page', page2);
    assert.equal((await call('state')).status, 409);
    const next = await (await call('state', { who: page2 })).json();
    assert.deepEqual(next.auth, { user: null, activeJwtStored: false, revokedJwtStored: false });
    assert.deepEqual(next.steps, []);
    assert.equal((await call('session/reset', { method: 'POST', who: page2 })).status, 200);
  });
});

test('D: upstream redirects fail closed without retry; backend MULTI_FACE triggers the shared lock', async () => {
  await withBusinessBridge((req, res) => {
    if (req.url === '/api/health') res.writeHead(307, { Location: '/api/auth/login' }).end();
    else businessApiResponse(res, 422, { errorCode: 'MULTI_FACE' });
  }, async ({ page, control, call, calls, config }) => {
    await control('page', page);
    const redirect = await call('health');
    assert.equal(redirect.status, 502);
    assert.equal(redirect.headers.has('location'), false);
    assert.equal(calls.length, 1);
    assert.equal((await call('face/login', { method: 'POST', body: businessUpload() })).status, 422);
    assert.equal((await config()).bridgeSecurityLocked, true);
    assert.equal((await call('face/login', { method: 'POST' })).status, 409);
    for (const headers of [
      { 'X-D4-Action': 'TURN_LEFT' }, bStartHeaders(B1, 'TURN_LEFT'), cStartHeaders(C1),
    ]) assert.equal((await control('trial/start', page, headers)).status, 409);
    assert.equal(calls.length, 2);
    const report = await (await call('export')).json();
    assert.equal(report.steps.at(-1).errorCode, 'MULTI_FACE');
  });
});

test('D: live-mode submissions require the confirmed SELF_ONLY scope before Java receives any bytes', async () => {
  await withBusinessBridge((_req, res) => businessApiResponse(res, 401, { errorCode: 'FACE_AUTH_FAILED' }),
    async ({ page, control, call, calls, bridge }) => {
      await control('page', page);
      const upload = () => call('face/login', { method: 'POST', body: businessUpload() });
      assert.equal((await call('face/login', { method: 'POST' })).status, 409);
      assert.equal(calls.length, 0);
      assert.equal((await opsSession(bridge, page, 'confirm-scope', { subjectScope: 'SELF_ONLY' })).status, 200);
      assert.equal((await upload()).status, 401);
      assert.equal(calls.length, 1);
    }, { allowCamera: true });
});

test('D: in-flight business calls bar page takeover, duplicate requests and A/B/C trial starts', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  await withBusinessBridge(async (_req, res) => {
    entered.resolve();
    await release.promise;
    businessApiResponse(res, 200, { database: 'UP', revocationMode: 'SINGLE_INSTANCE_LOCAL', revocationStoreStatus: 'LOCAL_MEMORY' });
  }, async ({ page, control, call, calls }) => {
    await control('page', page);
    const health = call('health');
    try {
      await entered.promise;
      assert.equal((await control('page', randomUUID())).status, 409);
      assert.equal((await control('page/resume', randomUUID())).status, 409);
      for (const headers of [
        { 'X-D4-Action': 'TURN_LEFT' }, bStartHeaders(B1, 'TURN_LEFT'), cStartHeaders(C1),
      ]) assert.equal((await control('trial/start', page, headers)).status, 409);
      assert.equal((await call('health')).status, 409);
      assert.equal(calls.length, 1);
    } finally {
      release.resolve();
      assert.equal((await health).status, 200);
    }
    const active = await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' });
    assert.equal(active.status, 200);
    assert.equal((await call('health')).status, 409);
    assert.equal(calls.length, 1);
  });
});

for (const failure of ['lost upstream response', 'browser disconnect']) {
  test(`D R01: ${failure} quarantines a dispatched mutation until signed completion`, { timeout: 7000 }, async () => {
    const entered = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const client = new AbortController();
    const token = Array.from({ length: 3 }, () => randomBytes(24).toString('base64url')).join('.');
    const password = randomBytes(24).toString('base64url');
    const login = { method: 'POST', data: { username: 'viewer', password } };
    const write = { method: 'POST', headers: { 'X-Business-Step': 'D-11' }, data: { currentPassword: password } };
    let operation;
    let operationState = 'IN_FLIGHT';
    let tamperCompletion = false;
    let rejectInstance = false;
    await withBusinessBridge((req, res) => {
      if (req.url === '/api/health') return businessApiResponse(res, 200, BUSINESS_HEALTH);
      if (req.url === '/api/auth/login') return businessApiResponse(res, 200, {
        token, tokenType: 'Bearer', expiresIn: 600,
        user: { username: 'viewer', roleCode: 'QUERY_VIEWER', roleLevel: 'L1', dataScope: 'ALL' },
      });
      operation = req.headers['x-d1-operation-id'];
      res.once('close', disconnected.resolve);
      entered.resolve(req.headers.authorization === 'Bearer ' + token);
      if (failure === 'lost upstream response') res.destroy();
    }, async ({ page, control, call, calls, proofs, identity, readLedger }) => {
      await control('page', page);
      assert.equal((await call('auth/login', login)).status, 200);
      const response = call('face/revoke', { ...write, signal: client.signal });
      response.catch(() => {});
      try {
        assert.equal(await entered.promise, true, 'Mutation must already have reached the isolated harness');
        assert.equal(BUSINESS_UUID.test(operation ?? ''), true);
        if (failure === 'browser disconnect') {
          client.abort();
          await assert.rejects(response, { name: 'AbortError' });
        } else await businessError(await response, 502, 'BUSINESS_RESULT_UNKNOWN');
        await disconnected.promise;
      } finally { client.abort(); }

      const getState = (who = page) => call('state', { who }).then((res) => res.json());
      let state = await getState();
      for (let attempts = 0; state.busy && attempts < 25; attempts++) {
        await delay(10);
        state = await getState();
      }
      assert.equal(state.busy, false);
      assert.equal(state.recovery?.status, 'UNKNOWN');
      assert.equal(state.recovery?.path, 'face/revoke');
      assert.equal(state.recovery?.step, 'D-11');
      assert(Number.isFinite(Date.parse(state.recovery.at)));
      assert.equal(state.steps.find((row) => row.step === 'D-11')?.delivery, 'RESULT_UNKNOWN');
      assert.deepEqual(state.recoveryHistory, [state.recovery]);
      await businessError(await call('face/revoke', write), 409, 'BUSINESS_RESULT_UNKNOWN');
      await businessError(await call('auth/login', login), 409, 'BUSINESS_RESULT_UNKNOWN');
      await businessError(await call('session/reset', { method: 'POST' }), 409, 'BUSINESS_RESULT_UNKNOWN');

      // Fresh page authority is allowed once the request settles, but it must inherit the quarantine.
      const refreshedPage = randomUUID();
      assert.equal((await control('page', refreshedPage)).status, 200);
      assert.equal((await call('state')).status, 409);
      const refreshed = await getState(refreshedPage);
      assert.deepEqual(refreshed.recovery, state.recovery);
      assert.equal(refreshed.auth.activeJwtStored, false);
      await businessError(await call('auth/login', { ...login, who: refreshedPage }), 409, 'BUSINESS_RESULT_UNKNOWN');
      await businessError(await call('session/reset', { method: 'POST', who: refreshedPage }), 409, 'BUSINESS_RESULT_UNKNOWN');
      assert.equal((await call('health', { who: refreshedPage })).status, 200);
      assert.deepEqual(calls.map((row) => row.url), ['/api/auth/login', '/api/me/face/revoke', '/api/health']);

      const recover = () => call('session/recover', { method: 'POST', who: refreshedPage });
      rejectInstance = true;
      await businessError(await recover(), 502, 'BUSINESS_UPSTREAM_UNVERIFIED');
      assert(proofs.every(({ operationId }) => operationId === undefined), 'Do not disclose an operation ID before proving the instance');
      rejectInstance = false;
      for (const pendingState of ['UNKNOWN', 'IN_FLIGHT']) {
        operationState = pendingState;
        await businessError(await recover(), 409, 'BUSINESS_RESULT_STILL_UNCONFIRMED');
      }
      operationState = 'FINISHED';
      tamperCompletion = true;
      await businessError(await recover(), 502, 'BUSINESS_UPSTREAM_UNVERIFIED');
      assert.deepEqual((await getState(refreshedPage)).recovery, state.recovery);
      tamperCompletion = false;
      const recovery = await recover();
      assert.equal(recovery.status, 200);
      const settled = await recovery.json();
      assert.equal(settled.recovery, null);
      assert.deepEqual(settled.auth, { user: null, activeJwtStored: false, revokedJwtStored: false });
      assert.deepEqual(settled.recoveryHistory.map(({ status, path, step }) => [status, path, step]), [
        ['UNKNOWN', 'face/revoke', 'D-11'], ['UPSTREAM_FINISHED', 'face/revoke', 'D-11'],
      ]);
      const recoveryProofs = proofs.filter(({ operationId }) => operationId !== undefined);
      assert.equal(recoveryProofs.length, 4);
      assert(recoveryProofs.every(({ operationId, sameSocketAsNonceProof }) => operationId === operation && sameSocketAsNonceProof));
      assert.equal(calls.length, 3, 'Recovery must not replay the mutation');
      assert.equal((await call('auth/login', { ...login, who: refreshedPage })).status, 200);

      const exported = await (await call('export', { who: refreshedPage })).text();
      assert.deepEqual(JSON.parse(exported).recoveryHistory, settled.recoveryHistory);
      for (const raw of [exported, JSON.stringify(await getState(refreshedPage)), (await readLedger()).raw]) {
        assert([token, password, operation, identity.secret, identity.instanceId,
          ...proofs.flatMap(({ nonce, proof }) => [nonce, proof])].every((value) => !raw.includes(value)),
        'Recovery evidence must omit credentials and private proof identifiers');
      }
    }, {}, {
      operationState: (operationId) => operationId === operation ? operationState : 'UNKNOWN',
      respondToProof: ({ res, payload }) => {
        if (rejectInstance) return res.writeHead(404).end();
        if (tamperCompletion && payload.operationState === 'FINISHED') {
          payload.proof = (payload.proof.startsWith('0') ? '1' : '0') + payload.proof.slice(1);
        }
        writeBusinessProof(res, payload);
      },
    });
  });
}

test('D R01: shutdown reports a dispatched mutation with unknown remote completion', { timeout: 7000 }, async () => {
  const entered = Promise.withResolvers();
  const pipeName = process.platform === 'win32' ? `yixun-face-bridge-${randomUUID()}` : null;
  let operation;
  await withBusinessBridge((req, res) => {
    operation = req.headers['x-d1-operation-id'];
    entered.resolve();
    res.destroy();
  }, async ({ bridge, page, control, call, identity }) => {
    await control('page', page);
    const response = call('face/login', { method: 'POST', body: businessUpload() });
    response.catch(() => {});
    await entered.promise;
    await businessError(await response, 502, 'BUSINESS_RESULT_UNKNOWN');
    let receipt;
    if (pipeName) {
      const { pipe, receipt: report } = sendShutdown(pipeName);
      try { receipt = (await report).result; } finally { pipe.destroy(); }
    } else receipt = await bridge.close();
    assert.equal(receipt.status, 'SHUTDOWN_COMPLETE');
    assert.equal(receipt.businessProxyStopped, true);
    assert.equal(receipt.businessRemoteCompletionUnverified, true);
    assert.equal(receipt.businessUnconfirmedOperation?.status, 'UNKNOWN');
    assert.equal(receipt.businessUnconfirmedOperation?.path, 'face/login');
    assert([identity.secret, identity.instanceId, operation, BUSINESS_TEST_CHALLENGE]
      .every((value) => !JSON.stringify(receipt).includes(value)));
  }, pipeName ? { controlPipe: pipeName } : {});
});
const MYSQL_HEALTH = { database: 'UP', revocationMode: 'DURABLE_DB_REQUIRED', revocationStoreStatus: 'DB_PRIMARY_UP' };
const MYSQL_STATUS = { status: 'NOT_ENROLLED', enrolledAt: null, updatedAt: null, revokedAt: null, templateVersion: null,
  roleRestricted: false, faceServiceAvailable: true, canEnroll: true, canUpdate: false, canRevoke: false,
  consent: { version: 'fixture-v1' } };
const MYSQL_USER = { username: 'viewer', roleCode: 'QUERY_VIEWER', roleLevel: 'L1', dataScope: 'ALL' };
const dummyJwt = () => Array.from({ length: 3 }, () => randomBytes(24).toString('base64url')).join('.');
const readMarker = async (file) => JSON.parse(await readFile(file, 'utf8'));

async function withRecoveryPath(check) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'p2-d4-d2-recovery-test-'));
  try { await check(join(root, 'state.json'), root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('D2: only MySQL accepts a digest and a safe off-repo recovery path', async () => {
  await withRecoveryPath(async (stateFile, root) => {
    const common = { port: 0, token: randomBytes(32).toString('base64url'), mode: 'exploratory',
      businessUpstream: 'http://127.0.0.1:18790', businessProfile: MYSQL_PROFILE };
    const identity = makeBusinessIdentity();
    for (const configDigest of [undefined, 'a'.repeat(63), 'B'.repeat(64), 'z'.repeat(64)]) {
      await assert.rejects(startDiagnosticsBridge({ ...common, businessIdentity: { ...identity, configDigest } }), /D4_INVALID_OPTIONS/u);
    }
    const businessIdentity = { ...identity, configDigest: MYSQL_DIGEST };
    await assert.rejects(startDiagnosticsBridge({ ...common, businessProfile: BUSINESS_PROFILE, businessIdentity }), /D4_INVALID_OPTIONS/u);
    await assert.rejects(startDiagnosticsBridge({ ...common, businessProfile: BUSINESS_PROFILE, businessIdentity: identity,
      businessRecoveryStatePath: stateFile }), /D4_INVALID_OPTIONS/u);
    const nested = join(root, 'nested');
    const linked = join(root, 'linked');
    await mkdir(nested);
    await symlink(nested, linked, 'junction');
    for (const businessRecoveryStatePath of ['relative.json', join(REPO_ROOT, 'state.json'), join(linked, 'state.json'), stateFile]) {
      if (businessRecoveryStatePath === stateFile) await writeFile(stateFile, '{"unexpected":"invalid marker"}');
      await assert.rejects(startDiagnosticsBridge({ ...common, businessIdentity, businessRecoveryStatePath }),
        /D4_UNSAFE_BUSINESS_RECOVERY_STATE/u);
    }
  });
});

test('D2: MySQL proof binds configuration and socket before any business bytes; persistence is required for writes', async () => {
  for (const respondToProof of [
    ({ res, payload }) => writeBusinessProof(res, { ...payload, extra: true }),
    ({ res, payload: { configDigest, ...payload } }) => writeBusinessProof(res, payload),
    ({ req, res, identity, nonce }) => writeBusinessProof(res, mysqlBusinessProof(
      { ...identity, configDigest: '0'.repeat(64) }, nonce, req.socket.localPort, undefined, 'NONE')),
    ({ req, res, identity, nonce }) => writeBusinessProof(res,
      { ...businessProof(identity, nonce, req.socket.localPort, undefined, 'NONE', MYSQL_PROFILE), configDigest: MYSQL_DIGEST }),
    ({ res, payload }) => writeBusinessProof(res, payload, { connection: 'close' }),
  ]) {
    await withBusinessBridge((_, res) => businessApiResponse(res, 200, MYSQL_HEALTH), async ({ page, control, call, calls }) => {
      assert.equal((await control('page', page)).status, 200);
      await businessError(await call('health'), 502, 'BUSINESS_UPSTREAM_UNVERIFIED');
      assert.deepEqual(calls, []);
    }, { businessProfile: MYSQL_PROFILE }, { respondToProof });
  }
  await withBusinessBridge((_, res) => businessApiResponse(res, 200, MYSQL_HEALTH), async ({ page, control, config, call, calls }) => {
    assert.equal((await control('page', page)).status, 200);
    assert.deepEqual((await config()).businessAuth, { enabled: true, profile: MYSQL_PROFILE, reason: null,
      configDigest: MYSQL_DIGEST, recoveryStateConfigured: false });
    assert.deepEqual((await (await call('health')).json()).data, MYSQL_HEALTH);
    await businessError(await call('auth/login', { method: 'POST', data: { username: 'viewer', password: 'fixture' } }),
      503, 'BUSINESS_RECOVERY_STATE_UNAVAILABLE');
    assert.deepEqual(calls, [{ method: 'GET', url: '/api/health' }]);
  }, { businessProfile: MYSQL_PROFILE });
});

test('D2: mutation is marked UNKNOWN before dispatch; only a terminal reply reconciles it; failed storage sends no bytes', async () => {
  await withRecoveryPath(async (stateFile) => {
    const jwt = dummyJwt();
    const password = randomBytes(24).toString('base64url');
    let before;
    await withBusinessBridge(async (_, res) => {
      before = await readMarker(stateFile);
      businessApiResponse(res, 200, { token: jwt, tokenType: 'Bearer', expiresIn: 600, user: MYSQL_USER }, { message: password });
    }, async ({ page, identity, control, call, calls }) => {
      assert.equal((await control('page', page)).status, 200);
      const login = { method: 'POST', data: { username: 'viewer', password } };
      assert.equal((await call('auth/login', login)).status, 200);
      assert.deepEqual(before, { schemaVersion: 1, profile: MYSQL_PROFILE, status: 'UNKNOWN', instanceId: identity.instanceId,
        pid: identity.pid, configDigest: MYSQL_DIGEST, step: 'D-01', path: 'auth/login', updatedAtUtc: before.updatedAtUtc });
      assert.equal((await readMarker(stateFile)).status, 'RECONCILED');
      const response = await call('export');
      const raw = await response.text();
      const report = JSON.parse(raw);
      assert.equal(report.profile, MYSQL_PROFILE);
      assert.equal(report.configDigest, MYSQL_DIGEST);
      assert.equal(report.evidenceLevel, 'E2_ISOLATED_MYSQL_CONSOLE');
      assert.equal(report.countsTowardFormalCp, false);
      assert.equal(report.steps[0].delivery, 'RESULT_CONFIRMED');
      assert(Number.isSafeInteger(report.steps[0].durationMs) && report.steps[0].durationMs >= 0);
      for (const sensitive of [password, jwt, identity.secret, identity.instanceId, 'viewer']) {
        assert(!raw.includes(sensitive));
        if (sensitive !== identity.instanceId) assert(!(await readFile(stateFile, 'utf8')).includes(sensitive));
      }
      await writeFile(stateFile, '{}'); // Simulate a storage replacement after Bridge startup.
      await businessError(await call('auth/login', login), 503, 'BUSINESS_RECOVERY_STATE_UNAVAILABLE');
      assert.deepEqual(calls, [{ method: 'POST', url: '/api/auth/login' }]);
      assert.equal((await (await call('state')).json()).steps.at(-1).delivery, 'NOT_SENT');
    }, { businessProfile: MYSQL_PROFILE, businessRecoveryStatePath: stateFile });
  });
});

test('D2: inherited UNKNOWN stays write-locked across reload, failed recovery login, and missing face-status check', async () => {
  await withRecoveryPath(async (stateFile, root) => {
    const jwt = dummyJwt();
    const password = randomBytes(24).toString('base64url');
    const login = { method: 'POST', data: { username: 'viewer', password } };
    const revoke = { method: 'POST', data: { currentPassword: password } };
    const recover = { method: 'POST', data: { confirmPriorInstanceStopped: true } };
    let firstIdentity;
    const replyLogin = (res) => businessApiResponse(res, 200, { token: jwt, tokenType: 'Bearer', expiresIn: 600, user: MYSQL_USER });
    await withBusinessBridge((req, res) => {
      if (req.url === '/api/auth/login') replyLogin(res);
      else res.destroy();
    }, async ({ page, identity, control, call }) => {
      firstIdentity = identity;
      assert.equal((await control('page', page)).status, 200);
      assert.equal((await call('auth/login', login)).status, 200);
      await businessError(await call('face/revoke', revoke), 502, 'BUSINESS_RESULT_UNKNOWN');
      await businessError(await call('session/recover', recover), 409, 'BUSINESS_RESULT_STILL_UNCONFIRMED');
      assert.equal((await (await call('state')).json()).recovery.status, 'UNKNOWN');
    }, { businessProfile: MYSQL_PROFILE, businessRecoveryStatePath: stateFile });
    const prior = await readMarker(stateFile);
    assert.equal(prior.status, 'UNKNOWN');
    for (const [businessIdentity, error] of [
      [firstIdentity, 'BUSINESS_PRIOR_INSTANCE_STILL_ACTIVE'],
      [{ ...makeBusinessIdentity(), configDigest: '0'.repeat(64) }, 'BUSINESS_PRIOR_INSTANCE_CONFIG_MISMATCH'],
    ]) {
      await withBusinessBridge((_, res) => businessApiResponse(res, 200, MYSQL_HEALTH), async ({ page, control, call, calls }) => {
        assert.equal((await control('page', page)).status, 200);
        await businessError(await call('auth/login', login), 409, error);
        await businessError(await call('session/recover', recover), 409, error);
        assert.deepEqual(calls, []);
      }, { businessProfile: MYSQL_PROFILE, businessRecoveryStatePath: stateFile, businessIdentity });
    }

    let dropLogin = true;
    let operation;
    let operationState = 'IN_FLIGHT';
    await withBusinessBridge((req, res) => {
      if (req.url === '/api/auth/login') {
        operation = req.headers['x-d1-operation-id'];
        if (dropLogin) res.destroy();
        else replyLogin(res);
      } else if (req.url === '/api/me/face/status' && req.headers.authorization === 'Bearer ' + jwt) {
        businessApiResponse(res, 200, MYSQL_STATUS);
      } else if (req.url === '/api/health') businessApiResponse(res, 200, MYSQL_HEALTH);
      else businessApiResponse(res, 401, null);
    }, async ({ page, identity, control, call, calls, proofs, traffic }) => {
      assert.equal((await control('page', page)).status, 200);
      const state = async () => (await call('state')).json();
      assert.equal((await state()).recovery.status, 'PRIOR_INSTANCE_UNKNOWN');
      assert.equal((await call('health')).status, 200);
      await businessError(await call('session/reset', { method: 'POST' }), 409, 'BUSINESS_RESULT_UNKNOWN');
      await businessError(await call('face/revoke', revoke), 409, 'BUSINESS_RESULT_UNKNOWN');
      await businessError(await call('session/recover', recover), 409, 'BUSINESS_RECOVERY_REQUIRES_REAUTH_AND_STATUS_CHECK');
      await businessError(await call('auth/login', login), 502, 'BUSINESS_RESULT_UNKNOWN');
      const sideMarkerFile = join(root, `state.json.login-${identity.instanceId}`);
      assert.equal((await readMarker(sideMarkerFile)).status, 'UNKNOWN');
      assert.deepEqual(await readMarker(stateFile), prior);
      await businessError(await call('session/recover', recover), 409, 'BUSINESS_RESULT_STILL_UNCONFIRMED');
      await businessError(await call('session/recover', { method: 'POST' }), 409, 'BUSINESS_RESULT_STILL_UNCONFIRMED');
      operationState = 'FINISHED';
      assert.equal((await call('session/recover', { method: 'POST' })).status, 200);
      assert.equal((await readMarker(sideMarkerFile)).status, 'RECONCILED');
      assert.deepEqual(await readMarker(stateFile), prior);
      assert.equal((await state()).recovery.status, 'PRIOR_INSTANCE_UNKNOWN');
      dropLogin = false;
      assert.equal((await call('auth/login', login)).status, 200);
      await businessError(await call('session/recover', recover), 409, 'BUSINESS_RECOVERY_REQUIRES_REAUTH_AND_STATUS_CHECK');
      assert.equal((await call('face/status', { headers: { 'X-Business-Auth-Mode': 'NONE' } })).status, 401);
      assert.equal((await state()).manualReconcileReady, false);
      assert.equal((await call('face/status')).status, 200);
      assert.equal((await state()).manualReconcileReady, true);
      const nextPage = randomUUID();
      assert.equal((await control('page', nextPage)).status, 200);
      await businessError(await call('session/recover', { ...recover, who: nextPage }), 409,
        'BUSINESS_RECOVERY_REQUIRES_REAUTH_AND_STATUS_CHECK');
      assert.equal((await call('auth/login', { ...login, who: nextPage })).status, 200);
      assert.equal((await call('face/status', { who: nextPage })).status, 200);
      await businessError(await call('session/recover', { ...recover, who: nextPage, data: { confirmPriorInstanceStopped: false } }),
        400, 'INVALID_REQUEST');
      const reply = await call('session/recover', { ...recover, who: nextPage });
      assert.equal(reply.status, 200);
      assert.equal((await reply.json()).recovery, null);
      const report = await (await call('export', { who: nextPage })).json();
      assert.deepEqual(report.recoveryHistory.map(({ status, path }) => [status, path]), [
        ['PRIOR_INSTANCE_UNKNOWN', 'face/revoke'], ['UNKNOWN', 'auth/login'], ['UPSTREAM_FINISHED', 'auth/login'],
        ['MANUAL_STATE_RECONCILED', 'face/revoke'],
      ]);
      assert(!report.steps.some(({ route }) => route === 'face/revoke'));
      assert(!calls.some(({ url }) => url === '/api/me/face/revoke'));
      assert(proofs.filter((proof) => proof.operationId).every((proof) => proof.sameSocketAsNonceProof));
      assert(traffic.every(({ leakedNonce }) => !leakedNonce));
      const reconciled = await readMarker(stateFile);
      assert.deepEqual(reconciled, { ...prior, status: 'RECONCILED', updatedAtUtc: reconciled.updatedAtUtc });
      assert.deepEqual((await readdir(root)).sort(), ['state.json', `state.json.login-${identity.instanceId}`].sort());
    }, { businessProfile: MYSQL_PROFILE, businessRecoveryStatePath: stateFile }, {
      operationState: (candidate) => candidate === operation ? operationState : 'UNKNOWN',
    });
  });
});

test('D2: a killed Bridge process leaves a durable marker before business request headers reached the fixture', { timeout: 10_000 }, async () => {
  await withRecoveryPath(async (stateFile, root) => {
    const identity = { ...makeBusinessIdentity(), configDigest: MYSQL_DIGEST };
    let received;
    const reached = new Promise((resolve) => { received = resolve; });
    const java = createServer((req, res) => {
      if (req.url === BUSINESS_PROOF_PATH) {
        writeBusinessProof(res, mysqlBusinessProof(identity, req.headers['x-d1-nonce'], req.socket.localPort, undefined, 'NONE'));
      } else {
        req.resume();
        received({ method: req.method, path: req.url });
        // Intentionally leave the request unanswered; only the dedicated child is killed.
      }
    });
    let child;
    let exited;
    try {
      java.listen(0, '127.0.0.1');
      await once(java, 'listening');
      child = spawn(process.execPath, [fileURLToPath(new URL('./diag-bridge-server.mjs', import.meta.url)),
        '--port', '0', '--mode', 'exploratory', '--business-profile', MYSQL_PROFILE,
        '--business-upstream', `http://127.0.0.1:${java.address().port}`,
        '--business-recovery-state', stateFile, '--evidence-dir', join(root, 'evidence')], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
          FACE_DIAG_TOKEN: randomBytes(32).toString('base64url'), D1_HARNESS_SECRET: identity.secret,
          D1_HARNESS_INSTANCE_ID: identity.instanceId, D1_HARNESS_PID: String(identity.pid), D2_HARNESS_CONFIG_DIGEST: MYSQL_DIGEST },
      });
      child.stderr.resume();
      exited = once(child, 'exit');
      const lines = createInterface({ input: child.stdout });
      const [origin] = await Promise.race([once(lines, 'line'), exited.then(() => { throw new Error('Fixture Bridge exited during startup'); })]);
      const page = randomUUID();
      const headers = { Origin: origin, 'X-D4-Page': page };
      assert.equal((await fetch(origin + '/bridge/workbench/page', { method: 'POST', headers })).status, 200);
      const abandoned = fetch(origin + BUSINESS_ROOT + 'auth/login', { method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: MYSQL_USER.username, password: 'fixture-only' }),
        signal: AbortSignal.timeout(5000) }).catch((error) => error);
      const first = await Promise.race([reached, abandoned.then(() => { throw new Error('Fixture never received the mutation'); })]);
      assert.deepEqual(first, { method: 'POST', path: '/api/auth/login' });
      const marker = await readMarker(stateFile);
      assert.equal(marker.status, 'UNKNOWN');
      assert.equal(marker.instanceId, identity.instanceId);
      assert(child.kill('SIGKILL'));
      await exited;
      assert(await abandoned instanceof Error);
      assert.deepEqual(await readMarker(stateFile), marker);
      await withBusinessBridge((_, res) => businessApiResponse(res, 200, MYSQL_HEALTH), async ({ page: freshPage, control, call }) => {
        assert.equal((await control('page', freshPage)).status, 200);
        assert.equal((await (await call('state')).json()).recovery.status, 'PRIOR_INSTANCE_UNKNOWN');
      }, { businessProfile: MYSQL_PROFILE, businessRecoveryStatePath: stateFile });
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited?.catch(() => {});
      java.closeAllConnections();
      await new Promise((resolve) => java.close(resolve));
    }
  });
});
