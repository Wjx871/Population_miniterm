import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createOfflineRecoveryModel, RECOVERY_SCHEMA } from '../r08a/dual-recovery.mjs';
import { VERSIONS } from '../r08a/r08-config.mjs';
import { main } from '../verify-r08b-security-closure.mjs';
import { createRateWindows, retryAfterMs } from './rate-windows.mjs';
import { A_GROUPS, B_GROUPS, PHASES, createTimingSamples, runCampaign } from './campaign.mjs';
import { ANALYZE, createSyntheticInference, syntheticJpeg } from './synthetic-inference.mjs';
import { verifyAcceptedAbort, verifyIncompleteUpload } from './cancel-boundary.mjs';
import { readWindowsDumpAudit } from './windows-dump-audit.mjs';
import { BRANCH } from './entry-guard.mjs';

function virtualClock() {
  let now = 0;
  return { windows: createRateWindows({ nowMs: () => now, sleepMs: async (ms) => { now += ms; } }),
    advance: (ms) => { now += ms; }, now: () => now };
}

test('late buckets set the natural deadline; a user 429 never increments user or IP', async () => {
  const clock = virtualClock();
  const { windows } = clock;
  const user = { scope: 'LOGIN_ATTEMPT_USER', subject: 'A' };
  const ip = { scope: 'LOGIN_ATTEMPT_IP', subject: 'loopback' };
  const chal = { scope: 'LOGIN_CHALLENGE_USER', subject: 'other' };
  for (let i = 0; i < 5; i++) windows.observe([ip, user], { status: 422 });
  clock.advance(3000);
  windows.observe([chal], { status: 200 });
  assert.equal((await windows.wait('late')).resumeAt, 65_000);
  for (let i = 0; i < 5; i++) windows.observe([ip, user], { status: 422 });
  clock.advance(800);
  windows.observe([ip, user], { status: 429, limitedBy: user, retryAfterMs: retryAfterMs('61') });
  assert.equal(windows.snapshot(ip).count, 5);
  assert.equal(windows.snapshot(user).count, 5);
  assert.equal((await windows.wait('cooldown')).resumeAt, 128_800);
  assert.throws(() => retryAfterMs('1.5'), { code: 'R08B2_RETRY_AFTER_REQUIRED' });
  assert.equal(windows.snapshot(user).count, 0);
});

function scenario(clock, { rateKeyChanged = false, failAt, failChallenge = false, wrongAbort = false } = {}) {
  const submitted = [];
  const issued = new Map();
  const hit = new Map();
  let phase;
  let sealed = false;
  const fixtureGroups = ['ACTIVE_MATCH', 'ACTIVE_NONMATCH', 'REVOKED', 'DISABLED_USER', 'DISABLED_ROLE', 'SYSTEM_ADMIN_LEGACY_ACTIVE'];
  return { submitted, adapter: {
    async enter(next) { phase = next; return { rateLimitKeyFingerprint: rateKeyChanged && phase === 'S2' ? 'b'.repeat(64) : 'a'.repeat(64) }; },
    async prepare(track, groups) { assert.deepEqual(groups, track === 'A' ? A_GROUPS : B_GROUPS);
      return track === 'A' ? true : { verified: true, reauthGroups: fixtureGroups }; },
    async challenge({ group }) {
      clock.advance(10);
      if (phase === failAt && failChallenge) return { status: 429, errorCode: 'RATE_LIMITED', durationMs: 10 };
      const challenge = Symbol(group); issued.set(challenge, 'ISSUED'); return { status: 200, challenge };
    },
    async observeChallenge(ref) { return { status: issued.get(ref), unexpired: true }; },
    async login(call) {
      const { track, group, challenge } = call;
      submitted.push({ phase, ...call }); clock.advance(15);
      if (phase === failAt) return { transportError: 'DISCONNECT', password: 'must-never-leave-adapter', durationMs: 15 };
      if (issued.get(challenge) === 'CONSUMED') return { status: 409, errorCode: 'CHALLENGE_INVALID' };
      if (phase === 'A-W3') {
        const count = hit.get(group) ?? 0;
        hit.set(group, count + 1);
        if (count === 5) return { status: 429, errorCode: 'RATE_LIMITED', retryAfter: '60', userBucketVerified: true };
      }
      issued.set(challenge, 'CONSUMED');
      if (sealed) return { status: 503, errorCode: 'FACE_SERVICE_UNAVAILABLE' };
      if (track === 'A') return { status: 422, errorCode: 'NO_FACE' };
      return group === 'ACTIVE_MATCH' ? { status: 200, durationMs: 10 } : { status: 401, errorCode: 'FACE_AUTH_FAILED', durationMs: 15 };
    },
    async logout() { return true; },
    async stopFormal() { sealed = true; return { state: 'exited', tunnelPid: 77 }; },
    async restartFormal() { sealed = false; return { state: 'running', tunnelPid: 77, probes: [401, 404, 200, 200] }; },
    async checks(kind) {
      const ok = { status: 200 };
      const unavailable = { status: 503, errorCode: 'FACE_SERVICE_UNAVAILABLE' };
      return { password: ok, me: ok, persons: ok, approvals: { status: 403 }, status: { ...ok, faceServiceAvailable: false },
        revoke: ok, logout: ok, oldJwt: { status: 401 }, ...(kind === '44-2' ? { reauth: unavailable, enroll: unavailable,
          update: unavailable, challenge: unavailable, faceLogin: { ...unavailable, loginBucketDelta: 0, inferenceDelta: 0 } } : {}) };
    },
    async slowLogin() { return { status: 503, errorCode: 'FACE_SERVICE_UNAVAILABLE', timedOut: true, challengeStatus: 'CONSUMED', recovery: 'RECONCILED' }; },
    async incompleteUpload() { return { challengeStatus: wrongAbort ? 'CONSUMED' : 'ISSUED', inferenceDelta: 0, businessWriteDelta: 0, spills: 0, fileEvents: 0 }; },
    async acceptedAbort() { return { challengeStatus: 'CONSUMED', recovery: 'RECONCILED', templateUnchanged: true, spills: 0, fileEvents: 0 }; },
  } };
}

test('complete virtual-clock campaign: bounded windows, six replays and eight groups x ten', async () => {
  const clock = virtualClock();
  const { adapter, submitted } = scenario(clock);
  const receipts = [];
  const result = await runCampaign(adapter, { windows: clock.windows, record: (row) => receipts.push(row) });
  assert.deepEqual(result.completed, PHASES);
  assert.equal(submitted.filter((row) => row.inWindowReplay).length, 6);
  assert.equal(submitted.filter((row) => row.phase === 'A-W3').length, 13);
  assert.equal(submitted.filter((row) => row.phase === 'B-W0').length, 8);
  assert.equal(result.statistics.attempted, 80);
  assert.ok(result.statistics.complete && result.statistics.anomalies.length === 0);
  assert.ok(Object.values(result.statistics.groups).every((row) => row.n === 10));
  assert.deepEqual(result.statistics.differences.ACTIVE_NONMATCH, { p50VsControlMs: 5, p95VsControlMs: 5 });
  assert.ok(receipts.filter((r) => r.action === 'WAIT').every((r) => r.waitedMs >= 60_000));
});

test('changed key on restart, unexpected reply, and false cancellation claim stop the run', async () => {
  for (const [options, code] of [[{ rateKeyChanged: true }, 'R08B2_RATE_KEY_CHANGED'],
    [{ failAt: 'B-W1' }, 'R08B2_TIMING_ANOMALY'], [{ failAt: 'B-W1', failChallenge: true }, 'R08B2_TIMING_ANOMALY'],
    [{ wrongAbort: true }, 'R08B2_INCOMPLETE_UPLOAD_UNVERIFIED']]) {
    const clock = virtualClock();
    const { adapter, submitted } = scenario(clock, options);
    const receipts = [];
    await assert.rejects(runCampaign(adapter, { windows: clock.windows, record: (row) => receipts.push(row) }), { code });
    if (options.failAt) {
      assert.equal(receipts.at(-1).statistics.anomalies.length, 1);
      assert.equal(receipts.at(-1).statistics.attempted, 1);
      assert.equal(receipts.at(-1).statistics.anomalies[0].endpoint, options.failChallenge ? 'FAPI-06' : 'FAPI-07');
      assert.ok(submitted.filter((row) => row.phase === options.failAt).length <= 1);
      assert.doesNotMatch(JSON.stringify(receipts), /must-never-leave-adapter/u);
    }
  }
});

test('timing uses nearest rank, excludes non-contract replies, and cannot replace an anomaly', () => {
  const stats = createTimingSamples();
  for (let n = 1; n <= 10; n++) stats.add('ACTIVE_MATCH', n, { status: 200, durationMs: n });
  stats.add('ACTIVE_NONMATCH', 1, { status: 429, errorCode: 'RATE_LIMITED', durationMs: 300 });
  stats.add('ACTIVE_NONMATCH', 2, { transportError: 'TIMEOUT', durationMs: 6_000 });
  stats.add('ACTIVE_NONMATCH', 3, { status: 401, errorCode: 'FACE_AUTH_FAILED', durationMs: 11 });
  assert.throws(() => stats.add('ACTIVE_NONMATCH', 1, { status: 401, errorCode: 'FACE_AUTH_FAILED', durationMs: 12 }),
    { code: 'R08B2_TIMING_SAMPLE_REPLAY' });
  const out = stats.summary();
  assert.deepEqual(out.groups.ACTIVE_MATCH, { n: 10, p50Ms: 5, p95Ms: 10, maxMs: 10 });
  assert.equal(out.groups.ACTIVE_NONMATCH.n, 1);
  assert.deepEqual(out.anomalies.map((a) => [a.status, a.transportError]), [[429, null], [null, 'TIMEOUT']]);
});

function upload(identity, { count = 3, extra, frame } = {}) {
  const boundary = 'face-' + randomUUID();
  const part = (head, body) => [Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`), Buffer.from(body), Buffer.from('\r\n')];
  const pairs = { requestId: randomUUID(), purpose: 'LOGIN', expectedAction: 'TURN_LEFT', ...VERSIONS, ...extra };
  const parts = Object.entries(pairs).flatMap(([key, value]) => part(`Content-Disposition: form-data; name="${key}"\r\nContent-Type: text/plain; charset=UTF-8`, value));
  for (let i = 0; i < count; i++) parts.push(...part('Content-Disposition: form-data; name="frames"; filename="frame.jpg"\r\nContent-Type: image/jpeg', frame ?? syntheticJpeg(identity, i % 8)));
  const body = Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]);
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length } };
}

test('real local loopback inference: frozen route, token, strict multipart, orthogonal unit vectors', async (t) => {
  const token = randomBytes(32).toString('base64url');
  for (const options of [{ host: '0.0.0.0' }, { port: 18870 }]) await assert.rejects(createSyntheticInference({ token, ...options }), { code: 'R08B2_SYNTHETIC_BINDING' });
  const fixture = await createSyntheticInference({ token });
  t.after(fixture.close);
  const url = `http://127.0.0.1:${fixture.port}`;
  const key = { 'x-face-internal-token': token };
  const anonymous = await fetch(url + '/internal/v1/health');
  assert.equal(anonymous.status, 401); assert.equal(await anonymous.text(), '');
  for (const [path, status] of [['health', 'UP'], ['ready', 'READY']]) assert.deepEqual(await (await fetch(url + '/internal/v1/' + path, { headers: key })).json(), { status });
  for (const path of ['/diag/v1/health', '/internal/v1/analyze', '/internal/v1/health?x=1']) {
    assert.equal((await fetch(url + path, { headers: key })).status, 404);
  }
  const post = ({ headers, body }, more = {}) => fetch(url + ANALYZE, { method: 'POST', headers: { ...headers, ...key, ...more }, body });
  const vectors = [];
  for (const id of ['A', 'B']) for (const count of [3, 8]) {
    const response = await post(upload(id, { count }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.modelVersion, VERSIONS.modelBundleVersion);
    assert.equal(body.embedding.length, 128);
    assert.equal(body.embedding.reduce((sum, v) => sum + v * v, 0), 1);
    vectors.push(body.embedding);
  }
  assert.deepEqual(vectors[0], vectors[1]);
  assert.equal(vectors[0].reduce((sum, v, i) => sum + v * vectors[2][i], 0), 0);
  for (const invalid of [{ count: 2 }, { count: 9 }, { frame: Buffer.alloc(204801) }, { extra: { clientSummary: 'x' } },
    { extra: { modelBundleVersion: 'other' } }]) assert.equal((await post(upload('A', invalid))).status, 400);
  assert.equal((await post(upload('A'), { authorization: 'Bearer ignored' })).status, 400);
  assert.equal(fixture.sampleCount(), 4);
});

test('partial local request never enters inference; delayed accepted request survives client abandonment', async (t) => {
  const token = randomBytes(32).toString('base64url');
  const events = [];
  const { promise, resolve } = Promise.withResolvers();
  const fixture = await createSyntheticInference({ token, delayMs: 5600, onAnalyzeAccepted(row) { events.push(row); resolve(); } });
  t.after(fixture.close);
  const payload = upload('B');
  const connect = () => {
    const req = request({ hostname: '127.0.0.1', port: fixture.port, path: ANALYZE, method: 'POST',
      headers: { ...payload.headers, 'x-face-internal-token': token } });
    req.on('error', () => {});
    return req;
  };
  const partial = connect();
  const stopped = once(partial, 'close').catch(() => {});
  await new Promise((done) => partial.write(payload.body.subarray(0, Math.floor(payload.body.length * 0.4)), done));
  partial.destroy(); await stopped;
  assert.equal(fixture.sampleCount(), 0);
  const accepted = connect();
  accepted.end(payload.body);
  await promise;
  assert.equal(fixture.sampleCount(), 1);
  accepted.destroy();
  assert.deepEqual(events, [{ number: 1, identity: 'B', purpose: 'LOGIN', frameCount: 3 }]);
});

test('cancel helper protects UNKNOWN and only reconciles against a signed FINISHED and database state', async () => {
  assert.deepEqual(await verifyIncompleteUpload({ async sendPrefix(fraction) { assert.equal(fraction, 0.4); },
    async observe() { return { challengeStatus: 'ISSUED', inferenceDelta: 0, businessWriteDelta: 0, spills: 0, fileEvents: 0, edgeStatus: 499 }; } }),
  { challengeStatus: 'ISSUED', inferenceDelta: 0, businessWriteDelta: 0, spills: 0, fileEvents: 0, edgeStatus: 499, classification: 'INCOMPLETE_UPLOAD' });
  const node = { nodeId: 'synthetic-node', pid: 123, businessPort: 12005, instanceId: randomUUID(),
    configDigest: 'a'.repeat(64), proofKey: randomBytes(32).toString('base64url') };
  const facts = { targetSchema: RECOVERY_SCHEMA, challengeStatus: 'CONSUMED', templateUnchanged: true,
    readOnlyStateVerified: true, dbStateVerified: true, spills: 0, fileEvents: 0 };
  for (const finished of [false, true]) {
    const recovery = createOfflineRecoveryModel();
    let op;
    let aborted = false;
    const run = verifyAcceptedAbort({ recovery, nodes: [node], route: 'DIRECT_NODE',
      send(headers) { assert.equal(recovery.status(), 'UNKNOWN'); op = headers['X-D1-Operation-Id'];
        return { abort() { aborted = true; }, closed: Promise.resolve() }; },
      async waitAccepted() { return true; },
      async prove({ headers }) {
        assert.ok(aborted); assert.equal(headers['X-D1-Operation-Id'], op);
        if (!finished) return { operationState: 'IN_FLIGHT' };
        const signed = ['D2-HARNESS-V1', headers['X-D1-Nonce'], node.instanceId, node.pid,
          '127.0.0.1', node.businessPort, 'ISOLATED_MYSQL', node.configDigest, op, 'FINISHED'];
        return { instanceId: node.instanceId, pid: node.pid, address: '127.0.0.1', port: node.businessPort, profile: 'ISOLATED_MYSQL',
          configDigest: node.configDigest, operationState: 'FINISHED',
          proof: createHmac('sha256', Buffer.from(node.proofKey, 'base64url')).update(signed.join('\n')).digest('hex') };
      },
      async observe() { assert.equal(recovery.status(), 'UNKNOWN'); return facts; },
    });
    if (finished) assert.equal((await run).recovery, 'RECONCILED');
    else { await assert.rejects(run, { code: 'R08_RECOVERY_FINISHED_PROOF_REQUIRED' }); assert.equal(recovery.status(), 'UNKNOWN'); }
  }
});

test('entry performs zero probes by default or without authorization; all five live guards fail closed', async () => {
  const frozen = 'f'.repeat(40);
  const repo = process.cwd();
  const env = { R08_B2_AUTHORIZED: '1', R08_B2_FROZEN_SHA: frozen };
  const noGit = () => assert.fail('must not execute git');
  assert.equal((await main([], { readGit: noGit })).liveRun, 'NOT_RUN');
  await assert.rejects(main(['--run-r08-b2'], { env: {}, readGit: noGit }), { code: 'R08B2_AUTHORIZATION_REQUIRED' });
  for (const [key, value] of [['HOST', 'localhost'], ['PORT', '3306'], ['SCHEMA', 'face_d2_app']]) {
    await assert.rejects(main(['--run-r08-b2'], { env: { ...env, [`R08_B2_DB_${key}`]: value }, readGit: noGit }), { code: 'R08B2_DATABASE_TARGET' });
  }
  const git = (...values) => {
    const replies = [frozen, BRANCH, repo, '', ' M .gitignore\0 M scripts/windows/start_all.bat\0?? .agent-teams/smoke\0'];
    for (const [i, value] of values) replies[i] = value;
    return async () => replies.shift();
  };
  for (const [readGit, code] of [[git([0, '0'.repeat(40)]), 'R08B2_FROZEN_HEAD_MISMATCH'], [git([1, 'main']), 'R08B2_BRANCH_MISMATCH'],
    [git([3, 'staged\0']), 'R08B2_DIRTY_CHECKOUT'], [git([4, ' M src/file\0']), 'R08B2_DIRTY_CHECKOUT'],
    [git(), 'R08B2_SINGLE_UDS_TOPOLOGY_NOT_APPROVED']]) {
    await assert.rejects(main(['--run-r08-b2'], { readGit, root: repo, env, platform: 'win32' }), { code });
  }
});

test('Windows audit projects read-only CIM/WER summaries without paths or identities', async () => {
  const out = await readWindowsDumpAudit(async (script) => {
    assert.match(script, /Get-CimInstance -ClassName Win32_PageFileUsage/u);
    assert.match(script, /Get-Item -LiteralPath/u);
    assert.doesNotMatch(script, /(?:Set|Remove|New)-Item|Set-CimInstance/u);
    return { code: 0, output: JSON.stringify({ pageFile: { status: 'PRESENT', count: 1, allocatedMiB: 100, currentMiB: 20, path: 'private' },
      localDumps: { status: 'ABSENT' } }) };
  });
  assert.deepEqual(out.pageFile, { status: 'PRESENT', count: 1, allocatedMiB: 100, currentMiB: 20 });
  assert.equal(out.localDumps.status, 'ABSENT');
  assert.equal((await readWindowsDumpAudit(async () => ({ code: 1 }))).localDumps.status, 'UNAVAILABLE');
});
