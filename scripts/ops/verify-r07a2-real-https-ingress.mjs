/** R07-A2: explicit, fixed-target Windows test. No browser, camera, or real sample. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  assertOwnedListener, bound, command, configDigest, dbPort, dbUuid, direct, fixedFreePorts,
  inferencePort, launch, listeners, need, ps, psQuote, readD2Secrets, startDatabase, versions, until, isFree,
} from './r07a/real-runtime.mjs';
import { initAzure } from './r07a/real-azure.mjs';
import { makeIngress, runIsolatedProxyFaults } from './r07a/real-ingress.mjs';
import { runRealJavaMatrix } from './r07a/real-java-matrix.mjs';
import { openRecovery, preflightRecovery } from './r07a/real-recovery.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const base = 'D:/tmp/yixun-r07-nginx';
const branch = 'personal/walker/face-auth/r07-a-https-ingress';
const baseline = '1b3c5e7dff549f7e7b1463f6e318a2f094d51e85';
const trackedPaths = new Set([
  '/api/auth/login', '/api/auth/logout', '/api/me/face/reauth', '/api/me/face/enroll',
  '/api/me/face/template/update', '/api/me/face/revoke', '/api/auth/face/challenge', '/api/auth/face/login',
]);
const records = [];
const httpRows = [];
const timingSnapshots = [];
const nginxRows = [];
const knownSecrets = new Set();
const cleanup = [];
const ports = new Set();
let directory;
let recovery;
let originalSystem;
let actualHead;
let failed = 0;
let stage = 'PRECHECK';
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { interrupted = true; });
const own = (fn) => cleanup.push(fn);
function record(label, data) {
  records.push({ label, ...data });
  console.log('[RECORDED] ' + label);
}
function markSecret(value) {
  if ((typeof value === 'string' || Buffer.isBuffer(value)) && value.length >= 12) knownSecrets.add(value);
}
function reportFailure(error, where) {
  failed++;
  const code = /^[A-Z0-9_-]{1,130}$/u.test(error?.code ?? '') ? error.code
    : /^[A-Z0-9_-]{1,130}$/u.test(error?.message ?? '') ? error.message : 'UNEXPECTED_ERROR';
  const site = /(?:real-[\w-]+|verify-r07a2-real-https-ingress)\.mjs:\d+:\d+/u.exec(error?.stack ?? '')?.[0];
  records.push({ label: where, status: 'FAIL', code, ...(site ? { site } : {}) });
  console.error('[FAIL] ' + where + ': ' + code + (site ? ' (' + site + ')' : ''));
}

function checkScan(bytes) {
  const pattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|Content-Disposition:\s*form-data|R07A2_GEOMETRY_[a-f0-9]{32}|X-Face-Internal-Token\s*:/iu;
  need(!pattern.test(bytes.toString('utf8')) && !knownSecrets.values().some((v) => bytes.includes(v)), 'SENSITIVE_EVIDENCE_HIT');
}
async function recycleFile(path) {
  if (!existsSync(path)) return;
  const result = await ps('Add-Type -AssemblyName Microsoft.VisualBasic; ' +
    '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(' + psQuote(path) +
    ",'OnlyErrorDialogs','SendToRecycleBin');");
  need(result.code === 0 && !existsSync(path), 'CLASSPATH_RECYCLE_FAILED');
}
function stats(values) {
  const a = values.toSorted((x, y) => x - y);
  return { n: a.length, p50Ms: a.length ? a[Math.ceil(a.length * 0.50) - 1] : null,
    p95Ms: a.length ? a[Math.ceil(a.length * 0.95) - 1] : null, maxMs: a.at(-1) ?? null };
}
function summarizeEdge() {
  const group = new Map();
  for (const row of httpRows) {
    const key = row.group + ' ' + row.route;
    if (!group.has(key)) group.set(key, []);
    group.get(key).push(row);
  }
  return [...group.values()].map((rows) => ({
    group: rows[0].group,
    route: rows[0].route,
    httpsClient: stats(rows.map((r) => r.elapsedMs)),
    nginxRequest: stats(rows.flatMap((r) => r.nginxRequestMs ?? [])),
    nginxUpstream: stats(rows.flatMap((r) => r.nginxUpstreamMs ?? [])),
    statuses: Object.fromEntries([...new Set(rows.map((r) => r.status))].map((status) =>
      [status, rows.filter((r) => r.status === status).length])),
  }));
}
async function gitCheck() {
  const common = { cwd: repo };
  const ref = await command('git.exe', ['branch', '--show-current'], common);
  const head = await command('git.exe', ['rev-parse', 'HEAD'], common);
  const a = await command('git.exe', ['merge-base', '--is-ancestor', baseline, 'HEAD'], common);
  const staged = await command('git.exe', ['diff', '--cached', '--quiet'], common);
  need(ref.code === 0 && ref.output.trim() === branch && head.code === 0
    && /^[a-f0-9]{40}$/u.test(head.output.trim()) && a.code === 0 && staged.code === 0, 'UNAPPROVED_GIT_BASELINE_OR_INDEX');
  return head.output.trim();
}
async function compileTests() {
  const path = join(directory, 'classpath.txt');
  own(async () => recycleFile(path));
  const args = ['-o', '-q', '-DskipTests', 'test-compile', 'dependency:build-classpath', '-DincludeScope=test',
    '-Dmdep.outputFile=' + path];
  const mvn = await ps('& mvn.cmd ' + args.map(psQuote).join(' ') + '; exit $LASTEXITCODE', repo, 180000);
  need(mvn.code === 0, 'OFFLINE_TEST_CLASSPATH');
  const dependencies = (await readFile(path, 'utf8')).trim();
  const pkg = 'com/wjx871/population/faceauth';
  for (const name of ['IsolatedMySqlBusinessHarnessMain', 'R07aBusinessHarnessControl']) {
    need(existsSync(join(repo, 'target/test-classes', pkg, name + '.class'))
      && !existsSync(join(repo, 'target/classes', pkg, name + '.class')), 'HARNESS_CLASSPATH_ISOLATION');
  }
  return [join(repo, 'target/test-classes'), join(repo, 'target/classes'), dependencies].join(delimiter);
}
async function startJava(classpath, datadir, secrets, inferenceToken) {
  const proofKey = randomBytes(32);
  markSecret(proofKey.toString('base64url'));
  const signin = {
    dbUrl: 'jdbc:mysql://127.0.0.1:13328/face_d2_app?createDatabaseIfNotExist=false&connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true',
    dbUsername: 'face_d2_app', dbPassword: secrets.appPassword, expectedSchema: 'face_d2_app',
    expectedServerUuid: dbUuid, expectedDatadir: datadir, inferenceBaseUrl: 'http://127.0.0.1:18870',
    inferenceToken, ...versions, hikariMaxPoolSize: 10, consentVersion: 'face-consent-v0.2',
    proofKey: proofKey.toString('base64url'),
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|SPRING_|SERVER_|LOGGING_|DB_|REPLICA_|REDIS_|FACE_|JWT_|R07A_)/iu.test(key)));
  env.R07A_HARNESS_RUN_DIR = directory;
  const exe = process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin/java.exe');
  const { child, done } = launch(exe && existsSync(exe) ? exe : 'java.exe',
    ['-Djdk.httpclient.disableRetryConnect=true', '-cp', classpath,
      'com.wjx871.population.faceauth.IsolatedMySqlBusinessHarnessMain'],
    { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let harnessPhase;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (part) => {
    stderr = (stderr + part).slice(-4096);
    harnessPhase ??= /P2_D2_HARNESS_([A-Z_]{1,30})_FAILED/u.exec(stderr)?.[1];
  });
  const lines = createInterface({ input: child.stdout });
  let readReady;
  let pending;
  const read = new Promise((ok) => { readReady = ok; });
  lines.on('line', (line) => {
    if (line.length > 8192 || !line.startsWith('{')) return;
    let parsed;
    try { parsed = JSON.parse(line); } catch { return; }
    if (parsed.status === 'READY') readReady(parsed);
    if (parsed.status === 'R07A_CONTROL') pending?.(parsed);
  });
  own(async () => {
    child.stdin.end();
    let exit;
    try { exit = await bound(done, 22500, 'JAVA_STOP_TIMEOUT'); }
    finally { lines.close(); proofKey.fill(0); }
    need(exit === 0, 'JAVA_STOP_NONZERO');
    record('Java graceful shutdown', { pid: child.pid, exit });
  });
  child.stdin.write(JSON.stringify(signin) + '\n');
  delete signin.dbPassword;
  delete signin.inferenceToken;
  delete signin.proofKey;
  const ready = await bound(Promise.race([read, done.then(() => need(false, 'JAVA_EARLY_EXIT_' + (harnessPhase ?? 'UNKNOWN')))]),
    65000, 'JAVA_BOOT_TIMEOUT');
  const { port, instanceId, pid, profile } = ready;
  need(ready.configDigest === configDigest && pid === child.pid && profile === 'ISOLATED_MYSQL'
    && ready.dbPort === dbPort && ready.inferencePort === inferencePort && ready.hikariMaxPoolSize === 10
    && ready.revocationMode === 'DURABLE_DB_REQUIRED' && Number.isInteger(port) && port > 1023 && !fixedFreePorts.includes(port)
    && Object.entries(versions).every(([field, value]) => ready[field] === value)
    && /^[a-f0-9-]{36}$/u.test(instanceId), 'JAVA_READY_IDENTITY');
  ports.add(port);
  const sign = (parts) => createHmac('sha256', proofKey).update(parts.join('\n'), 'utf8').digest('hex');
  function signed(actual, expected) {
    return typeof actual === 'string' && /^[a-f0-9]{64}$/u.test(actual)
      && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  }
  async function proof(operationId) {
    need(child.exitCode === null && child.signalCode === null, 'JAVA_EXITED_DURING_PROOF');
    await assertOwnedListener(port, [pid]);
    const nonce = randomBytes(32).toString('base64url');
    const headers = { 'X-D1-Nonce': nonce };
    if (operationId) headers['X-D1-Operation-Id'] = operationId;
    const r = await direct(port, '/_d1/instance', headers);
    const d = r.json;
    need(r.status === 200 && d?.instanceId === instanceId && d.pid === pid && d.address === '127.0.0.1'
      && d.port === port && d.profile === profile && d.configDigest === configDigest
      && (operationId ? ['UNKNOWN', 'IN_FLIGHT', 'FINISHED'].includes(d.operationState) : d.operationState === 'NONE')
      && signed(d.proof, sign(['D2-HARNESS-V1', nonce, instanceId, pid, d.address, port, profile,
        configDigest, operationId ?? '-', d.operationState])), 'JAVA_INSTANCE_PROOF');
    return { instanceId, pid, configDigest, operationId, operationState: d.operationState };
  }
  async function timing() {
    const nonce = randomBytes(32).toString('base64url');
    const r = await direct(port, '/_d2/timing-summary', { 'X-D2-Nonce': nonce,
      'X-D2-Authorization': sign(['D2-TIMING-REQUEST-V1', nonce, instanceId, configDigest]) });
    const d = r.json;
    const groups = ['ENROLL', 'UPDATE', 'LOGIN', 'OTHER'];
    const metrics = ['sampleCount', 'droppedCount', 'timeoutCount', 'p50Ms', 'p95Ms', 'maxMs'];
    const n = (v) => Number.isSafeInteger(v) && v >= 0;
    need(r.status === 200 && d?.instanceId === instanceId && d.configDigest === configDigest
      && metrics.every((key, i) => (i >= 3 && d.sampleCount === 0 ? d[key] === null || n(d[key]) : n(d[key])))
      && groups.every((name) => n(d.byPurpose?.[name]?.count) && n(d.byPurpose?.[name]?.timeoutCount)), 'JAVA_TIMING_SHAPE');
    const parts = groups.map((name) => name + '=' + d.byPurpose[name].count + ',' + d.byPurpose[name].timeoutCount);
    need(signed(d.proof, sign(['D2-TIMING-RESPONSE-V1', nonce, instanceId, configDigest,
      ...metrics.map((key) => d[key] ?? ''), ...parts])), 'JAVA_TIMING_PROOF');
    return { ...Object.fromEntries(metrics.map((key) => [key, d[key]])),
      byPurpose: Object.fromEntries(groups.map((name) => [name,
        { count: d.byPurpose[name].count, timeoutCount: d.byPurpose[name].timeoutCount }])) };
  }
  await proof();
  const health = await direct(port, '/api/health');
  need(health.status === 200 && health.json?.data?.database === 'UP'
    && health.json.data.revocationMode === 'DURABLE_DB_REQUIRED'
    && health.json.data.revocationStoreStatus === 'DB_PRIMARY_UP', 'JAVA_DURABLE_HEALTH');
  record('Java identity and durable health', { pid, port, profile, configDigest, revocationMode: ready.revocationMode,
    database: 'UP', revocationStoreStatus: 'DB_PRIMARY_UP', hikariMaxPoolSize: 10, proof: 'D2-HARNESS-V1',
    connectTimeoutMs: 1500, readTimeoutMs: 5000, ...versions });
  async function spills() {
    need(!pending, 'PARALLEL_JAVA_CONTROL_UNSUPPORTED');
    const value = new Promise((ok) => { pending = ok; });
    try {
      child.stdin.write('{"op":"spills"}\n');
      const result = await bound(value, 6000, 'JAVA_SPILLS_CONTROL_TIMEOUT');
      need(result.ok === true && Number.isInteger(result.creates), 'JAVA_SPILLS_REPLY');
      return result.creates;
    } finally { pending = undefined; }
  }
  return { port, pid, ready, proof, timing, spills };
}

async function verifyTls(ingressTools, front, upstreamPort) {
  const { request, certs } = ingressTools;
  for (const version of ['TLSv1.2', 'TLSv1.3']) {
    const r = await request(front, { path: '/api/health', tls: { minVersion: version, maxVersion: version } });
    need(r.status === 200 && r.tlsProtocol === version && r.json?.data?.database === 'UP', 'HTTPS_PROTOCOL_OR_HEALTH');
  }
  const rejected = async (target, tls, code) => {
    try { await request(target, { path: '/api/health', tls }); }
    catch (error) { need(error.code === code, 'HTTPS_WRONG_TLS_FAILURE'); return; }
    need(false, 'HTTPS_INVALID_CERT_ACCEPTED');
  };
  await rejected(front, { servername: 'wrong-san.invalid' }, 'ERR_TLS_CERT_ALTNAME_INVALID');
  await rejected(front, { ca: certs['other.crt'] }, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  const expired = await ingressTools.start(upstreamPort, 'expired-certificate', 'expired.crt');
  await rejected(expired, {}, 'CERT_HAS_EXPIRED');
  await expired.close();
  record('Strict HTTPS trust matrix', { accepted: ['TLSv1.2', 'TLSv1.3'],
    rejected: ['wrong SAN', 'unknown CA', 'expired leaf'], globalTrustChanged: false });
}

async function verifyBusiness(nginx, front, java, db, azure, secrets) {
  const initialSpills = await java.spills();
  need(initialSpills === 0, 'JAVA_TEMP_NOT_EMPTY_AT_START');
  let unresolved;
  let observedAtEnd = false;
  async function observeEnd() {
    if (observedAtEnd) return;
    timingSnapshots.push({ scope: 'full run including one tunnel failure', ...await java.timing() });
    const observations = { client: front.clientTemp.sample(), proxy: front.proxyTemp.sample(), servletCreates: await java.spills() };
    need(Object.values(observations).every((v) => v === 0), 'UNEXPECTED_TEMP_FILE');
    record('Face temporary file observations', { ...observations, servletThresholdBytes: 0 });
    observedAtEnd = true;
  }
  const matchingLog = async (traceId) => {
    let rows;
    await until(async () => {
      rows = (await front.readLogs()).filter((log) => log.traceId === traceId);
      return rows.length > 0;
    }, 3000, 'NGINX_TRACE_MISSING');
    need(rows.length === 1, 'NGINX_TRACE_DUPLICATE');
    return rows[0];
  };
  async function request({ label, group, step, path, method = 'GET', headers = {}, body,
    transport = 'length', allowUnknown = false }) {
    need(!interrupted, 'OPERATOR_INTERRUPTED');
    need(!Object.keys(headers).some((name) => /^(?:x-d1-operation-id|x-d1-nonce|x-face-internal-token|host|x-d2-authorization)$/iu.test(name)),
      'UNEXPECTED_REQUEST_HEADER');
    need(typeof path === 'string' && path.startsWith('/') && !path.startsWith('//'), 'UNEXPECTED_REQUEST_PATH');
    const tracked = method === 'POST' && trackedPaths.has(path);
    const mutating = method === 'POST' && !tracked;
    need(!mutating || !body && !headers.authorization, 'UNTRACKED_REQUEST_WITH_BUSINESS_DATA');
    if (recovery.status() !== 'RECONCILED') need(method === 'GET' && path === '/api/me/face/status', 'RECOVERY_WRITE_LOCKED');
    await front.ownership.verify();
    await java.proof();
    let operationId;
    if (tracked) operationId = recovery.begin({ identity: java.ready, step, path });
    const start = performance.now();
    const r = await nginx.request(front, { path, method, headers: { ...headers,
      ...(operationId ? { 'X-D1-Operation-Id': operationId } : {}) }, body, transport });
    const elapsedMs = Math.round(performance.now() - start);
    markSecret(r.json?.data?.token);
    markSecret(r.json?.data?.challengeId);
    const trace = r.headers['x-trace-id'];
    need(/^[a-f0-9]{32}$/u.test(trace ?? ''), 'NGINX_TRACE_HEADER');
    const log = await matchingLog(trace);
    const upstream = log.upstream !== '-';
    const edgeOnly = label === 'EDGE_BODY_413' || /^(?:ROUTE|PRIVATE|METHOD)_/u.test(label);
    need(upstream === !edgeOnly && log.status === r.status && log.method === method
      && (!upstream || log.upstream === '127.0.0.1:' + java.port && String(log.upstreamStatus) === String(r.status)),
    'NGINX_TRACE_OR_MULTIPLE_DISPATCH');
    const errorCode = r.json?.data?.errorCode;
    const row = { label, group, route: path.split('?')[0], method, transport, status: r.status,
      elapsedMs, upstreamDispatches: upstream ? 1 : 0,
      nginxRequestMs: Math.round(Number(log.requestTime) * 1000),
      nginxUpstreamMs: !upstream ? null : Math.round(Number(log.upstreamTime) * 1000),
      code: Number.isInteger(r.json?.code) ? r.json.code : null,
      errorCode: /^[A-Z][A-Z0-9_]{1,50}$/u.test(errorCode ?? '') ? errorCode : null };
    httpRows.push(row);
    nginxRows.push(log);
    if (operationId) {
      if (r.status === 413 && r.json == null) recovery.completeEdgeReject(operationId,
        { status: 413, contentType: r.headers['content-type'], requestBytes: body?.length, upstreamStatus: String(log.upstreamStatus) });
      else if ([200, 400, 401, 403, 409, 410, 413, 422, 429].includes(r.status)) {
        recovery.complete(operationId, { status: r.status, value: r.json });
      } else {
        need(allowUnknown && label === 'TUNNEL_OUTAGE_503' && r.status === 503 && errorCode === 'FACE_SERVICE_UNAVAILABLE'
          && row.upstreamDispatches === 1 && recovery.status() === 'UNKNOWN', 'UNEXPECTED_UNCERTAIN_WRITE');
        unresolved = { operationId, proof: null, readOnlyStateVerified: false, dbStateVerified: false };
      }
    } else if (unresolved?.proof && label === 'TUNNEL_RECONCILE_STATUS') {
      unresolved.readOnlyStateVerified = r.status === 200 && r.json?.data?.status === 'REVOKED'
        && r.json.data.templateVersion === null;
    }
    return { ...r, operationId, uncertain: Boolean(unresolved) };
  }
  await runRealJavaMatrix({
    request, record, markSecret, secrets,
    async observe(select) {
      const snapshot = await db.observe(select);
      if (unresolved?.proof && unresolved.readOnlyStateVerified && select?.challengeId
        && snapshot.challengeStatus === 'CONSUMED' && snapshot.template[0]?.payloadAllNull === true) {
        unresolved.dbStateVerified = true;
      }
      return snapshot;
    },
    timing: java.timing,
    tunnel: { async start() {
      // Preserve observations even if the separate read-only connectivity check fails.
      await observeEnd();
      await azure.tunnel.start();
    }, async stop() {
      timingSnapshots.push({ scope: 'six model no-face requests before outage', ...await java.timing() });
      await azure.tunnel.stop();
    } },
    async proveFinished(operationId) {
      need(unresolved?.operationId === operationId && recovery.status() === 'UNKNOWN', 'RECOVERY_PROOF_IDENTITY');
      let proof;
      // Poll only the signed read-only state. Never repeat the POST or reopen its challenge.
      await until(async () => {
        proof = await java.proof(operationId);
        return proof.operationState === 'FINISHED';
      }, 3000, 'RECOVERY_OPERATION_NOT_FINISHED');
      unresolved.proof = proof;
      return proof;
    },
    async reconcile(operationId) {
      need(unresolved?.operationId === operationId && unresolved.proof?.operationState === 'FINISHED', 'RECOVERY_PROOF_REQUIRED');
      recovery.reconcile(operationId, { ...unresolved.proof, dbStateVerified: unresolved.dbStateVerified,
        readOnlyStateVerified: unresolved.readOnlyStateVerified });
      unresolved = undefined;
      record('Persistent recovery after confirmed completion', { states: ['UNKNOWN', 'RECONCILED'],
        proof: 'FINISHED', observedFaceState: 'REVOKED', challenge: 'CONSUMED', retries: 0 });
    },
  });
  need(recovery.status() === 'RECONCILED' && !unresolved, 'UNRESOLVED_RECOVERY_AT_END');
  await observeEnd();
  await java.proof();
}

async function run() {
  need(process.platform === 'win32' && process.argv.slice(2).join(' ') === '--run-real', 'EXPLICIT_RUN_REAL_REQUIRED');
  actualHead = await gitCheck();
  const first = await listeners();
  need(!first.some((row) => fixedFreePorts.includes(row.port)), 'PROTECTED_PORT_IN_USE_BEFORE_RUN');
  originalSystem = first.filter((r) => [3306, 33060].includes(r.port));
  const marker = preflightRecovery();
  need(marker.status === 'RECONCILED' && marker.configDigest === configDigest, 'FROZEN_PRIOR_MARKER');
  recovery = openRecovery();
  directory = await mkdtemp(join(base, 'run-a2-' + new Date().toISOString().replace(/[:.]/gu, '-') + '-'));
  console.log('Evidence directory: ' + directory);
  record('Initial isolated baseline', { branch, head: actualHead, recovery: marker.status, portsFree: fixedFreePorts });
  stage = 'CERTIFICATES_AND_STUB_CONTROL';
  const nginx = await makeIngress({ repo, runDir: directory, own, record, ports });
  await runIsolatedProxyFaults({ ingress: nginx, own, ports, record });
  need(!interrupted, 'OPERATOR_INTERRUPTED');
  stage = 'OFFLINE_TEST_CLASSPATH';
  const cp = await compileTests();
  stage = 'D2_DATABASE';
  const local = await readD2Secrets();
  Object.values(local).forEach(markSecret);
  const db = await startDatabase(local, own, record);
  const materials = await db.materials();
  record('Existing materials upload prerequisite', { ...materials, edgeLimitBytes: 10 * 1024 * 1024 });
  const secrets = { viewerUsername: 'd2_viewer', adminUsername: 'd2_admin', viewerPassword: local.viewerPassword,
    adminPassword: local.adminPassword, wrongPassword: randomBytes(18).toString('base64url') };
  markSecret(secrets.wrongPassword);
  need(!interrupted, 'OPERATOR_INTERRUPTED');
  stage = 'AZURE_PRIVATE_INFERENCE';
  const azure = await initAzure(repo, own, record, markSecret);
  stage = 'JAVA_PROOF';
  const java = await startJava(cp, db.datadir, local, azure.inferenceToken);
  stage = 'HTTPS_TRUST';
  const front = await nginx.start(java.port, 'real-java');
  own(async () => {
    await front.close();
    for (const f of ['access.log', 'error.log']) {
      const data = await readFile(join(front.dir, 'logs', f)).catch((e) => { if (e.code !== 'ENOENT') throw e; return Buffer.alloc(0); });
      checkScan(data);
    }
    record('Real Nginx log scan', { files: 2, sensitiveHits: 0 });
  });
  await verifyTls(nginx, front, java.port);
  stage = 'REAL_HTTPS_BUSINESS_MATRIX';
  await verifyBusiness(nginx, front, java, db, azure, secrets);
}

try { await run(); }
catch (error) { reportFailure(error, stage); }
finally {
  for (const close of cleanup.reverse()) {
    try { await close(); } catch (error) { reportFailure(error, 'CLEANUP'); }
  }
  if (directory) {
    try {
      const after = await listeners();
      const residual = after.filter((v) => fixedFreePorts.includes(v.port) || ports.has(v.port));
      const sameSystem = JSON.stringify(after.filter((v) => [3306, 33060].includes(v.port))) === JSON.stringify(originalSystem);
      need(sameSystem && residual.length === 0, 'CLEANUP_PORT_OWNERSHIP_CHANGED');
      record('Final loopback listener audit', { ports: [...fixedFreePorts, ...ports], residual: 0, systemMysqlUnchanged: true });
    } catch (error) { reportFailure(error, 'FINAL_LOCAL_AUDIT'); }
    try {
      const result = { evidenceLevel: 'E2_ISOLATED_HTTPS_SYNTHETIC_REAL_SERVICES', branch, head: actualHead,
        started: true, finalStatus: failed ? 'FAIL' : 'PASS', failures: failed, liveSubjects: 0, formalCheckpointChanged: false,
        recovery: recovery?.status() ?? null, records, httpRequests: httpRows, threeLayers: {
          httpsAndNginx: summarizeEdge(), signedPrivateHttp: timingSnapshots,
        }, nginxCorrelations: nginxRows.length, syntheticOnly: true };
      const output = Buffer.from(JSON.stringify(result, null, 2) + '\n');
      checkScan(output);
      const name = join(directory, 'a2-summary.json');
      await writeFile(name, output, { flag: 'wx' });
      console.log('Receipt: ' + name + '; ' + output.length + ' bytes; SHA-256 ' + createHash('sha256').update(output).digest('hex'));
    } catch (error) { reportFailure(error, 'RECEIPT'); }
  }
  process.exitCode = failed ? 1 : 0;
}
