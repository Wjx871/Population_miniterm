import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { main } from '../verify-r08b-security-closure.mjs';
import { createOfflineRecoveryModel, RECOVERY_SCHEMA } from '../r08a/dual-recovery.mjs';
import { INFERENCE_IMAGE_ID, UPSTREAMS } from '../r08a/r08-config.mjs';
import { BRANCH, FROZEN_BASE } from './entry-guard.mjs';
import { PHASES } from './campaign.mjs';
import { createRateWindows } from './rate-windows.mjs';

const AUTH = '/api/auth/';
const FACE = AUTH + 'face/';
const SELF = '/api/me/face/';
const key = () => randomBytes(32).toString('base64');
const uuid = 'da6700e2-f388-11f1-8000-080058000005';
const id = 'd'.repeat(64);
const shared = { rateLimitKey: key(), jwtSecret: key(), templateMasterKey: key(), templateKeyVersion: 'fixture-v1',
  templatePreviousKeys: '', consentVersion: 'face-consent-v0.2', hikariMaxPoolSize: 12 };
const timestamp = '2026-12-10T00:00:00.000000000Z';
const fakePassword = 'IN_MEMORY_ADAPTER_TEST_PASSWORD_SENTINEL';
const capturePolicy = { maxRequestBytes: 3145728, maxFrameBytes: 204800, maxFrames: 8 };
const captureKeys = { action: 'TURN_LEFT', expiresIn: 120, capturePolicy };
const failure = (status, errorCode) => ({ status, data: { errorCode } });
const success = (data = null) => ({ status: 200, data });

function instrument({ mixedReady, ambiguousAbort, delayedPost, badPeerSignature, secondFinished, midStageReplacement,
  badRelease, badRetryAfter = false, slowUserWindow = false } = {}) {
  const events = [];
  const challenges = new Map();
  const templates = new Map();
  const auth = new Map();
  const dead = new Set();
  const rate = new Map();
  const recovery = createOfflineRecoveryModel();
  let formal = { id, image: INFERENCE_IMAGE_ID, status: 'exited', started: timestamp, pid: 0, restarts: 0, oom: false };
  let stage = 0;
  let seq = 0;
  let nodeCount = 0;
  let revocations = 0;
  let latestLogoutInstanceId = null;
  let publicFailures = 0;
  let tab = [];
  let now = 0;
  let accepted;
  let getDelay;
  let report;
  let acceptedAbortSent = false;
  let active = [];
  let windowSample = 0;
  const windows = createRateWindows({ nowMs: () => now, sleepMs: async (ms) => { now += ms; } });
  const bank = (name) => {
    const p = rate.get(name);
    return p && now - p.start < 60_000 ? p : { start: now, count: 0, locked: false };
  };
  const count = (name) => {
    const p = bank(name);
    p.count++;
    rate.set(name, p);
  };
  const log = (method, status, node) => {
    const traceId = (++seq).toString(16).padStart(32, '0');
    tab.push({ time: '2026-12-10T00:00:00+00:00', method, status, requestTime: 0.009, traceId,
      upstream: UPSTREAMS[node] ?? '', upstreamStatus: node < 0 ? '' : String(status), upstreamTime: node < 0 ? '' : '0.005' });
    return traceId;
  };
  const issue = (username, purpose) => {
    const challengeId = randomBytes(32).toString('base64url');
    challenges.set(challengeId, { username, purpose, status: 'ISSUED' });
    return success({ ...captureKeys, challengeId, purpose, expiresAt: Date.now() + 120_000 });
  };
  const user = (track, group) => `r08b_${track.toLowerCase()}_${group.toLowerCase()}`;
  const mint = (username) => {
    const token = randomBytes(48).toString('base64url');
    auth.set(token, username);
    return success({ user: { username }, tokenType: 'Bearer', token, expiresIn: 3600 });
  };
  const stat = (username) => ({ status: templates.get(username)?.status ?? 'NOT_ENROLLED', faceServiceAvailable: stage !== 2,
    canEnroll: stage !== 2, canUpdate: false });
  const health = { database: 'UP', revocationMode: 'DURABLE_DB_REQUIRED', revocationStoreStatus: 'DB_PRIMARY_UP', redisStatus: 'DISABLED' };
  const read = (p, username) => p === '/api/health' ? success(health) : !username ? { status: 401, data: null }
    : p === '/api/approvals/pending' ? { status: 403, data: null } : success(p === SELF + 'status' ? stat(username) : {});
  const formId = (body) => /name="challengeId"\r\n\r\n([A-Za-z0-9_-]+)\r\n/u.exec(body.toString('latin1'))?.[1];
  function request(_front, { method, path, headers = {}, body }) {
    const nodeIndex = seq % 2;
    const node = active[nodeIndex];
    const claimed = headers.authorization?.slice(7);
    const who = auth.get(claimed);
    const json = headers['content-type'] === 'application/json' ? JSON.parse(body.toString('utf8')) : undefined;
    const challenge = body && !json ? challenges.get(formId(body)) : undefined;
    const fapiOff = stage === 2 && [FACE + 'challenge', FACE + 'login', SELF + 'reauth', SELF + 'enroll', SELF + 'template/update'].includes(path);
    let result;
    if (method === 'GET') result = read(path, who);
    else if (fapiOff) result = failure(503, 'FACE_SERVICE_UNAVAILABLE');
    else if (path === AUTH + 'login') result = mint(json.username);
    else if (path === AUTH + 'logout') { auth.delete(claimed); revocations++; latestLogoutInstanceId = node.identity.nodeId; result = success(); }
    else if (path === SELF + 'reauth') result = issue(who, json.purpose);
    else if (path === SELF + 'enroll') {
      challenge.status = 'CONSUMED'; templates.set(who, { status: 'ACTIVE', rowVersion: 1, payloadAllNull: false });
      node.calls.ENROLL++; result = success(stat(who));
    } else if (path === SELF + 'revoke') {
      if (templates.has(who)) templates.set(who, { status: 'REVOKED', rowVersion: 2, payloadAllNull: true });
      result = success(stat(who));
    } else if (path === FACE + 'challenge') {
      count('CHALLENGE_USER/' + json.username); count('CHALLENGE_IP'); result = issue(json.username, 'LOGIN');
    } else if (path === FACE + 'login') {
      assert.ok(challenge);
      const bucket = bank('ATTEMPT_USER/' + challenge.username);
      if (windowSample % 3 !== 0) events.push('window-write');
      if (bucket.count >= 5) {
        bucket.locked = true;
        result = failure(429, 'RATE_LIMITED');
        result.data.retryAfterSeconds = badRetryAfter ? 59 : 60;
      }
      else {
        count('ATTEMPT_USER/' + challenge.username); count('ATTEMPT_IP');
        if (challenge.status === 'CONSUMED') { result = failure(409, 'CHALLENGE_INVALID'); publicFailures++; }
        else {
          challenge.status = 'CONSUMED'; node.calls.LOGIN++;
          if (stage === 1 && formal.status === 'exited') result = failure(503, 'FACE_SERVICE_UNAVAILABLE');
          else if (stage === 3 && getDelay() === 5600) { node.timeouts++; result = failure(503, 'FACE_SERVICE_UNAVAILABLE'); }
          else if (stage === 1) { result = failure(422, 'NO_FACE'); publicFailures++; }
          else if (challenge.username === user('B', 'ACTIVE_MATCH')) result = mint(challenge.username);
          else { result = failure(401, 'FACE_AUTH_FAILED'); publicFailures++; }
        }
      }
    } else assert.fail(path);
    if (headers['X-D1-Operation-Id']) node.operations.add(headers['X-D1-Operation-Id']);
    const traceId = log(method, result.status, nodeIndex);
    if (slowUserWindow && windowSample % 3 !== 0 && path === FACE + 'login') now += 15_500;
    return { status: result.status, durationMs: 10, headers: { 'x-trace-id': traceId, 'cache-control': 'no-store', 'retry-after': '60' },
      value: { code: result.status, data: result.data, message: 'fixture', timestamp: Date.now() } };
  }
  const storage = { sampler: { fileEvents: 0 }, storage: { runtimeWritableLayerDelta: 0, watcherNoTempWrites: true,
    swapZero: true, errorLogSanitized: true, finalFiles: 0 } };
  const edge = (_runtime) => ({
    async call(action, fields) {
      if (action === 'snapshot' && acceptedAbortSent && delayedPost) log('POST', 499, 0);
      const accessLog = tab.map((row) => JSON.stringify(row)).join('\n');
      if (action === 'preflight') return { host: 'yixun-face-auth', uid: 1000, gid: 1000, portFree: true, formal,
        availableMemoryBytes: 3 * 1024 ** 3, availableDiskBytes: 9 * 1024 ** 3, swapTotalBytes: 0 };
      if (action === 'dump_audit') return { observed: fields?.hostOnly === true ? 'host' : 'nginx' };
      if (action === 'start') { assert.equal(fields.mode, 'active-active'); assert.equal(fields.workerProcesses, 2);
        return { started: true, nativeConfigTest: true, workers: 2, mode: 'active-active', hostPort: 18443 }; }
      if (action === 'access-log') { events.push('access-log'); return { accessLog }; }
      if (action === 'snapshot') return { ...storage, accessLog };
      if (action === 'stop') return { ...storage, accessLog, stopped: true, portReleased: true,
        stopReceipt: { status: 'exited', pid: 0, timeoutSeconds: 4 } };
      if (action === 'sync-formal') {
        assert.equal(fields.expectedId, id);
        assert.equal(fields.expectedStatus, formal.status);
        assert.equal(fields.expectedStarted, formal.started);
        events.push('sync-' + formal.status);
        return { formal: midStageReplacement ? { ...formal, id: 'e'.repeat(64) } : formal };
      }
      assert.fail(action);
    },
    async connect(nodes, expected, { formalState }) {
      assert.equal(expected, id); assert.equal(formalState, formal.status);
      stage++;
      assert.deepEqual(nodes.map((n) => n.ready.faceAuthEnabled), [stage !== 2, stage !== 2]);
      active = nodes;
      tab = [];
      const old = stage;
      events.push('edge-start-' + stage);
      _runtime.own(async () => { events.push('edge-close-' + old); });
      return { port: 12000, formal, async verify() {} };
    },
  });
  const deps = {
    windows, async knownYixun() { return 'fixture'; }, async readStageA() { return { status: 'COMPLETED', runId: 'fixture' }; },
    async assertPriorProxyReconciled() {}, prepareDualRecovery: () => recovery, async isFree() { return true; },
    async acquireWorkspace() { return { async scratch() { return 'fixture'; }, async recycleScratch() { events.push('scratch'); },
      async write(bytes) { report = JSON.parse(bytes); return 'redacted-test-handle'; },
      async release() {
        if (badRelease) throw Object.assign(new Error('fixture'), { code: 'R08B2_LOCK_RELEASE' });
        events.push('release');
      },
      async revise(bytes, old) { assert.deepEqual(JSON.parse(old), report); report = JSON.parse(bytes); } }; },
    async classpath() { return 'fixture'; }, async mkdir() {}, secretValues() { return { ...shared }; }, edgeControl: edge,
    async readWindows() { return { observed: 'fixture' }; },
    async issueCertificates() { return { 'server.key': 'IN_MEMORY_CERT_KEY_SENTINEL', 'server.crt': 'fixture-crt', 'ca.crt': 'fixture-ca' }; },
    async openR08Database(runtime) { runtime.own(async () => { events.push('db-stop'); });
      return { javaDbConfig: () => ({ expectedSchema: RECOVERY_SCHEMA, expectedServerUuid: uuid, expectedDatadir: 'D:/isolated-test',
        dbUrl: 'jdbc:mysql://127.0.0.1:13328/face_d2_app_r08?guarded', dbPassword: fakePassword }) }; },
    async observeR08(_db, { username } = {}) { return { activeTemplateCount: [...templates.values()].filter((t) => t.status === 'ACTIVE').length,
      transactions: 0, appSessions: 0, d2: { unchanged: true }, template: templates.has(username) ? [templates.get(username)] : [],
      revocations, latestLogoutInstanceId }; },
    async createR08B2Fixtures(_db, { track }) { return { track, username(group) { return user(track, group); },
      credentials(group) { return { username: user(track, group), password: fakePassword }; } }; },
    async finalizeR08B2Fixtures() { return { transitionsVerified: true,
      enrolledGroups: ['ACTIVE_MATCH', 'ACTIVE_NONMATCH', 'REVOKED', 'DISABLED_USER', 'DISABLED_ROLE', 'SYSTEM_ADMIN_LEGACY_ACTIVE'] }; },
    async cleanupR08B2Fixtures(_db, fixture, { assertJvmsStopped }) {
      assert.equal(await assertJvmsStopped(), true);
      for (const k of templates.keys()) if (k.startsWith('r08b_' + fixture.track.toLowerCase() + '_')) templates.delete(k);
      events.push('fixtures-' + fixture.track);
    },
    async observeR08B2Challenge(_db, challenge) { return { status: challenges.get(challenge).status, unexpired: true }; },
    async observeR08B2Attempt(_db, { username }) {
      events.push('window-sample-' + (++windowSample));
      const u = bank('ATTEMPT_USER/' + username);
      const ip = bank('ATTEMPT_IP');
      const current = (b) => b.count ? b.start + 60_000 - now : 0;
      return { dbNow: new Date(Date.parse(timestamp) + now).toISOString(), attemptCount: u.count, locked: u.locked,
        remainingWindowMs: current(u), ipAttemptCount: ip.count, ipLocked: ip.locked, ipRemainingWindowMs: current(ip) };
    },
    async beginR08B2Audit() { return publicFailures; },
    async observeR08B2Audit(_db, start) { const count = publicFailures - start;
      return { count, publicPath: count, nullUser: count, sensitiveFields: 0, unexpectedEvents: 0,
        byEvent: { FACE_LOGIN_FAILED: count, FACE_RATE_LIMITED: 0, FACE_SERVICE_ERROR: 0 } }; },
    async observeR08B2Rate(_db, { usernames }) {
      const values = (keys) => { const a = keys.map(bank); return { count: a.filter((p) => p.count > 0).length,
        attempts: a.reduce((n, p) => n + p.count, 0), locked: a.filter((p) => p.locked).length }; };
      const byScope = Object.fromEntries(['ATTEMPT_IP', 'CHALLENGE_IP', 'ATTEMPT_USER', 'CHALLENGE_USER'].map((k) =>
        ['LOGIN_' + k, values(k.endsWith('_IP') ? [k] : usernames.map((u) => k + '/' + u))]));
      return { byScope, total: values([...rate.keys()]), tableTotal: values([...rate.keys()]) };
    },
    async initAzure(_repo, own) {
      formal = { ...formal, status: 'running', pid: 22, started: '2026-12-10T00:00:01.000000000Z' };
      own(async () => { formal = { ...formal, status: 'exited', pid: 0 }; events.push('azure-stop'); });
      return { inferenceToken: 'IN_MEMORY_INFERENCE_TOKEN_SENTINEL', async readDumpLimits() { return { pid: 22, dumpable: 'UNAVAILABLE' }; },
        async stopContainer() { formal = { ...formal, status: 'exited', pid: 0 }; return { state: 'exited', started: formal.started, tunnelPid: 17, port8870Free: true }; },
        async restartContainer() { formal = { ...formal, status: 'running', pid: 23, started: '2026-12-10T00:00:02.000000000Z' };
          return { state: 'running', started: formal.started, tunnelPid: 17, probes: [401, 404, 200, 200] }; } };
    },
    async startNode({ nodeId, shared: settings, runtime, extraJvmFlags, expectedInferencePort, expectedFaceAuthEnabled, requireHeapDumpDisabled }) {
      const serial = ++nodeCount;
      const identity = { nodeId, instanceId: randomUUID(), pid: serial + 15, businessPort: 12000 + serial, configDigest: 'a'.repeat(64),
        sharedConfigDigest: 'b'.repeat(64), proofKey: randomBytes(32).toString('base64url') };
      assert.equal(settings.rateLimitKey, shared.rateLimitKey);
      assert.equal(expectedInferencePort, nodeCount > 4 ? 19000 : 18870);
      assert.deepEqual(extraJvmFlags, ['-XX:-HeapDumpOnOutOfMemoryError']); assert.equal(requireHeapDumpDisabled, true);
      const attested = mixedReady && serial === 4 ? !expectedFaceAuthEnabled : expectedFaceAuthEnabled;
      const node = { operations: new Set(), calls: { ENROLL: 0, UPDATE: 0, LOGIN: 0, OTHER: 0 }, timeouts: 0, identity,
        ready: { faceAuthEnabled: attested, jvmHeapDumpDisabled: true }, async assertOwner() { assert.ok(!dead.has(serial)); },
        async metric() { return 0; }, async timing() {
          const sampleCount = Object.values(node.calls).reduce((n, v) => n + v, 0);
          const ticks = sampleCount > 0 ? 4 : null;
          return { sampleCount, droppedCount: 0, timeoutCount: node.timeouts, p50Ms: ticks, p95Ms: ticks, maxMs: ticks,
            byPurpose: Object.fromEntries(Object.entries(node.calls).map(([name, count]) => [name, { count,
              timeoutCount: name === 'LOGIN' ? node.timeouts : 0 }])) };
        }, async proof(headers) {
          const op = headers['X-D1-Operation-Id'];
          const operationState = node.operations.has(op) ? 'FINISHED' : 'UNKNOWN';
          const message = ['D2-HARNESS-V1', headers['X-D1-Nonce'], identity.instanceId, identity.pid, '127.0.0.1', identity.businessPort,
            'ISOLATED_MYSQL', identity.configDigest, op, operationState].join('\n');
          return { instanceId: identity.instanceId, pid: identity.pid, address: '127.0.0.1', port: identity.businessPort, profile: 'ISOLATED_MYSQL',
            configDigest: identity.configDigest, operationState, proof: badPeerSignature && operationState === 'UNKNOWN'
              ? '0'.repeat(64) : createHmac('sha256', Buffer.from(identity.proofKey, 'base64url')).update(message).digest('hex') };
        },
      };
      runtime.ports.add(identity.businessPort);
      runtime.own(async () => { dead.add(serial); events.push('jvm-' + serial); });
      return node;
    },
    async createSyntheticInference({ onAnalyzeAccepted, delayMs }) {
      accepted = onAnalyzeAccepted; getDelay = delayMs;
      return { port: 19000, async close() { events.push('synthetic'); } };
    },
    probeHttps: request,
    async direct(_port, path, headers) { const r = read(path, auth.get(headers.authorization?.slice(7)));
      return { status: r.status, json: { data: r.data } }; },
    openHttps({ headers }) {
      const req = new EventEmitter();
      let wasSent = false;
      req.end = (buffer) => {
        wasSent = true;
        acceptedAbortSent = true;
        assert.equal(getDelay(), 5600);
        const challenge = challenges.get(formId(buffer)); challenge.status = 'CONSUMED';
        const node = active[1]; node.operations.add(headers['X-D1-Operation-Id']); node.calls.LOGIN++;
        if (secondFinished) active[0].operations.add(headers['X-D1-Operation-Id']);
        accepted({ purpose: 'LOGIN', frameCount: 3 });
      };
      req.write = (_chunk, cb) => cb();
      req.destroy = () => { log('POST', 499, wasSent ? 1 : -1);
        if (wasSent && ambiguousAbort) log('POST', 499, 0);
        req.emit('close'); };
      return { req, response: Promise.resolve() };
    },
    async until(fn, _ms, code) { assert.ok(await fn(), code); },
  };
  return { deps, events, get report() { return report; }, recovery };
}

const head = 'a'.repeat(40);
async function run(fixture) {
  const calls = [];
  const root = process.cwd();
  const reply = [head, BRANCH, root, '', ' M .gitignore\0 M scripts/windows/start_all.bat\0?? .agent-teams/test\0', ''];
  const result = await main(['--run-r08-b2'], { root, platform: 'win32', env: { R08_B2_AUTHORIZED: '1', R08_B2_FROZEN_SHA: head },
    readGit: async (args) => { calls.push(args); return reply.shift(); }, deps: fixture.deps });
  assert.deepEqual(calls.at(-1), ['merge-base', '--is-ancestor', FROZEN_BASE, head]);
  return result;
}

test('authorized driver runs all 14 stages with injected I/O, including signed dual UDS cancel recovery', async () => {
  const f = instrument();
  const result = await run(f);
  assert.equal(result.result, 'PASS', JSON.stringify({ result,
    stop: f.report?.records.find((r) => r.data.action === 'STOP')?.data?.phase,
    last: f.report?.records.slice(-4).map((r) => ({ name: r.name, phase: r.data.phase, status: r.data.status, code: r.data.code })) }));
  assert.deepEqual(f.report.completed, PHASES);
  assert.equal(f.report.evidenceLevel, 'E1');
  assert.equal(f.report.liveRun, 'NOT_RUN');
  assert.equal(f.report.statistics.complete, true);
  const windows = f.report.records.filter((x) => x.name === 'USER_WINDOW').map((x) => x.data);
  assert.equal(windows.length, 2);
  for (const w of windows) {
    assert.equal(w.batchVerified, true);
    assert.deepEqual(w.attempts.map((a) => a.status), [422, 422, 422, 422, 422, 429]);
    assert.equal(w.beforeSixth.attemptCount, 5);
    assert.equal(w.afterSixth.locked, true);
    assert.equal(w.attempts[5].retryAfterSeconds, 60);
  }
  const n = f.events.indexOf('window-sample-1');
  assert.deepEqual(f.events.slice(n, n + 10), ['window-sample-1', ...Array(5).fill('window-write'),
    'window-sample-2', 'window-write', 'window-sample-3', 'access-log']);
  assert.deepEqual(f.events.filter((v) => v.startsWith('sync-')), ['sync-exited', 'sync-running']);
  const cancel = f.report.records.find((row) => row.name === 'ACCEPTED_ABORT');
  assert.equal(cancel.data.upstream, UPSTREAMS[1]);
  assert.equal(cancel.data.association, 'EXCLUSIVE_POST_DELTA_SIGNED_FINISHED_PEER_UNKNOWN_AND_DB');
  assert.deepEqual(f.events.slice(-10), ['edge-close-3', 'jvm-6', 'jvm-5', 'synthetic', 'azure-stop',
    'fixtures-B', 'fixtures-A', 'db-stop', 'scratch', 'release']);
});

test('a 429 with disagreeing Retry-After fields keeps the pending operation unknown', async () => {
  const f = instrument({ badRetryAfter: true });
  const result = await run(f);
  assert.equal(result.failureCode, 'R08B2_RATE_LIMIT_RESPONSE');
  assert.equal(f.recovery.status(), 'UNKNOWN');
  assert.ok(result.cleanupErrors.includes('R08B2_PROXY_RECOVERY_REQUIRED'));
});

test('slow client cannot claim a missing limit after the database window elapsed', async () => {
  const f = instrument({ slowUserWindow: true });
  const result = await run(f);
  assert.equal(result.failureCode, 'R08B2_A_W3_WINDOW_PRECONDITION');
  assert.equal(result.result, 'FAIL');
  assert.equal(f.recovery.status(), 'RECONCILED');
  assert.deepEqual(result.cleanupErrors, []);
  const w = f.report.records.find((x) => x.name === 'USER_WINDOW').data;
  assert.equal(w.batchVerified, true);
  assert.equal(w.attempts.length, 5);
  assert.ok(w.beforeSixth.attemptCount < 5);
  assert.equal(w.afterSixth, null);
});

test('real adapter fails closed on mixed JVM switches or unreported formal identity drift', async () => {
  for (const [options, reason] of [[{ mixedReady: true }, 'R08_SHARED_CONFIG_MISMATCH'],
    [{ midStageReplacement: true }, 'R08B2_FORMAL_SYNC_FAILED']]) {
    const f = instrument(options);
    const result = await run(f);
    assert.equal(result.result, 'FAIL');
    assert.equal(result.failureCode, reason);
    assert.ok(f.events.includes('azure-stop') && f.events.includes('db-stop'));
    assert.doesNotMatch(JSON.stringify(f.report), /IN_MEMORY_/u);
  }
});

test('ambiguous/late fresh log, forged peer proof or two FINISHED receipts keep UNKNOWN and retain lock and fixtures', async () => {
  for (const options of [{ ambiguousAbort: true }, { delayedPost: true }, { secondFinished: true }, { badPeerSignature: true }]) {
    const f = instrument(options);
    const result = await run(f);
    assert.equal(result.result, 'FAIL', JSON.stringify(result));
    assert.equal(f.recovery.status(), 'UNKNOWN', JSON.stringify(options));
    assert.ok(result.cleanupErrors.includes('R08B2_PROXY_RECOVERY_REQUIRED'));
    assert.ok(!f.events.some((e) => e.startsWith('fixtures-') || e === 'release'));
    assert.ok(f.events.includes('db-stop'));
  }
});

test('a failed run-lock release is recorded in the stored receipt as well as the return value', async () => {
  const f = instrument({ badRelease: true });
  const result = await run(f);
  assert.equal(result.result, 'FAIL');
  assert.equal(f.report.result, 'FAIL');
  assert.deepEqual(f.report.cleanupErrors, ['R08B2_LOCK_RELEASE']);
  assert.deepEqual(result.cleanupErrors, f.report.cleanupErrors);
});
