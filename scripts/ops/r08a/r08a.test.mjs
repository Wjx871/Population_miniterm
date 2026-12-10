import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertPinnedImage, assertResourceBudget, assertSharedInstanceConfig, describeTransport, INFERENCE_IMAGE_ID,
  MIN_AVAILABLE_DISK_BYTES, MIN_AVAILABLE_MEMORY_BYTES, NGINX_IMAGE, PYTHON_IMAGE, renderR08Config,
  TARGET_SCHEMA, UPSTREAMS, validateAccessLog, VERSIONS } from './r08-config.mjs';
import { FIXTURE_PREFIX, RECOVERY_NAME, fixedRecoveryLocation, openDualRecovery, openRecoveryFixture } from './dual-recovery.mjs';
import { issueCertificates, recycleRunChild, RUNTIME_ROOT, run, sha256 } from '../r07a/linux-ssh-harness.mjs';

const WINDOWS = process.platform === 'win32';
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const TRACE = 'b'.repeat(32);
const keys = () => randomBytes(32).toString('base64');
const bizProofKey = () => randomBytes(32).toString('base64url');
function pair() {
  const shared = {
    expectedSchema: TARGET_SCHEMA, expectedServerUuid: randomUUID(), expectedDatadir: 'D:/review-only/data',
    jwtSecret: bizProofKey(), templateKeyVersion: 'test-v1', templateMasterKey: keys(), templatePreviousKeys: '',
    rateLimitKey: keys(), consentVersion: 'face-consent-v0.2', revocationMode: 'DURABLE_DB_REQUIRED',
    redisEnabled: false, hikariMaxPoolSize: 12, configDigest: 'a'.repeat(64), ...VERSIONS,
  };
  return [1, 2].map((i) => ({ ...shared, instanceId: randomUUID(), nodeId: `node-${i}`, proofKey: bizProofKey(),
    businessPort: 19080 + i, pid: 1100 + i }));
}

function logRow(fields = {}) {
  return JSON.stringify({ time: '2026-12-10T00:00:00Z', method: 'POST', status: 504, requestTime: 10.0, traceId: TRACE,
    upstream: UPSTREAMS[0], upstreamStatus: '504', upstreamTime: '10.000', ...fields });
}

test('R08 template keeps all seven exact face handlers, upload bounds, private routes and trusted headers', () => {
  const a3 = readFile(new URL('../../../config/nginx/face-auth-https-linux-dual-isolated.conf.template', import.meta.url), 'utf8');
  const config = renderR08Config();
  const backup = renderR08Config({ mode: 'active-backup', workerProcesses: 2 });
  assert.match(config, /server unix:\/run\/r08a\/upstreams\/u2\.sock max_fails=0;/u);
  assert.match(backup, /server unix:\/run\/r08a\/upstreams\/u2\.sock max_fails=0 backup;/u);
  assert.match(backup, /worker_processes 2;/u);
  const paths = ['me/face/status', 'me/face/reauth', 'me/face/enroll', 'me/face/template/update', 'me/face/revoke',
    'auth/face/challenge', 'auth/face/login'];
  return a3.then((source) => {
    const loc = (text, name) => text.match(new RegExp(`location = /api/${name} \\{[\\s\\S]*?\\n {8}\\}`, 'u'))?.[0];
    for (const path of paths) {
      const block = loc(config, path);
      assert.ok(block);
      assert.equal(loc(backup, path), block);
      // R08 repeats the inherited `off` inside the face locations to make the write boundary explicit.
      const effective = (value) => value.replace(/^ +proxy_next_upstream off;\r?\n/mu, '');
      assert.equal(effective(loc(source, path)), effective(block));
      for (const rule of ['proxy_next_upstream off;', 'proxy_request_buffering off;', 'proxy_buffering off;']) assert(block.includes(rule));
    }
    assert.equal(config.match(/client_max_body_size 3m;/gu).length, 3);
    for (const directive of ['client_max_body_size 10m;', 'error_page 418 = @api_mutation;', 'proxy_next_upstream_timeout 5s;',
      'proxy_next_upstream_tries 2;', 'proxy_set_header X-Forwarded-For $remote_addr;', 'proxy_set_header X-Real-IP $remote_addr;',
      'proxy_set_header Forwarded "";', 'proxy_set_header X-Forwarded-Proto $scheme;', 'add_header Cache-Control "no-store" always;']) {
      assert(config.includes(directive));
    }
    assert.match(config, /location ~\* .*_d1.*_d2.*internal.*diag.*actuator[^\n]*\{\s*return 404;/u);
    assert.match(config, /location @api_mutation \{[\s\S]*?proxy_next_upstream off;/u);
  });
});

test('renderer, image pins and transport reject configuration injection and ambiguous topology', () => {
  for (const value of [{ mode: 'backup; include /tmp/x;' }, { workerProcesses: '2' }, { httpsPort: 0 },
    { upstream: 'localhost' }, { tlsKey: '/tmp/x' }]) assert.throws(() => renderR08Config(value), /INVALID_R08/u);
  for (const image of [NGINX_IMAGE, PYTHON_IMAGE, INFERENCE_IMAGE_ID]) assert.equal(assertPinnedImage(image), image);
  assert.throws(() => assertPinnedImage('docker.io/library/nginx:stable-alpine'), /UNAPPROVED/u);
  const options = { javaAPort: 19201, javaBPort: 19202, runId: '0123456789abcdef' };
  const a = describeTransport(options);
  assert.equal(a.address, '100.105.79.96');
  assert.equal(a.hostNetworking, false);
  assert.equal(a.hostGateway, false);
  assert.equal(a.publicFallback, false);
  assert.equal(a.nginxSocketMount.readOnly, true);
  assert(a.sshArgs.includes('/tmp/yixun-r08a-0123456789abcdef/upstreams/u1.sock:127.0.0.1:19201'));
  assert.throws(() => describeTransport({ ...options, scheme: 'B' }), /PREFLIGHT_REQUIRED/u);
  const b = describeTransport({ ...options, scheme: 'B', streamLocalUnsupported: true });
  assert(b.sshArgs.includes('127.0.0.1:18182:127.0.0.1:19202'));
  assert.equal(b.bridge.unprivileged, true);
  assert.equal(b.bridge.persistentBuffering, false);
  for (const bad of [{ runId: '../../etc' }, { javaBPort: options.javaAPort }, { publicFallback: true }]) {
    assert.throws(() => describeTransport({ ...options, ...bad }), /INVALID_R08/u);
  }
});

test('strict eight-field log accepts one or two socket attempts and rejects secrets and malformed rows', () => {
  const double = logRow({ upstream: UPSTREAMS.join(', '), upstreamStatus: '502, 200', upstreamTime: '0.007, 0.031' });
  assert.equal(validateAccessLog(`${logRow()}\n${double}\n${logRow({ upstream: '-', upstreamStatus: '-', upstreamTime: '-' })}`).length, 3);
  for (const bad of [logRow({ upstream: '127.0.0.1:1234' }), logRow({ upstreamStatus: '502, 200' }),
    logRow({ extra: 1 }), logRow().replace('"status":504', '"status":504,"status":200'),
    logRow({ traceId: 'x' })]) assert.throws(() => validateAccessLog(bad), /INVALID_R08_ACCESS_LOG/u);
  assert.throws(() => validateAccessLog(logRow(), [TRACE]), /SENSITIVE_R08_ACCESS_LOG/u);
  assert.throws(() => validateAccessLog(logRow({ upstream: 'Bearer r08-synthetic-canary' })), /SENSITIVE_R08_ACCESS_LOG/u);
});

test('shared configuration requires one exact R08 schema, equal explicit settings and independent identities and pools', () => {
  const [a, b] = pair();
  const result = assertSharedInstanceConfig(a, b);
  assert.equal(result.schema, TARGET_SCHEMA);
  assert.equal(result.requiredPoolSize, 12);
  assert(!JSON.stringify(result).includes(a.jwtSecret));
  assert(!JSON.stringify(result).includes(a.proofKey));
  for (const field of ['jwtSecret', 'expectedServerUuid', 'expectedDatadir', 'templateKeyVersion', 'templateMasterKey',
    'templatePreviousKeys', 'rateLimitKey', 'consentVersion', 'modelBundleVersion', 'preprocessVersion', 'policyVersion',
    'revocationMode', 'redisEnabled']) {
    assert.throws(() => assertSharedInstanceConfig(a, { ...b, [field]: undefined }), /INVALID_R08_SHARED_CONFIG/u);
  }
  assert.throws(() => assertSharedInstanceConfig(a, { ...b, templateMasterKey: keys() }), /SHARED_CONFIG_MISMATCH/u);
  assert.throws(() => assertSharedInstanceConfig(a, { ...b, expectedSchema: 'face_d2_app' }), /INVALID_R08_SHARED_CONFIG/u);
  for (const field of ['pid', 'instanceId', 'nodeId', 'businessPort', 'proofKey']) {
    assert.throws(() => assertSharedInstanceConfig(a, { ...b, [field]: a[field] }), /DUPLICATE_R08_INSTANCE/u);
  }
  assert.throws(() => assertSharedInstanceConfig(a, { ...b, hikariMaxPoolSize: 11 }), /INSUFFICIENT_R08_POOL/u);
  assert.throws(() => assertSharedInstanceConfig(a, b, { maxConcurrentT2: 16, margin: 1 }), /INVALID_R08_POOL/u);
});

test('Azure combined memory/disk/swap budgets fail closed at the respective boundary', () => {
  const spec = { availableMemoryBytes: MIN_AVAILABLE_MEMORY_BYTES, availableDiskBytes: MIN_AVAILABLE_DISK_BYTES, swapTotalBytes: 0 };
  assert.equal(assertResourceBudget(spec).peakMemoryBytes, 1920 * 1024 ** 2);
  assert.throws(() => assertResourceBudget({ ...spec, availableMemoryBytes: spec.availableMemoryBytes - 1 }), /MEMORY/u);
  assert.throws(() => assertResourceBudget({ ...spec, availableDiskBytes: spec.availableDiskBytes - 1 }), /DISK/u);
  assert.throws(() => assertResourceBudget({ ...spec, swapTotalBytes: 1 }), /SWAP/u);
});

async function withFixture(fn) {
  const root = await realpath(tmpdir());
  const path = await mkdtemp(join(root, FIXTURE_PREFIX));
  try { await fn(path); }
  finally { await recycleRunChild(root, basename(path)); }
}

const observation = { targetSchema: TARGET_SCHEMA, readOnlyStateVerified: true, dbStateVerified: true };
const begin = (store, route, nodes) => store.begin({ route, path: '/api/me/face/enroll', step: 'D-04', nodes });
function signedReceipt(store, operation, node, state = 'FINISHED') {
  const { headers } = store.proofChallenge(operation, node.nodeId);
  const base = { instanceId: node.instanceId, pid: node.pid, address: '127.0.0.1', port: node.businessPort,
    profile: 'ISOLATED_MYSQL', configDigest: node.configDigest, operationState: state };
  const proof = createHmac('sha256', Buffer.from(node.proofKey, 'base64url')).update(['D2-HARNESS-V1', headers['X-D1-Nonce'],
    base.instanceId, base.pid, base.address, base.port, base.profile, base.configDigest, operation, state].join('\n')).digest('hex');
  return { ...base, proof };
}
function accept(store, operation, node) {
  store.acceptFinishedProof(operation, node.nodeId, signedReceipt(store, operation, node), node.proofKey);
}

test('DIRECT_NODE publishes UNKNOWN before dispatch, reconciles a final reply and rejects stale completion',
  { skip: !WINDOWS }, () => withFixture(async (dir) => {
    const [node] = pair();
    const store = openRecoveryFixture(dir);
    assert.equal(store.status(), 'EMPTY');
    const op = begin(store, 'DIRECT_NODE', [node]);
    const raw = await readFile(join(dir, RECOVERY_NAME), 'utf8');
    assert.equal(JSON.parse(raw).status, 'UNKNOWN');
    for (const secret of [node.jwtSecret, node.proofKey, node.rateLimitKey, node.templateMasterKey]) assert(!raw.includes(secret));
    assert.throws(() => begin(openRecoveryFixture(dir), 'DIRECT_NODE', [node]), /STATE_UNKNOWN/u);
    assert.throws(() => store.complete(op, { status: 503, value: { code: 503, timestamp: 0, message: 'unavailable' } }), /FINAL_RESPONSE/u);
    store.complete(op, { status: 422, value: { code: 422, timestamp: 0, message: 'rejected' } });
    assert.equal(openRecoveryFixture(dir).status(), 'RECONCILED');
    assert.throws(() => store.complete(op, {}), /OPERATION_MISMATCH/u);
  }));

test('DIRECT_NODE recovery after reopen needs matching signed FINISHED and both observations',
  { skip: !WINDOWS }, () => withFixture((dir) => {
    const [node] = pair();
    const op = begin(openRecoveryFixture(dir), 'DIRECT_NODE', [node]);
    const reopened = openRecoveryFixture(dir);
    assert.throws(() => reopened.complete(op, { status: 200, value: { code: 200, timestamp: 0, message: 'ok' } }), /FINAL_RESPONSE/u);
    assert.throws(() => reopened.reconcile(op, observation), /FINISHED_PROOF_REQUIRED/u);
    const inFlight = signedReceipt(reopened, op, node, 'IN_FLIGHT');
    assert.throws(() => reopened.acceptFinishedProof(op, node.nodeId, inFlight, node.proofKey), /INVALID_PROOF/u);
    const receipt = signedReceipt(reopened, op, node);
    assert.throws(() => reopened.acceptFinishedProof(op, node.nodeId, receipt, bizProofKey()), /INVALID_PROOF/u);
    assert.throws(() => reopened.acceptFinishedProof(op, node.nodeId, receipt, node.proofKey), /INVALID_PROOF/u);
    const impostor = { ...node, proofKey: bizProofKey() };
    assert.throws(() => reopened.acceptFinishedProof(op, node.nodeId, signedReceipt(reopened, op, impostor),
      impostor.proofKey), /INVALID_PROOF/u);
    accept(reopened, op, node);
    assert.throws(() => reopened.reconcile(op, { ...observation, dbStateVerified: false }), /OBSERVATION_REQUIRED/u);
    reopened.reconcile(op, observation);
    assert.equal(reopened.status(), 'RECONCILED');
  }));

test('PROXIED_DUAL rejects one FINISHED unless a unique trusted trace names that same single upstream',
  { skip: !WINDOWS }, () => withFixture((dir) => {
    const nodes = pair();
    const store = openRecoveryFixture(dir);
    const op = begin(store, 'PROXIED_DUAL', nodes);
    store.bindTrace(op, TRACE);
    assert.throws(() => store.bindTrace(op, 'c'.repeat(32)), /INVALID_TRACE/u);
    const reopened = openRecoveryFixture(dir);
    assert.equal(reopened.snapshot().traceId, TRACE);
    accept(reopened, op, nodes[0]);
    for (const accessLog of [undefined, logRow({ method: 'GET' }), logRow({ traceId: 'c'.repeat(32) }),
      logRow({ upstream: UPSTREAMS[1] }), `${logRow()}\n${logRow()}`,
      logRow({ upstream: UPSTREAMS.join(', '), upstreamStatus: '502, 504', upstreamTime: '0.001, 10.000' })]) {
      assert.throws(() => reopened.reconcile(op, { ...observation, accessLog }), /DUAL_COMPLETION_UNVERIFIED/u);
      assert.equal(reopened.status(), 'UNKNOWN');
    }
    reopened.reconcile(op, { ...observation, accessLog: logRow() });
    assert.equal(reopened.status(), 'RECONCILED');
  }));

test('PROXIED_DUAL permits both signed confirmations or both old processes exited plus zero transactions',
  { skip: !WINDOWS }, () => withFixture((dir) => {
    const nodes = pair();
    const store = openRecoveryFixture(dir);
    let op = begin(store, 'PROXIED_DUAL', nodes);
    accept(store, op, nodes[0]);
    accept(store, op, nodes[1]);
    store.reconcile(op, observation);
    assert.equal(store.status(), 'RECONCILED');
    op = begin(store, 'PROXIED_DUAL', nodes);
    const stoppedNodes = nodes.map(({ instanceId, nodeId, pid }) => ({ instanceId, nodeId, pid, processExited: true }));
    assert.throws(() => store.reconcile(op, { ...observation, stoppedNodes, activeInnoDbTransactions: 1 }), /DUAL_COMPLETION_UNVERIFIED/u);
    assert.throws(() => store.reconcile(op, { ...observation, stoppedNodes: stoppedNodes.slice(0, 1),
      activeInnoDbTransactions: 0 }), /DUAL_COMPLETION_UNVERIFIED/u);
    store.reconcile(op, { ...observation, stoppedNodes, activeInnoDbTransactions: 0 });
    assert.equal(store.status(), 'RECONCILED');
  }));

test('fixed recovery path rejects old D2 paths, other files and redirected LOCALAPPDATA before file access',
  { skip: !WINDOWS }, () => withFixture(async (dir) => {
    const known = 'C:\\Synthetic\\Local';
    assert.equal(fixedRecoveryLocation(known, known.toUpperCase()), join(known, 'yixun', 'r08-dual-recovery', RECOVERY_NAME));
    assert.throws(() => fixedRecoveryLocation(known, 'D:\\redirected'), /LOCALAPPDATA_MISMATCH/u);
    assert.throws(() => openDualRecovery(join(dir, 'face_d2_app.json')), /PATH_OVERRIDE_FORBIDDEN/u);
    assert.throws(() => openRecoveryFixture(join(dir, 'd2-business-recovery')), /UNSAFE_FIXTURE_PATH/u);
    const code = `import { openDualRecovery } from ${JSON.stringify(new URL('./dual-recovery.mjs', import.meta.url).href)};
      try { openDualRecovery(); process.exitCode = 2; } catch (error) {
        process.exitCode = error.code === 'R08_RECOVERY_LOCALAPPDATA_MISMATCH' ? 0 : 3;
      }`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: REPO, env: { ...process.env, LOCALAPPDATA: dir }, windowsHide: true, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(run.status, 0);
    await writeFile(join(dir, 'face_d2_app.json'), '{}', { flag: 'wx' });
    assert.throws(() => openRecoveryFixture(dir), /ALTERNATE_MARKER/u);
  }));

test('pending side file and malformed or duplicate-key persisted marker fail closed', { skip: !WINDOWS }, async () => {
  await withFixture(async (dir) => {
    await writeFile(join(dir, `${RECOVERY_NAME}.pending`), 'incomplete', { flag: 'wx' });
    assert.throws(() => openRecoveryFixture(dir), /ALTERNATE_MARKER/u);
  });
  await withFixture(async (dir) => {
    const [node] = pair();
    begin(openRecoveryFixture(dir), 'DIRECT_NODE', [node]);
    const file = join(dir, RECOVERY_NAME);
    const text = await readFile(file, 'utf8');
    await writeFile(file, text.replace('"status":"UNKNOWN"', '"status":"RECONCILED","status":"UNKNOWN"'));
    assert.throws(() => openRecoveryFixture(dir), /UNSAFE_MARKER/u);
  });
});

test('default driver is offline and the live switch is unconditionally blocked', () => {
  const denyNetwork = `import net from 'node:net'; import dgram from 'node:dgram'; import tls from 'node:tls';
    const deny = () => { throw new Error('UNEXPECTED_NETWORK'); }; net.Socket.prototype.connect = deny;
    net.Server.prototype.listen = deny; dgram.createSocket = deny; tls.connect = deny; globalThis.fetch = deny;`;
  const run = (args) => spawnSync(process.execPath, ['--permission', '--allow-fs-read=*',
    '--import=data:text/javascript,' + encodeURIComponent(denyNetwork), 'scripts/ops/verify-r08a-dual-instance.mjs', ...args], {
    cwd: REPO, windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  const offline = run([]);
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).liveRun, 'NOT_RUN');
  const live = run(['--run-r08-a2']);
  assert.equal(live.status, 1);
  assert.deepEqual(JSON.parse(live.stderr), { result: 'BLOCKED', code: 'R08A2_AUTHORIZATION_REQUIRED', liveRun: 'NOT_RUN' });
});

test('pinned portable Windows Nginx parses loopback-mapped copies of both modes without starting workers',
  { skip: !WINDOWS }, async (t) => {
    const binary = join(RUNTIME_ROOT, 'nginx-1.30.8', 'nginx.exe');
    const bytes = await readFile(binary).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (bytes === null) return t.skip('pinned portable Nginx unavailable');
    assert.equal(sha256(bytes), '4114597a00814c144de174f7d2a586a0233e9bda53c5d39cc7a19c26438b5fad');
    const root = await realpath(RUNTIME_ROOT);
    const dir = await mkdtemp(join(root, 'r08a-syntax-'));
    try {
      await issueCertificates(dir);
      await Promise.all(['logs', 'runtime', 'temp'].map((name) => mkdir(join(dir, name))));
      for (const mode of ['active-active', 'active-backup']) {
        const filename = `${mode}.conf`;
        const text = renderR08Config({ mode })
          .replace(UPSTREAMS[0], '127.0.0.1:18081').replace(UPSTREAMS[1], '127.0.0.1:18082')
          .replace('listen 0.0.0.0:8443', 'listen 127.0.0.1:8443')
          .replaceAll('/run/r08a/', '').replaceAll('/etc/r08a/tls/', 'certificate-work/');
        await writeFile(join(dir, filename), text, { flag: 'wx' });
        const result = await run(binary, ['-p', dir.replaceAll('\\', '/') + '/', '-e', 'logs/error.log', '-c', filename, '-t'], { cwd: dir });
        assert.equal(result.code, 0, `WINDOWS_NGINX_SYNTAX_${mode}`);
        assert.equal(result.overflow, false);
      }
    } finally { await recycleRunChild(root, basename(dir)); }
  });
