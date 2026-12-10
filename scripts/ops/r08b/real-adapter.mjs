import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { initAzure } from '../r07a/real-azure.mjs';
import { bound, direct, fixedFreePorts, inferencePort, isFree, ps, until } from '../r07a/real-runtime.mjs';
import { buildMultipart, issueCertificates, openHttps, recycleRunChild, sha256 } from '../r07a/linux-ssh-harness.mjs';
import { prepareDualRecovery, RECOVERY_SCHEMA } from '../r08a/dual-recovery.mjs';
import { assertResourceBudget, assertSharedInstanceConfig, INFERENCE_IMAGE_ID, renderR08Config,
  UPSTREAMS, validateAccessLog, VERSIONS } from '../r08a/r08-config.mjs';
import * as mysql from '../r08a/r08-mysql.mjs';
import { A_GROUPS, B_GROUPS, PHASES, runCampaign, verifyRateLimitedResponse } from './campaign.mjs';
import { findNewPost, verifyAcceptedAbort, verifyIncompleteUpload } from './cancel-boundary.mjs';
import { requireB2, verifyUserWindow } from './rate-windows.mjs';
import { createSyntheticInference, syntheticJpeg } from './synthetic-inference.mjs';
import { readWindowsDumpAudit } from './windows-dump-audit.mjs';

const ROOT = 'D:\\tmp\\yixun-r08-b2';
const PORTS = [...fixedFreePorts, 18443];
const AUTH = '/api/auth/';
const FACE = AUTH + 'face/';
const SELF = '/api/me/face/';
const PERSONS = '/api/persons?page=0&size=1';
const STEPS = Object.freeze({ [AUTH + 'login']: 'D-01', [AUTH + 'logout']: 'D-13', [FACE + 'challenge']: 'D-07',
  [FACE + 'login']: 'D-08', [SELF + 'reauth']: 'D-03', [SELF + 'enroll']: 'D-04', [SELF + 'template/update']: 'D-06', [SELF + 'revoke']: 'D-11' });
const TRACE = /^[a-f0-9]{32}$/u;
const HEX = /^[a-f0-9]{64}$/u;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u;
const FINAL = new Set([200, 400, 401, 403, 409, 410, 413, 422, 429]);
const NO_FACE = 'NO_FACE';
const UNAVAILABLE = 'FACE_SERVICE_UNAVAILABLE';
const NODES = ['A', 'B'];
const ENROLLED = ['ACTIVE_MATCH', 'ACTIVE_NONMATCH', 'REVOKED', 'DISABLED_USER', 'DISABLED_ROLE', 'SYSTEM_ADMIN_LEGACY_ACTIVE'];
const safeCode = (error) => /^R0[78][A-Z0-9_]{1,96}$/u.test(error?.code ?? '') ? error.code : 'R08B2_OPERATION_FAILED';
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const must = (ok, name) => requireB2(ok, `R08B2_${name}`);
const positive = (v) => Number.isSafeInteger(v) && v >= 0;
const topKeys = ['code', 'data', 'message', 'timestamp'];
const dataKeys = ['action', 'canEnroll', 'canRevoke', 'canUpdate', 'capturePolicy', 'challengeId', 'code', 'errorCode',
  'expiresAt', 'expiresIn', 'faceServiceAvailable', 'purpose', 'retryAfterSeconds', 'status', 'token', 'tokenType', 'user'];
const checkHttp = (r, status, code) => must(r?.status === status && r.value?.code === status
  && (!code || r.value?.data?.errorCode === code), 'UNEXPECTED_HTTP');

function scope() {
  const owned = [];
  let closed;
  return { own(fn) { must(!closed && typeof fn === 'function', 'RESOURCE_SCOPE_CLOSED'); owned.push(fn); },
    close() { return closed ??= (async () => {
      const errors = [];
      for (const remove of owned.reverse()) {
        try { await remove(); } catch (error) {
          if (error instanceof AggregateError) errors.push(...error.errors.map(safeCode));
          else errors.push(safeCode(error));
        }
      }
      return errors;
    })(); } };
}

async function acquireWorkspace(infra, runId) {
  await infra.physical(dirname(ROOT), 'dir');
  if (!await infra.physical(ROOT, 'dir', true)) await mkdir(ROOT, { mode: 0o700 });
  await infra.physical(ROOT, 'dir');
  const lockPath = join(ROOT, 'active-run.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    await lock.writeFile(JSON.stringify({ runId, pid: process.pid }));
    await lock.sync();
  } finally { await lock.close(); }
  const receiptPath = join(ROOT, `r08b2-${runId}.json`);
  return { async scratch() { return mkdtemp(join(ROOT, 'scratch-')); },
    recycleScratch(path) { return recycleRunChild(ROOT, basename(path)); },
    async write(bytes) {
      await writeFile(receiptPath, bytes, { flag: 'wx', mode: 0o600 });
      return receiptPath;
    },
    async revise(bytes, original) {
      await infra.physical(receiptPath, 'file');
      must((await readFile(receiptPath)).equals(original), 'RECEIPT_REPLACED');
      const pending = receiptPath + '.pending';
      const handle = await open(pending, 'wx', 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      await rename(pending, receiptPath);
    },
    async release() {
      await infra.physical(lockPath, 'file');
      const value = JSON.parse(await readFile(lockPath, 'utf8'));
      must(value.runId === runId && value.pid === process.pid, 'LOCK_REPLACED');
      const quoted = "'" + lockPath.replaceAll("'", "''") + "'";
      const result = await ps('Add-Type -AssemblyName Microsoft.VisualBasic; '
        + `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(${quoted},'OnlyErrorDialogs','SendToRecycleBin')`);
      must(result.code === 0 && !await infra.physical(lockPath, 'file', true), 'LOCK_RELEASE');
    } };
}

function frameForm(infra, challenge, username, identity) {
  if (!identity) return infra.faceForm(challenge, 3, { username });
  const parts = [{ name: 'challengeId', data: challenge }, ...Array.from({ length: 3 }, (_, index) => ({
    name: 'frames', filename: `geometry-${index}.jpg`, mime: 'image/jpeg', data: syntheticJpeg(identity, index),
  }))];
  if (username) parts.push({ name: 'username', data: username });
  return buildMultipart(parts);
}

const tlsBody = (form, more = {}) => ({ 'content-type': form.type, 'content-length': String(form.body.length), ...more });
const method = (form, json) => form || json !== undefined ? 'POST' : 'GET';
const rowTiming = (row) => ({ traceId: row.traceId, requestTimeMs: Math.round(1000 * row.requestTime),
  upstreamTimeMs: Math.round(1000 * Number(row.upstreamTime)), status: row.status });
const responseKeys = (value, allow) => Object.keys(value ?? {}).filter((key) => allow.includes(key)).sort();

function assertStorage(receipt) {
  const s = receipt?.storage;
  must(s?.runtimeWritableLayerDelta === 0 && s.watcherNoTempWrites === true && s.swapZero === true
    && s.finalFiles === 0 && s.errorLogSanitized === true && receipt.sampler?.fileEvents === 0, 'EDGE_STORAGE');
  return { runtimeWritableLayerDelta: 0, swapZero: s.swapZero, errorLogSanitized: s.errorLogSanitized,
    fileEvents: receipt.sampler.fileEvents, finalFiles: s.finalFiles };
}

export async function runRealB2Closure({ authorized, repo, deps = {} }) {
  must(/^[a-f0-9]{40}$/u.test(authorized?.head ?? '')
    && authorized.target?.host === '127.0.0.1' && authorized.target.port === '13328'
    && authorized.target.schema === RECOVERY_SCHEMA, 'AUTHORIZED_CHECKOUT_REQUIRED');
  const infra = await import('../r08a/r08-stage-b.mjs');
  const ops = { ...infra, ...mysql, prepareDualRecovery, initAzure, issueCertificates, openHttps, isFree, direct,
    until, createSyntheticInference, readWindows: () => readWindowsDumpAudit(ps), mkdir, ...deps };
  const id = randomBytes(8).toString('hex');
  const beforeRun = async () => {
    const base = await ops.knownYixun();
    const stage = await ops.readStageA(base);
    must(['COMPLETED', 'RECONCILED'].includes(stage?.status), 'STAGE_A_RECOVERY_REQUIRED');
    await ops.assertPriorProxyReconciled(base);
    return stage.runId;
  };
  const stageA = await beforeRun();
  const space = await (ops.acquireWorkspace ?? acquireWorkspace)(ops, id);
  const scopeAll = scope();
  const ports = new Set(PORTS);
  const sentinels = new Set();
  const records = [];
  const startedAtUtc = new Date().toISOString();
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, interrupt);
  const record = (name, data) => records.push({ name, data });
  const runtime = { ports, get sentinels() { return [...sentinels]; }, record, own: scopeAll.own,
    interrupted: () => interrupted, secret(value) { if (typeof value === 'string' && value.length > 7) sentinels.add(value); } };
  const cleanupErrors = [];
  const ran = { completed: [], statistics: null };
  let recovery;
  let failureCode;
  try {
    must(await beforeRun() === stageA, 'STAGE_A_RECOVERY_CHANGED');
    for (const port of ports) must(await ops.isFree(port), 'PORT_IN_USE');
    recovery = ops.prepareDualRecovery();
    must(['EMPTY', 'RECONCILED'].includes(recovery.status()), 'PROXY_RECOVERY_REQUIRED');
    const scratch = await space.scratch();
    scopeAll.own(() => space.recycleScratch(scratch));
    const cp = await ops.classpath(scratch);
    const db = await ops.openR08Database(runtime);
    const dbConfig = db.javaDbConfig();
    must(dbConfig.expectedSchema === RECOVERY_SCHEMA && typeof dbConfig.dbUrl === 'string'
      && dbConfig.dbUrl.startsWith('jdbc:mysql://127.0.0.1:13328/face_d2_app_r08?'), 'DATABASE_IDENTITY');
    const initialDb = await ops.observeR08(db);
    must(initialDb.d2?.unchanged === true && initialDb.transactions === 0 && initialDb.appSessions === 0
      && initialDb.activeTemplateCount === 0, 'DATABASE_INITIAL_STATE');
    const adapter = await buildAdapter({ ops, runtime, scopeAll, db, dbConfig, recovery, repo, cp, scratch, id });
    const result = await runCampaign(adapter, { windows: deps.windows, record: (row) => record('CAMPAIGN', row) });
    Object.assign(ran, result);
    must(eq(result.completed, PHASES) && !interrupted, 'CAMPAIGN_UNFINISHED');
    await adapter.finish();
  } catch (error) { failureCode = safeCode(error); }
  finally {
    cleanupErrors.push(...await scopeAll.close());
    if (recovery && !['EMPTY', 'RECONCILED'].includes(recovery.status())) cleanupErrors.push('R08B2_PROXY_RECOVERY_REQUIRED');
    for (const port of ports) {
      try { if (!await ops.isFree(port)) cleanupErrors.push('R08B2_PORT_NOT_RELEASED'); }
      catch (error) { cleanupErrors.push(safeCode(error)); }
    }
    for (const name of ['SIGINT', 'SIGTERM']) process.removeListener(name, interrupt);
  }
  const injected = Object.keys(deps).length !== 0;
  const report = { result: failureCode || interrupted || cleanupErrors.length ? 'FAIL' : 'PASS',
    liveRun: injected ? 'NOT_RUN' : 'EXECUTED', executionMode: injected ? 'OFFLINE_INJECTION' : 'AUTHORIZED_LIVE',
    evidenceLevel: injected ? 'E1' : failureCode || interrupted || cleanupErrors.length ? 'LIVE_NOT_PASSED' : 'E2',
    runId: id, head: authorized.head, startedAtUtc, finishedAtUtc: new Date().toISOString(),
    failureCode, cleanupErrors, recoveryStatus: recovery?.status() ?? null, ...ran, records };
  const safe = (bytes) => ![...sentinels].some((v) => bytes.includes(v) || bytes.includes(JSON.stringify(v).slice(1, -1)))
    && !/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/u.test(bytes.toString('utf8'));
  let bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  if (!safe(bytes)) {
    cleanupErrors.push('R08B2_SENSITIVE_RECEIPT');
    Object.assign(report, { result: 'FAIL', evidenceLevel: injected ? 'E1' : 'LIVE_NOT_PASSED', records: [], statistics: null });
    bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  }
  const receipt = await space.write(bytes);
  if (cleanupErrors.length === 0) {
    try { await space.release(); }
    catch (error) {
      cleanupErrors.push(safeCode(error));
      Object.assign(report, { result: 'FAIL', evidenceLevel: injected ? 'E1' : 'LIVE_NOT_PASSED' });
      const amended = Buffer.from(JSON.stringify(report, null, 2) + '\n');
      must(safe(amended), 'SENSITIVE_RECEIPT');
      await space.revise(amended, bytes);
      bytes = amended;
    }
  }
  return { result: report.result, liveRun: report.liveRun, evidenceLevel: report.evidenceLevel,
    head: report.head, receipt, sha256: sha256(bytes), cleanupErrors, failureCode };
}

async function buildAdapter({ ops, runtime, scopeAll, db, dbConfig, recovery, repo, cp, scratch, id }) {
  const fixtures = new Map();
  const auditStarts = new Map();
  const auditResults = new Map();
  const owner = new Map();
  const observations = new Map();
  const phaseScopes = [];
  let phase;
  let phaseId = 0;
  let current;
  let azure;
  let formal;
  let slow = false;
  let acceptance;
  const sharedSecrets = ops.secretValues();
  const fingerprint = sha256(sharedSecrets.rateLimitKey);
  for (const secret of [...Object.values(sharedSecrets), dbConfig.dbPassword]) if (typeof secret === 'string'
    && ![sharedSecrets.consentVersion, sharedSecrets.templateKeyVersion].includes(secret)) runtime.secret(secret);
  const ready = await ops.edgeControl(runtime, id);
  const preflight = await ready.call('preflight');
  const budget = assertResourceBudget(preflight);
  must(preflight.host === 'yixun-face-auth' && preflight.portFree === true && preflight.uid === 1000 && preflight.gid === 1000
    && preflight.formal?.status === 'exited' && preflight.formal.image === INFERENCE_IMAGE_ID
    && HEX.test(preflight.formal.id), 'EDGE_PREFLIGHT');
  formal = preflight.formal;
  runtime.record('PREFLIGHT', { budget, dump: await ready.call('dump_audit', { hostOnly: true }), windows: await ops.readWindows() });
  const certs = await ops.issueCertificates(scratch);
  runtime.secret(certs['server.key']);
  const ownSafe = async (resources) => {
    const errors = await resources.close();
    if (errors.length) throw new AggregateError(errors.map((code) => Object.assign(new Error(code), { code })));
  };
  const jvmsStopped = async () => {
    if ((await Promise.all(phaseScopes.map((owned) => owned.close()))).some((errors) => errors.length)) return false;
    for (const port of runtime.ports) if (!PORTS.includes(port) && !await ops.isFree(port)) return false;
    return true;
  };
  scopeAll.own(async () => {
    if (!fixtures.size) return;
    must(['EMPTY', 'RECONCILED'].includes(recovery.status()) && await jvmsStopped(), 'FIXTURE_RECOVERY_REQUIRED');
    for (const fixture of [...fixtures.values()].reverse()) await ops.cleanupR08B2Fixtures(db, fixture, { assertJvmsStopped: jvmsStopped });
    const end = await ops.observeR08(db);
    must(end.activeTemplateCount === 0 && end.appSessions === 0 && end.transactions === 0 && end.d2?.unchanged === true, 'FIXTURE_CLEANUP_UNVERIFIED');
    runtime.record('FIXTURES_CLEANUP', { activeTemplateCount: end.activeTemplateCount, d2Unchanged: end.d2.unchanged });
  });
  const ensureOwners = async () => {
    must(!runtime.interrupted() && current, 'INTERRUPTED');
    await current.front.verify();
    await Promise.all(current.nodes.map((node) => node.assertOwner()));
  };
  const rawAccess = async () => (await current.edge.call('access-log')).accessLog;
  const rows = (raw) => validateAccessLog(raw, runtime.sentinels);
  async function lookup(trace) {
    must(TRACE.test(trace ?? ''), 'MISSING_TRACE');
    let result;
    await ops.until(async () => {
      const accessLog = await rawAccess();
      const found = rows(accessLog).filter((row) => row.traceId === trace);
      must(found.length <= 1, 'DUPLICATE_TRACE');
      if (found.length) result = { accessLog, row: found[0] };
      return Boolean(result);
    }, 10_000, 'R08B2_TRACE_NOT_FOUND');
    return result;
  }
  const timing = async () => Promise.all(current.nodes.map(async (node, i) => ({ nodeId: NODES[i], ...await node.timing() })));
  const sampleCount = async () => (await timing()).reduce((sum, value) => sum + value.sampleCount, 0);
  async function storage() {
    const snapshot = await current.edge.call('snapshot');
    rows(snapshot.accessLog);
    const values = await Promise.all(current.nodes.map((node) => node.metric('spills')));
    must(values.every((v) => v === 0), 'SERVLET_SPILLS');
    return { ...assertStorage(snapshot), spills: 0 };
  }
  async function closeStage() {
    if (!current) return;
    const stage = current;
    let primary;
    try {
      const evidence = await storage();
      runtime.record('STAGE_STORAGE', { stage: stage.kind, ...evidence, java: await timing() });
      const stopped = await stage.edge.call('stop');
      rows(stopped.accessLog);
      must(stopped.stopped === true && stopped.portReleased === true && stopped.stopReceipt?.status === 'exited'
        && stopped.stopReceipt.pid === 0 && stopped.stopReceipt.timeoutSeconds === 4, 'NGINX_STOP_UNVERIFIED');
      assertStorage(stopped);
    } catch (error) { primary = error; }
    finally {
      current = null;
      try { await ownSafe(stage.resources); } catch (cleanup) { primary ??= cleanup; }
    }
    if (primary) throw primary;
  }
  async function openStage(kind, origin, token, faceAuthEnabled) {
    const phaseName = `${++phaseId}-${kind}`;
    const edgeId = phaseId === 1 ? id : randomBytes(8).toString('hex');
    const resources = scope();
    phaseScopes.push(resources);
    scopeAll.own(() => ownSafe(resources));
    const phaseRuntime = { ...runtime, own: resources.own };
    const folder = join(scratch, phaseName);
    await ops.mkdir(folder);
    const shared = { ...dbConfig, ...sharedSecrets, ...VERSIONS, inferenceBaseUrl: origin, inferenceToken: token, faceAuthEnabled };
    runtime.secret(token);
    const port = Number(new URL(origin).port);
    const nodes = [];
    for (const name of NODES) nodes.push(await ops.startNode({ dir: join(folder, name), cp, nodeId: `r08b-${id}-${phaseId}-${name}`,
      shared, runtime: phaseRuntime, extraJvmFlags: ['-XX:-HeapDumpOnOutOfMemoryError'], expectedInferencePort: port,
      expectedFaceAuthEnabled: faceAuthEnabled, requireHeapDumpDisabled: true }));
    const configs = nodes.map((node) => ({ ...shared, ...node.identity, faceAuthEnabled: node.ready.faceAuthEnabled,
      redisEnabled: false, revocationMode: 'DURABLE_DB_REQUIRED' }));
    const proved = assertSharedInstanceConfig(...configs);
    must(proved.faceAuthEnabled === faceAuthEnabled && nodes.every((node) => node.ready.jvmHeapDumpDisabled === true)
      && ['configDigest', 'sharedConfigDigest'].every((field) => HEX.test(configs[0][field])
      && configs[0][field] === configs[1][field]), 'JVM_CONFIG_MISMATCH');
    runtime.record('DUAL_INSTANCE', { stage: kind, ...proved, configDigest: configs[0].configDigest,
      sharedConfigDigest: configs[0].sharedConfigDigest, rateLimitKeyFingerprint: fingerprint,
      jvmHeapDumpDisabled: true, proof: 'D2-HARNESS-V1' });
    const edge = await ops.edgeControl(phaseRuntime, edgeId);
    const front = await edge.connect(nodes, formal.id, { formalState: kind === 'A' ? 'running' : 'exited' });
    formal = front.formal;
    must(formal.id === preflight.formal.id && STAMP.test(formal.started) && formal.restarts === 0
      && formal.status === (kind === 'A' ? 'running' : 'exited'), 'FORMAL_PREPARE_IDENTITY');
    front.ca = certs['ca.crt'];
    await front.verify();
    const mode = 'active-active';
    const started = await edge.call('start', { mode, workerProcesses: 2, config: renderR08Config({ mode, workerProcesses: 2 }),
      cert: certs['server.crt'], key: certs['server.key'] });
    must(started.started === true && started.nativeConfigTest === true && started.mode === mode
      && started.workers === 2 && started.hostPort === 18443, 'NGINX_START_UNVERIFIED');
    current = { resources, kind, nodes, edge, front };
    const health = await ops.probeHttps(front, { path: '/api/health', method: 'GET' });
    checkHttp(health, 200);
    must(health.value.data?.database === 'UP' && health.value.data.revocationMode === 'DURABLE_DB_REQUIRED'
      && health.value.data.revocationStoreStatus === 'DB_PRIMARY_UP' && health.value.data.redisStatus === 'DISABLED', 'EDGE_DURABLE_HEALTH');
  }
  async function syncFormal(receipt) {
    must(current?.kind === 'A' && STAMP.test(receipt.started) && ['running', 'exited'].includes(receipt.state), 'FORMAL_TRANSITION_RECEIPT');
    const result = await current.edge.call('sync-formal', { expectedId: formal.id, expectedPreviousStarted: formal.started,
      expectedStarted: receipt.started, expectedStatus: receipt.state });
    must(result.formal?.id === formal.id && result.formal.status === receipt.state && result.formal.started === receipt.started
      && result.formal.restarts === 0 && result.formal.image === INFERENCE_IMAGE_ID, 'FORMAL_SYNC_FAILED');
    formal = result.formal;
    runtime.record('FORMAL_SYNC', { state: formal.status, tunnelPid: receipt.tunnelPid });
    return receipt;
  }
  const transport = () => current?.nodes.map((node) => node.identity);
  function operation(path) { return recovery.begin({ route: 'PROXIED_DUAL', path, step: STEPS[path], nodes: transport() }); }
  async function signed(check, requireFinished) {
    const node = current.nodes.find((item) => item.identity.nodeId === check.target.nodeId);
    must(node, 'INVALID_PROOF_TARGET');
    let result;
    if (requireFinished) await ops.until(async () => {
      result = await node.proof(check.headers);
      return result.operationState === 'FINISHED';
    }, 12_000, 'R08B2_FINISHED_PROOF_MISSING');
    else result = await node.proof(check.headers);
    return result;
  }
  async function ownerRead() {
    const token = owner.get(current.kind);
    must(token, 'OWNER_RECEIPT_MISSING');
    for (const n of current.nodes) {
      const status = await ops.direct(n.identity.businessPort, SELF + 'status', { authorization: 'Bearer ' + token });
      must(status.status === 200 && status.json?.data?.status === 'NOT_ENROLLED', 'OWNER_STATE_UNVERIFIED');
    }
  }
  async function reconcile(op, trace, opts) {
    const { accessLog, row } = trace;
    const node = current.nodes[UPSTREAMS.indexOf(row.upstream)];
    must(node && row.method === 'POST', 'RECOVERY_UPSTREAM');
    const proof = await signed(recovery.proofChallenge(op, node.identity.nodeId), true);
    recovery.acceptFinishedProof(op, node.identity.nodeId, proof, node.identity.proofKey);
    await ownerRead();
    const dbAfter = await ops.observeR08(db, { username: opts.username });
    must(dbAfter.d2?.unchanged === true && eq(dbAfter.template, opts.templateBefore), 'RECOVERY_DB_UNVERIFIED');
    if (opts.challengeId) must((await ops.observeR08B2Challenge(db, opts.challengeId)).status === 'CONSUMED', 'RECOVERY_CHALLENGE_UNVERIFIED');
    recovery.reconcile(op, { targetSchema: RECOVERY_SCHEMA, accessLog, readOnlyStateVerified: true, dbStateVerified: true });
    must(recovery.status() === 'RECONCILED', 'RECOVERY_MISSING');
  }
  function validateHttpOrigin(path, reply) {
    const data = reply.value?.data;
    must(!path.startsWith(FACE) && !path.startsWith(SELF) || reply.headers['cache-control'] === 'no-store', 'CACHE_POLICY');
    must(reply.status < 400 || (!Object.hasOwn(data ?? {}, 'token') && !Object.hasOwn(reply.value ?? {}, 'token')), 'JWT_ON_FAILURE');
  }
  function logReceipt(path, writeMethod, summary, row) {
    must(row.method === writeMethod && row.status === summary.status && UPSTREAMS.includes(row.upstream)
      && /^\d+(?:\.\d+)?$/u.test(row.upstreamTime) && Number(row.upstreamStatus) === summary.status, 'HTTP_LOG_MISMATCH');
    const measured = { ...rowTiming(row), endpoint: path === FACE + 'challenge' ? 'FAPI-06' : 'FAPI-07' };
    observations.set(summary.traceId, measured);
    runtime.record('HTTPS', { phase, status: summary.status, endpoint: Object.hasOwn(STEPS, path) ? STEPS[path] : 'READ',
      durationMs: summary.durationMs, ...rowTiming(row), topKeys: summary.topKeys, dataKeys: summary.dataKeys });
  }
  async function send(path, { jwt, json, form, write = false, status, code, fault, classify, deferred } = {}) {
    must(deferred === undefined || (phase === 'A-W3' && current.kind === 'A' && path === FACE + 'login'
      && write === true && form && !jwt && Array.isArray(deferred)), 'DEFERRED_LOG_SCOPE');
    await ensureOwners();
    const body = form?.body ?? (json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
    const headers = jwt ? { authorization: 'Bearer ' + jwt } : {};
    if (body) Object.assign(headers, { 'content-type': form?.type ?? 'application/json', 'content-length': String(body.length) });
    if (write && !body) headers['content-length'] = '0';
    const writeMethod = write ? 'POST' : method(form, json);
    const op = write ? operation(path) : null;
    if (op) headers['X-D1-Operation-Id'] = op;
    const dispatchedAtUtc = deferred ? new Date().toISOString() : null;
    let reply;
    try { reply = await ops.probeHttps(current.front, { path, method: writeMethod, headers, body }); }
    catch (error) {
      if (!classify) throw error;
      return { transportError: /TIMEOUT/u.test(error?.code ?? error?.message ?? '') ? 'TIMEOUT' : 'DISCONNECT' };
    } finally { body?.fill(0); }
    const data = reply.value?.data;
    runtime.secret(data?.token);
    runtime.secret(data?.challengeId);
    const traceId = reply.headers['x-trace-id'];
    const summary = { status: reply.status, errorCode: data?.errorCode ?? null, durationMs: reply.durationMs, traceId,
      body: reply.value, data, retryAfter: reply.headers['retry-after'],
      topKeys: responseKeys(reply.value, topKeys), dataKeys: responseKeys(data, dataKeys) };
    if (deferred) {
      // A definitive, scoped Java response over the already verified TLS listener
      // can settle this single operation. Uncertain or malformed replies keep UNKNOWN.
      deferred.push({ status: summary.status, dispatchedAtUtc, respondedAtUtc: new Date().toISOString(),
        errorCode: summary.errorCode === NO_FACE || summary.errorCode === 'RATE_LIMITED'
        ? summary.errorCode : null, durationMs: summary.durationMs, traceId,
      topKeys: summary.topKeys, dataKeys: summary.dataKeys, settled: false });
      must(TRACE.test(traceId ?? '') && !observations.has(traceId)
        && deferred.filter((row) => row.traceId === traceId).length === 1, 'DEFERRED_TRACE');
      validateHttpOrigin(path, reply);
      must(!Object.hasOwn(data ?? {}, 'token') && !Object.hasOwn(reply.value ?? {}, 'token')
        && reply.status !== 200, 'PRODUCTION_UNEXPECTED_JWT');
      must((reply.status === 422 && summary.errorCode === NO_FACE) || (reply.status === 429 && summary.errorCode === 'RATE_LIMITED'),
        'DEFERRED_UPSTREAM_RESPONSE');
      must(eq(summary.topKeys, ['code', 'data', 'message', 'timestamp'])
        && Object.keys(reply.value).length === 4, 'DEFERRED_RESPONSE_SHAPE');
      if (reply.status === 429) deferred.at(-1).retryAfterSeconds = verifyRateLimitedResponse(summary) / 1000;
      else must(eq(Object.keys(data), ['errorCode']), 'DEFERRED_RESPONSE_SHAPE');
      recovery.bindTrace(op, traceId);
      recovery.complete(op, { status: reply.status, value: reply.value });
      deferred.at(-1).settled = true;
      return summary;
    }
    let obs;
    try {
      obs = await lookup(traceId);
      must(obs.row.method === writeMethod && obs.row.status === reply.status && UPSTREAMS.includes(obs.row.upstream)
        && /^\d+(?:\.\d+)?$/u.test(obs.row.upstreamTime) && Number(obs.row.upstreamStatus) === reply.status, 'HTTP_LOG_MISMATCH');
    } catch (error) {
      if (!classify) throw error;
      return { ...summary, transportError: 'UNKNOWN' };
    }
    if (op) recovery.bindTrace(op, traceId);
    if (status !== undefined) checkHttp(reply, status, code);
    validateHttpOrigin(path, reply);
    if (reply.status === 429 && (path.startsWith(FACE) || path.startsWith(SELF))) verifyRateLimitedResponse(summary);
    if (op) {
      if (FINAL.has(reply.status)) recovery.complete(op, { status: reply.status, value: reply.value });
      else if (reply.status === 503 && fault && data?.errorCode === UNAVAILABLE) await reconcile(op, obs, fault);
      // For unexpected upstream/transport outcomes, preserve UNKNOWN for operator investigation.
    }
    logReceipt(path, writeMethod, summary, obs.row);
    return summary;
  }
  const acct = (track, group) => fixtures.get(track).credentials(group);
  const username = (track, group) => fixtures.get(track).username(group);
  async function password(account) {
    const r = await send(AUTH + 'login', { json: account, status: 200, write: true });
    must(r.data?.user?.username === account.username && r.data.tokenType === 'Bearer' && typeof r.data.token === 'string'
      && r.data.token.length > 40, 'PASSWORD_LOGIN_CONTRACT');
    return r;
  }
  async function signout(token) {
    const before = await ops.observeR08(db);
    const result = await send(AUTH + 'logout', { jwt: token, status: 200, write: true });
    const after = await ops.observeR08(db);
    const node = current.nodes[UPSTREAMS.indexOf((await lookup(result.traceId)).row.upstream)];
    must(after.revocations === before.revocations + 1 && after.latestLogoutInstanceId === node.identity.nodeId, 'LOGOUT_DURABLE');
    return result;
  }
  async function stale(token) {
    for (const node of current.nodes) for (const path of [AUTH + 'me', SELF + 'status', PERSONS]) {
      await node.assertOwner();
      must((await ops.direct(node.identity.businessPort, path, { authorization: 'Bearer ' + token })).status === 401, 'STALE_JWT_ACCEPTED');
    }
    return { status: 401 };
  }
  function checkedChallenge(r, purpose, group) {
    const data = r.data;
    must(data?.purpose === purpose && /^[A-Za-z0-9_-]{43}$/u.test(data.challengeId) && ['TURN_LEFT', 'TURN_RIGHT'].includes(data.action)
      && data.expiresAt > Date.now() && data.capturePolicy?.maxRequestBytes === 3_145_728
      && data.capturePolicy.maxFrameBytes === 204_800 && data.capturePolicy.maxFrames === 8, 'CHALLENGE_CONTRACT');
    return { ...r, challenge: Object.freeze({ id: data.challengeId, group, expiresAt: data.expiresAt }), captureAction: data.action };
  }
  const state = (user) => ops.observeR08(db, { username: user });
  async function knownFault(user, idOfChallenge) {
    return { username: user, templateBefore: (await state(user)).template, challengeId: idOfChallenge };
  }
  const enroll = async (group) => {
    const account = acct('B', group);
    const jwt = (await password(account)).data.token;
    const r = await send(SELF + 'reauth', { jwt, write: true, status: 200, json: { currentPassword: account.password,
      purpose: 'ENROLL', consentAccepted: true, consentVersion: sharedSecrets.consentVersion } });
    const challenge = checkedChallenge(r, 'ENROLL', group).challenge;
    await send(SELF + 'enroll', { jwt, write: true, status: 200, form: frameForm(ops, challenge.id, undefined, 'A') });
    const read = await send(SELF + 'status', { jwt, status: 200 });
    must(read.data?.status === 'ACTIVE' && (await ops.observeR08B2Challenge(db, challenge.id)).status === 'CONSUMED', 'ENROLL_STATE');
    if (group === 'REVOKED') {
      const revoke = await send(SELF + 'revoke', { jwt, status: 200, write: true, json: { currentPassword: account.password } });
      must(revoke.data?.status === 'REVOKED', 'REVOKE_FIXTURE');
      const persisted = await state(account.username);
      must(persisted.template?.length === 1 && persisted.template[0].status === 'REVOKED'
        && persisted.template[0].payloadAllNull === true, 'REVOKE_FIXTURE_PAYLOAD');
    }
    await signout(jwt);
    await stale(jwt);
  };
  async function prepareTrack(track, groups) {
    must(eq(groups, track === 'A' ? A_GROUPS : B_GROUPS), 'FIXTURE_GROUPS');
    const handle = await ops.createR08B2Fixtures(db, { runId: id, track, javaClasspath: cp });
    fixtures.set(track, handle);
    for (const group of groups.filter((item) => item !== 'UNKNOWN')) runtime.secret(handle.credentials(group).password);
    owner.set(track, (await password(acct(track, 'NOT_ENROLLED'))).data.token);
    if (track === 'B') for (const g of ENROLLED) await enroll(g);
    if (track === 'B') {
      const receipt = await ops.finalizeR08B2Fixtures(db, handle);
      must(receipt.transitionsVerified === true && receipt.enrolledGroups.length === ENROLLED.length
        && ENROLLED.every((g) => receipt.enrolledGroups.includes(g)), 'FIXTURE_TRANSITIONS');
    }
    auditStarts.set(track, await ops.beginR08B2Audit(db));
    return track === 'A' ? true : { verified: true, reauthGroups: [...ENROLLED] };
  }
  async function audit(track) {
    if (auditResults.has(track)) return auditResults.get(track);
    const a = await ops.observeR08B2Audit(db, auditStarts.get(track));
    must(a.publicPath === a.count && a.nullUser === a.count && a.sensitiveFields === 0
      && a.unexpectedEvents === 0 && positive(a.byEvent?.FACE_LOGIN_FAILED), 'PUBLIC_FAILURE_AUDIT');
    const out = { rows: a.byEvent.FACE_LOGIN_FAILED, nullUserRows: a.byEvent.FACE_LOGIN_FAILED,
      sensitiveFields: a.sensitiveFields, byEvent: a.byEvent };
    auditResults.set(track, out);
    runtime.record('PUBLIC_FAILURE_AUDIT', { track, ...out, allFailedPublicRows: a.count });
    return out;
  }
  const rate = (usernames, includeTableTotal = false) => ops.observeR08B2Rate(db,
    { keyMaterial: sharedSecrets.rateLimitKey, usernames, includeTableTotal });
  const allNames = () => A_GROUPS.map((g) => username('A', g));
  async function onEnter(next) {
    phase = next;
    if (next === 'A-Pre') {
      azure = await ops.initAzure(repo, scopeAll.own, runtime.record, runtime.secret);
      await openStage('A', `http://127.0.0.1:${inferencePort}`, azure.inferenceToken, true);
      runtime.record('RUNNING_DUMP', { nginx: await current.edge.call('dump_audit'), python: await azure.readDumpLimits() });
    } else if (next === 'S2') {
      await audit('A');
      await signout(owner.get('A'));
      await stale(owner.get('A'));
      await closeStage();
      const stopped = await azure.stopContainer();
      must(stopped.state === 'exited' && stopped.started === formal.started && stopped.port8870Free === true, 'FORMAL_FINAL_STOP');
      formal = { ...formal, status: 'exited', pid: 0 };
      await openStage('S2', `http://127.0.0.1:${inferencePort}`, azure.inferenceToken, false);
      owner.set('S2', (await password(acct('A', 'NOT_ENROLLED'))).data.token);
    } else if (next === 'B-Pre') {
      await signout(owner.get('S2'));
      await stale(owner.get('S2'));
      await closeStage();
      const token = randomBytes(32).toString('base64url');
      const synthetic = await ops.createSyntheticInference({ token, delayMs: () => slow ? 5600 : 0,
        onAnalyzeAccepted: (event) => acceptance?.(event) });
      scopeAll.own(synthetic.close);
      must(synthetic.port !== inferencePort && synthetic.port > 1023, 'SYNTHETIC_PORT');
      runtime.ports.add(synthetic.port);
      await openStage('B', `http://127.0.0.1:${synthetic.port}`, token, true);
    } else if (next === 'B-W6') await audit('B');
    return { rateLimitKeyFingerprint: fingerprint };
  }
  async function checks(name) {
    const account = acct('A', 'NOT_ENROLLED');
    const basic = await password(account);
    const jwt = basic.data.token;
    const result = { password: basic,
      me: await send(AUTH + 'me', { jwt, status: 200 }), persons: await send(PERSONS, { jwt, status: 200 }),
      approvals: await send('/api/approvals/pending', { jwt, status: 403 }),
      status: await send(SELF + 'status', { jwt, status: 200 }),
      revoke: await send(SELF + 'revoke', { jwt, status: 200, write: true, json: { currentPassword: account.password } }),
    };
    must(result.status.data?.status === 'NOT_ENROLLED' && result.revoke.data?.status === 'NOT_ENROLLED', 'OUTAGE_STATE_READ');
    if (name === '44-2') {
      const r = result.status.data;
      must(r.faceServiceAvailable === false && r.canEnroll === false && r.canUpdate === false, 'DISABLED_STATE');
      result.status.faceServiceAvailable = r.faceServiceAvailable;
      const before = await rate(allNames(), true);
      const unavailable = { write: true, status: 503, code: UNAVAILABLE, fault: await knownFault(account.username) };
      const placeholder = randomBytes(32).toString('base64url');
      const form = (user) => frameForm(ops, placeholder, user);
      result.reauth = await send(SELF + 'reauth', { ...unavailable, jwt, json: { purpose: 'ENROLL',
        currentPassword: account.password, consentAccepted: true, consentVersion: sharedSecrets.consentVersion } });
      result.enroll = await send(SELF + 'enroll', { ...unavailable, jwt, form: form() });
      result.update = await send(SELF + 'template/update', { ...unavailable, jwt, form: form() });
      result.challenge = await send(FACE + 'challenge', { ...unavailable, json: { username: account.username } });
      result.faceLogin = await send(FACE + 'login', { ...unavailable, form: form(account.username) });
      const after = await rate(allNames(), true);
      must(eq(before.byScope, after.byScope) && eq(before.total, after.total)
        && before.tableTotal?.count === after.tableTotal?.count && before.tableTotal?.attempts === after.tableTotal?.attempts
        && positive(after.tableTotal?.count) && positive(after.tableTotal?.attempts), 'DISABLED_RATE_MUTATION');
      result.faceLogin.loginBucketDelta = after.total.attempts - before.total.attempts;
      result.faceLogin.inferenceDelta = await sampleCount();
      runtime.record('DISABLED_RATE', { before, after, inferenceCalls: result.faceLogin.inferenceDelta });
    }
    result.logout = await signout(jwt);
    result.oldJwt = await stale(jwt);
    return result;
  }
  async function login({ track, group, challenge, inWindowReplay }) {
    const user = username(track, group);
    const afault = phase === 'A-W2' && formal.status === 'exited';
    const upload = frameForm(ops, challenge.id, user, track === 'B' ? (group === 'ACTIVE_NONMATCH' ? 'B' : 'A') : undefined);
    const r = await send(FACE + 'login', { write: true, form: upload, classify: true,
      fault: afault ? await knownFault(user, challenge.id) : undefined });
    if ([200, 401, 409, 422, 429, 503].includes(r.status)) {
      const observed = await ops.observeR08B2Challenge(db, challenge.id);
      r.challengeStatus = observed.status;
      if (r.status !== 429) must(observed.status === 'CONSUMED', 'CHALLENGE_NOT_CONSUMED');
      if (inWindowReplay) must(observed.unexpired === true, 'CHALLENGE_REPLAY_EXPIRED');
    }
    return r;
  }
  async function userWindow({ group, challenges }) {
    must(phase === 'A-W3' && current.kind === 'A' && ['UNKNOWN', 'NOT_ENROLLED'].includes(group)
      && challenges.length === 6 && new Set(challenges.map(({ id }) => id)).size === 6
      && challenges.every((c) => c.group === group), 'A_W3_WINDOW_SCOPE');
    const user = username('A', group);
    const sample = () => ops.observeR08B2Attempt(db, { keyMaterial: sharedSecrets.rateLimitKey, username: user });
    const marks = { beforeFirst: null, beforeSixth: null, afterSixth: null };
    const deferred = [];
    const completed = [];
    let primary;
    let batchVerified = false;
    try {
      marks.beforeFirst = await sample();
      must(!marks.beforeFirst.locked && marks.beforeFirst.remainingWindowMs === 0, 'A_W3_PRIOR_WINDOW_OPEN');
      for (const [index, challenge] of challenges.entries()) {
        if (index === 5) {
          marks.beforeSixth = await sample();
          must(marks.beforeSixth.remainingWindowMs > 0 && marks.beforeSixth.attemptCount === 5
            && !marks.beforeSixth.locked, 'A_W3_WINDOW_PRECONDITION');
        }
        must(Date.now() < challenge.expiresAt, 'A_W3_CHALLENGE_EXPIRED');
        const reply = await send(FACE + 'login', { write: true, form: frameForm(ops, challenge.id, user), deferred });
        completed.push(reply);
        if (index === 5) {
          marks.afterSixth = await sample();
          verifyUserWindow(marks.beforeSixth, marks.afterSixth, reply.status, reply.errorCode);
          reply.userBucketVerified = true;
        } else must(reply.status === 422 && reply.errorCode === NO_FACE, 'A_W3_EARLY_LIMIT');
      }
    } catch (error) { primary = error; }
    try {
      const settled = deferred.filter((item) => item.settled);
      if (settled.length) {
        await ensureOwners();
        let matched;
        await ops.until(async () => {
          const logged = rows(await rawAccess());
          matched = settled.map(({ traceId }) => logged.filter((row) => row.traceId === traceId));
          must(matched.every((found) => found.length <= 1), 'DUPLICATE_TRACE');
          return matched.every((found) => found.length === 1);
        }, 10_000, 'R08B2_DEFERRED_LOG_MISSING');
        for (const [i, item] of settled.entries()) logReceipt(FACE + 'login', 'POST', item, matched[i][0]);
        // Responses are serial; the single durable marker never represents multiple writes.
        for (const [i, item] of settled.entries()) {
          const dbChallenge = await ops.observeR08B2Challenge(db, challenges[i].id);
          const expected = item.status === 429 ? 'ISSUED' : 'CONSUMED';
          item.challengeStatus = dbChallenge.status;
          must(dbChallenge.status === expected && (item.status !== 429 || dbChallenge.unexpired === true),
            'A_W3_CHALLENGE_STATE');
          completed[i].challengeStatus = dbChallenge.status;
        }
        batchVerified = true;
      }
    } catch (error) { primary ??= error; }
    runtime.record('USER_WINDOW', { group, ...marks, batchVerified, attempts: deferred.map(
      ({ status, errorCode, durationMs, challengeStatus, settled, dispatchedAtUtc, respondedAtUtc, retryAfterSeconds }, i) => ({
        attempt: i + 1, status, errorCode, durationMs, challengeStatus, settled, dispatchedAtUtc, respondedAtUtc, retryAfterSeconds,
        dbBefore: i === 0 ? marks.beforeFirst : i === 5 ? marks.beforeSixth : null,
        dbAfter: i === 4 ? marks.beforeSixth : i === 5 ? marks.afterSixth : null,
      })), failureCode: primary ? safeCode(primary) : null });
    if (primary) throw primary;
    return completed;
  }
  async function slowLogin(challenge) {
    const user = username('B', challenge.group);
    const count = (await timing()).reduce((sum, v) => sum + v.timeoutCount, 0);
    slow = true;
    try {
      const r = await send(FACE + 'login', { write: true, status: 503, code: UNAVAILABLE,
        form: frameForm(ops, challenge.id, user, 'A'), fault: await knownFault(user, challenge.id) });
      const after = (await timing()).reduce((sum, v) => sum + v.timeoutCount, 0);
      must(after === count + 1, 'SYNTHETIC_TIMEOUT_NOT_OBSERVED');
      return { ...r, timedOut: true, challengeStatus: (await ops.observeR08B2Challenge(db, challenge.id)).status, recovery: recovery.status() };
    } finally { slow = false; }
  }
  async function abortTrace(baseline, strict = true) {
    let match;
    await ops.until(async () => {
      const accessLog = await rawAccess();
      const all = rows(accessLog);
      const old = new Set(baseline.map((r) => r.traceId));
      const changes = all.filter((r) => !old.has(r.traceId));
      if (!changes.length) return false;
      const row = strict ? findNewPost(baseline, accessLog) : changes[0];
      must(row && changes.length === 1 && row.method === 'POST', 'ABORT_TRACE_AMBIGUOUS');
      match = { row, baseline, accessLog };
      return true;
    }, 10_000, 'R08B2_ABORT_TRACE_MISSING');
    return match;
  }
  function abortedUpload(form, headers, partial) {
    const { req, response } = ops.openHttps({ port: current.front.port, ca: current.front.ca, path: FACE + 'login', method: 'POST',
      headers: tlsBody(form, headers) });
    void response.catch(() => {});
    const closed = new Promise((resolve) => req.once('close', resolve));
    if (!partial) req.end(form.body);
    return { req, closed, abort: () => req.destroy() };
  }
  async function incompleteUpload(challenge) {
    await ensureOwners();
    const user = username('B', challenge.group);
    const baseline = rows(await rawAccess());
    const before = await state(user);
    const previousAudit = await ops.beginR08B2Audit(db);
    const shots = await sampleCount();
    const beforeRate = await rate([user]);
    const form = frameForm(ops, challenge.id, user, 'A');
    try {
      const result = await verifyIncompleteUpload({
        async sendPrefix(fraction) {
          const req = abortedUpload(form, {}, true);
          try {
            await bound(new Promise((resolve, reject) => req.req.write(form.body.subarray(0, Math.floor(form.body.length * fraction)),
              (e) => e ? reject(e) : resolve())), 5000, 'R08B2_ABORT_PREFIX_NOT_SENT');
          } finally { req.abort(); await req.closed; }
        },
        async observe() {
          const trace = await abortTrace(baseline, false);
          const after = await state(user);
          const auditChange = await ops.observeR08B2Audit(db, previousAudit);
          const afterRate = await rate([user]);
          const evidence = await storage();
          must(after.d2?.unchanged === true, 'DATABASE_CHANGED');
          return { challengeStatus: (await ops.observeR08B2Challenge(db, challenge.id)).status,
            inferenceDelta: (await sampleCount()) - shots, businessWriteDelta: eq(before.template, after.template)
              && before.revocations === after.revocations && auditChange.count === 0 && eq(beforeRate.byScope, afterRate.byScope) ? 0 : 1,
            edgeStatus: trace.row.status, ...evidence };
        },
      });
      runtime.record('INCOMPLETE_UPLOAD', result);
      return result;
    } finally { form.body.fill(0); }
  }
  async function acceptedAbort(challenge) {
    await ensureOwners();
    const user = username('B', challenge.group);
    const form = frameForm(ops, challenge.id, user, 'A');
    const before = await state(user);
    const baseline = rows(await rawAccess());
    const { promise, resolve } = Promise.withResolvers();
    let accepted = 0;
    acceptance = (event) => { if (event?.purpose === 'LOGIN' && event.frameCount === 3) { accepted++; resolve(true); } };
    slow = true;
    try {
      const outcome = await verifyAcceptedAbort({ recovery, nodes: transport(), route: 'PROXIED_DUAL',
        send(headers) { return abortedUpload(form, headers, false); },
        waitAccepted: () => bound(promise, 10_000, 'R08B2_INFERENCE_ACCEPTANCE_MISSING'),
        resolveServerTrace: () => abortTrace(baseline), prove: signed,
        async observe() {
          await ownerRead();
          const after = await state(user);
          const evidence = await storage();
          must(accepted === 1 && after.d2?.unchanged === true && after.revocations === before.revocations, 'ABORT_DB_FACTS');
          return { targetSchema: RECOVERY_SCHEMA, readOnlyStateVerified: true, dbStateVerified: true,
            templateUnchanged: eq(before.template, after.template),
            challengeStatus: (await ops.observeR08B2Challenge(db, challenge.id)).status, ...evidence };
        },
      });
      runtime.record('ACCEPTED_ABORT', outcome);
      return outcome;
    } finally { acceptance = undefined; slow = false; form.body.fill(0); }
  }
  return { enter: onEnter, prepare: prepareTrack, checks, login, userWindow,
    async challenge({ track, group }) {
      const r = await send(FACE + 'challenge', { write: true, classify: true, json: { username: username(track, group) } });
      return r.status === 200 ? checkedChallenge(r, 'LOGIN', group) : r;
    },
    observeChallenge: ({ id }) => ops.observeR08B2Challenge(db, id),
    async stopFormal() {
      const receipt = await azure.stopContainer();
      must(receipt.port8870Free === true && receipt.state === 'exited', 'FORMAL_STOP_PORT');
      return syncFormal(receipt);
    },
    restartFormal: async () => syncFormal(await azure.restartContainer()),
    logout: async (r) => signout(r.data.token), staleJwt: async (r) => stale(r.data.token),
    nginxTiming: ({ traceId }) => observations.get(traceId), javaTiming: timing, failureAudit: audit,
    slowLogin, acceptedAbort, incompleteUpload,
    async finish() {
      await signout(owner.get('B'));
      await stale(owner.get('B'));
      await closeStage();
    },
  };
}
