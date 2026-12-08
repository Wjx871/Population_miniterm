import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createCalibrationRun, summarizeCalibrationTrial } from './diag-evidence.mjs';
import { imageYawForSyntheticAction, toImageAxisObservation } from './diag-direction.mjs';
import { startDiagnosticsBridge } from './diag-bridge-server.mjs';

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
      faceCountMatches: true, stageClassMatches: true, directionSignMatches: true })) },
  };
}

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
    const reply = passingReceipt();
    reply.gates.directionAndAction.yawRatioMin = -0.317;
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
