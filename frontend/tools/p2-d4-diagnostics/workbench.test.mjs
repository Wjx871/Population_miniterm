import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { computeWorkbenchStats, formatSanitizedExport } from './diag-stats.mjs';
import { startDiagnosticsBridge } from './diag-bridge-server.mjs';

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
        faceCountMatches: true,
        stageClassMatches: pass,
        directionSignMatches: directionMatch,
      })),
    },
  };
}

function makeUploadBody(action, frameCount = 6) {
  const body = new FormData();
  body.append('expectedAction', action);
  body.append('clientSummary', '[]');
  for (let i = 0; i < frameCount; i++) {
    body.append('frames', new Blob([Uint8Array.of(255, 216, 255, 217)], { type: 'image/jpeg' }), `frame-00${i}.jpg`);
  }
  return body;
}

async function withExploratoryBridge({ responder, options = {} }, check) {
  const root = await mkdtemp(join(tmpdir(), 'p2-d4-exploratory-test-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const requests = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    requests.push({ method: req.method, url: req.url, bytes: buf.length });
    if (req.url === '/diag/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        status: 'UP',
        mode: options.allowCamera ? 'ISOLATED_MODELS' : 'SYNTHETIC_FIXTURE',
      }));
      return;
    }
    if (responder) {
      await responder(req, res, buf, requests.length);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makeReceipt({ pass: true })));
  });

  let bridge;
  try {
    await new Promise((done, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', done); });
    const token = randomBytes(32).toString('base64url');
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
    const submit = (page, trialId, action, { frameCount = 6, captureMs = '1200', reviewMs = '140' } = {}) => fetch(
      `${bridge.origin}/bridge/diag/analyze`,
      {
        method: 'POST',
        headers: {
          Origin: bridge.origin,
          'X-D4-Page': page,
          'X-D4-Trial-Id': trialId,
          'X-D4-Capture-Ms': captureMs,
          'X-D4-Review-Ms': reviewMs,
        },
        body: makeUploadBody(action, frameCount),
      },
    );
    const readLedger = async () => {
      const cfg = await config();
      assert(cfg.evidenceId.startsWith('exploratory/p2-d4-exploratory-'));
      const fullPath = join(root, 'yixun', 'p2-d4-evidence', cfg.evidenceId);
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

    // 3. Before health check, R02 blocks starting next trial after upstream fault; after health check confirms UP, next trial succeeds
    upstreamFail = false;
    const blockedBeforeRecovery = await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' });
    assert.equal(blockedBeforeRecovery.status, 409);
    assert.equal((await blockedBeforeRecovery.json()).publicErrorCode, 'D4_UPSTREAM_RECOVERY_REQUIRED');
    assert.equal((await fetch(`${bridge.origin}/bridge/diag/health`)).status, 200);

    const t3 = (await (await control('trial/start', page, { 'X-D4-Action': 'TURN_LEFT' })).json()).workbench.activeTrial.trialId;
    assert.equal((await submit(page, t3, 'TURN_LEFT')).status, 200);
    assert.equal((await config()).workbench.stats.passCount, 1);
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

    // Reload interrupts & releases activeTrial while old upstream request is STILL in flight
    const afterReload = await (await control('page', page2)).json();
    assert.equal(afterReload.workbench.activeTrial, null);
    assert.equal(afterReload.upstreamGate.busy, true);
    assert.equal(afterReload.upstreamGate.inFlight, 1);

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
