/** Opt-in R08-A2 runner. Importing this module does not touch host state or connect. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { delimiter, basename, dirname, join, resolve, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { initAzure } from '../r07a/real-azure.mjs';
import { assertOwnedListener, bound, command, dbPort, direct, fixedFreePorts, inferencePort, isFree, launch, ps, psQuote, until }
  from '../r07a/real-runtime.mjs';
import { buildMultipart, createSshHarness, issueCertificates, openHttps, recycleRunChild, run, sha256 }
  from '../r07a/linux-ssh-harness.mjs';
import { openDualRecovery, prepareDualRecovery, fixedRecoveryLocation } from './dual-recovery.mjs';
import { assertResourceBudget, assertSharedInstanceConfig, describeTransport, INFERENCE_IMAGE_ID, renderR08Config, TARGET_SCHEMA, UPSTREAMS,
  validateAccessLog, VERSIONS } from './r08-config.mjs';
import { ensureStageBAccounts, initR08Schema, observeR08, openR08Database } from './r08-mysql.mjs';

const REPO = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const RUNTIME = 'D:\\tmp\\yixun-r08-a2';
const BASE = 'de844bcfb53b741aa3d81f71bd9dc1472aedb7e2';
const BRANCH = 'personal/walker/face-auth/r08-a-dual-instance';
const JOURNAL_A = 'face_d2_app_r08-stage-a.json';
const FROZEN_PORTS = [...fixedFreePorts, 18443];
const PKG = 'com.wjx871.population.faceauth';
const AUTH = '/api/auth/';
const SELF = '/api/me/face/';
const FACE = AUTH + 'face/';
const PERSONS = '/api/persons?page=0&size=1';
const LIMIT = 3_145_728;
const HEX = /^[a-f0-9]{64}$/u;
const TRACE = /^[a-f0-9]{32}$/u;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const PHASES = ['--init-r08-db', '--run-stage-a', '--run-stage-b'];
const JVM_FLAGS = ['-Djdk.httpclient.disableRetryConnect=true', '-Dpopulation.datasource.replica.enabled=false',
  '-Dpopulation.redis.enabled=false', '-Dface.r08.mysql84.required=true'];
const num = (v) => Number.isSafeInteger(v) && v >= 0;
const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
const invariant = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code: `R08A2_${code}` }); };
const safeCode = (error) => /^R0[78][A-Z0-9_]{1,75}$/u.test(error?.code ?? '') ? error.code : 'R08A2_CHECK_FAILED';
export const stripRuntimeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:JAVA_TOOL_OPTIONS$|JDK_JAVA_OPTIONS$|_JAVA_OPTIONS$|JDK_JAVAC_OPTIONS$|MAVEN_OPTS$|MAVEN_ARGS$|INSTANCE_ID$|SPRING_|SERVER_|LOGGING_|FACE_|R07A_|JWT_|DB_|MYSQL_|REDIS_|REPLICA_|GIT_)/iu.test(key)));

async function verifiedCheckout(stage) {
  const sha = process.env.R08_A2_FROZEN_SHA;
  invariant(process.platform === 'win32' && process.env.R08_A2_AUTHORIZED === '1' && PHASES.includes(stage)
    && /^[a-f0-9]{40}$/u.test(sha ?? '') && sha !== BASE, 'AUTHORIZATION_REQUIRED');
  const git = async (...args) => command('git.exe', ['--no-optional-locks', ...args], { cwd: REPO, env: stripRuntimeEnv() });
  const checks = await Promise.all([git('rev-parse', 'HEAD'), git('branch', '--show-current'), git('rev-parse', '--show-toplevel'),
    git('status', '--porcelain=v1', '-z', '--untracked-files=all'), git('merge-base', '--is-ancestor', BASE, sha)]);
  invariant(checks.every(({ code }) => code === 0) && checks[0].output.trim() === sha && checks[1].output.trim() === BRANCH
    && samePath(checks[2].output.trim(), REPO) && checks[3].output.length < 131072, 'FROZEN_CHECKOUT_REQUIRED');
  invariant(checks[3].output.split('\0').filter(Boolean).every((line) => line === ' M .gitignore'
    || line === ' M scripts/windows/start_all.bat' || /^\?\? \.agent-teams\//u.test(line)), 'DIRTY_CHECKOUT');
  return sha;
}

export async function physical(path, type, missing = false) {
  const info = await lstat(path).catch((error) => { if (missing && error.code === 'ENOENT') return null; throw error; });
  if (info === null) return false;
  invariant(!info.isSymbolicLink() && (type === 'file' ? info.isFile() && info.nlink === 1 : info.isDirectory())
    && samePath(await realpath(path), path), 'UNSAFE_LOCAL_PATH');
  const checked = await ps(`if ([IO.File]::GetAttributes(${psQuote(path)}) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }`);
  invariant(checked.code === 0, 'UNSAFE_LOCAL_PATH');
  return true;
}

export async function knownYixun() {
  const result = await ps("[Environment]::GetFolderPath('LocalApplicationData')");
  invariant(result.code === 0, 'KNOWN_FOLDER');
  const file = fixedRecoveryLocation(result.output.trim(), process.env.LOCALAPPDATA);
  let base = dirname(dirname(file));
  for (let parent = dirname(base); ; parent = dirname(parent)) {
    await physical(parent, 'dir');
    if (parent === dirname(parent)) break;
  }
  if (!await physical(base, 'dir', true)) base = null;
  return base;
}

export async function readStageA(base) {
  if (!base) return null;
  const directory = join(base, 'r08-stage-a-recovery');
  if (!await physical(directory, 'dir', true)) return null;
  const files = await readdir(directory);
  invariant(files.every((name) => name === JOURNAL_A), 'STAGE_A_RECOVERY_REQUIRED');
  if (files.length === 0) return null;
  const file = join(directory, JOURNAL_A);
  await physical(file, 'file');
  const before = await lstat(file, { bigint: true });
  const handle = await open(file, 'r');
  try {
    const same = (left, right) => ['dev', 'ino', 'mtimeNs', 'ctimeNs', 'size', 'nlink'].every((k) => left[k] === right[k]);
    const info = await handle.stat({ bigint: true });
    invariant(info.isFile() && info.size > 0n && info.size <= 8192n && info.nlink === 1n && same(before, info), 'STAGE_A_RECOVERY_REQUIRED');
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    invariant(BigInt(bytesRead) === info.size && same(info, await handle.stat({ bigint: true }))
      && same(info, await lstat(file, { bigint: true })),
      'STAGE_A_RECOVERY_REQUIRED');
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
    const value = JSON.parse(raw);
    const keys = ['schemaVersion', 'targetSchema', 'status', 'runId', 'roleCode', 'keyBase', 'parentPid', 'startedAtUtc',
      'currentPhase', 'phasesCompleted', 'nodes', 'failurePhase', 'failureClass', 'verifiedZeroTransactions', 'verifiedZeroAppSessions'];
    invariant(value?.schemaVersion === 1 && value.targetSchema === TARGET_SCHEMA
      && ['COMPLETED', 'RECONCILED'].includes(value.status) && keys.every((key) => Object.hasOwn(value, key))
      && Object.keys(value).length === keys.length && Array.isArray(value.nodes) && value.nodes.length <= 2
      && [...raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length === keys.length + value.nodes.length * 6, 'STAGE_A_RECOVERY_REQUIRED');
    return value;
  } finally { await handle.close(); }
}

export function assertCompletedStageA(marker) {
  const rows = marker?.nodes;
  invariant(marker?.status === 'COMPLETED' && marker.schemaVersion === 1 && marker.targetSchema === TARGET_SCHEMA
    && /^[a-f0-9]{32}$/u.test(marker.runId ?? '') && marker.verifiedZeroTransactions === true
    && marker.currentPhase === 'DONE' && marker.verifiedZeroAppSessions === true
    && marker.failurePhase === null && marker.failureClass === null && marker.phasesCompleted?.length === 12
    && Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0')).every((p, i) => marker.phasesCompleted[i] === p)
    && Array.isArray(rows) && rows.length === 2
    && rows.every((node, i) => Number.isInteger(node.pid) && node.pid > 0 && Number.isInteger(node.port)
      && node.port > 1023 && node.port <= 65535 && UUID.test(node.instanceId)
      && node.nodeId === `r08-${marker.runId}-${['A', 'B'][i]}`
      && HEX.test(node.configDigest) && HEX.test(node.sharedConfigDigest))
    && ['nodeId', 'instanceId', 'pid', 'port'].every((k) => rows[0][k] !== rows[1][k])
    && ['configDigest', 'sharedConfigDigest'].every((k) => rows[0][k] === rows[1][k]), 'STAGE_A_COMPLETION_REQUIRED');
}

export async function assertPriorProxyReconciled(base) {
  if (base && await physical(join(base, 'r08-dual-recovery'), 'dir', true)) {
    invariant(['EMPTY', 'RECONCILED'].includes(openDualRecovery().status()), 'PROXY_RECOVERY_REQUIRED');
  }
}

async function withMaven(args, { env = stripRuntimeEnv(), timeout = 360_000 } = {}) {
  const base = '$ErrorActionPreference="Stop"; & mvn.cmd ' + args.map(psQuote).join(' ') + '; exit $LASTEXITCODE';
  return command('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(base, 'utf16le').toString('base64')], { cwd: REPO, env, timeout });
}

export async function classpath(scratch) {
  const depsFile = join(scratch, 'classpath.txt');
  const result = await withMaven(['-o', '-q', '-DskipTests', 'test-compile', 'dependency:build-classpath',
    '-DincludeScope=test', '-Dmdep.outputFile=' + depsFile]);
  invariant(result.code === 0, 'TEST_CLASSPATH');
  const dependencies = (await readFile(depsFile, 'utf8')).trim().split(delimiter);
  invariant(dependencies.length > 1 && dependencies.every((path) => win32.isAbsolute(path) && path.endsWith('.jar')),
    'TEST_CLASSPATH');
  for (const name of ['IsolatedMySqlBusinessHarnessMain', 'FaceR08DualInstanceMySql84IT', 'R07aBusinessHarnessControl']) {
    const file = join(PKG.replaceAll('.', '/'), name + '.class');
    invariant(await physical(join(REPO, 'target/test-classes', file), 'file')
      && !await physical(join(REPO, 'target/classes', file), 'file', true), 'TEST_CLASSES_ONLY');
  }
  return [join(REPO, 'target/test-classes'), join(REPO, 'target/classes'), ...dependencies].join(delimiter);
}

export function secretValues() {
  const key = () => randomBytes(32).toString('base64');
  return { jwtSecret: randomBytes(48).toString('base64url'), templateKeyVersion: 'r08b-v1',
    templateMasterKey: key(), templatePreviousKeys: '', rateLimitKey: key(), consentVersion: 'face-consent-v0.2',
    hikariMaxPoolSize: 12 };
}

/** Start the existing harness. R08-A uses the original JVM flags and formal inference port.
 * R08-B may append JVM flags and require an exact loopback inference port, feature state,
 * and explicit effective JVM heap-dump disablement in the child-owned READY message.
 */
export async function startNode({ dir, cp, nodeId, shared, runtime, extraJvmFlags = [],
  expectedInferencePort = inferencePort, expectedFaceAuthEnabled, requireHeapDumpDisabled = false }) {
  invariant(Array.isArray(extraJvmFlags) && extraJvmFlags.every((flag) => typeof flag === 'string' && flag.startsWith('-'))
    && Number.isInteger(expectedInferencePort) && expectedInferencePort > 1023 && expectedInferencePort <= 65535
    && (expectedFaceAuthEnabled === undefined || typeof expectedFaceAuthEnabled === 'boolean')
    && typeof requireHeapDumpDisabled === 'boolean', 'JVM_START_OPTIONS');
  await mkdir(dir);
  const proofKey = randomBytes(32).toString('base64url');
  runtime.secret(proofKey);
  const javaBin = process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'java.exe');
  const processRun = launch(javaBin && existsSync(javaBin) ? javaBin : 'java.exe',
    [...JVM_FLAGS, ...extraJvmFlags, '-cp', cp, PKG + '.IsolatedMySqlBusinessHarnessMain'], {
      cwd: dir, env: { ...stripRuntimeEnv(), R07A_HARNESS_RUN_DIR: dir.replaceAll('\\', '/') }, stdio: ['pipe', 'pipe', 'pipe'],
    });
  const { child, done } = processRun;
  const lines = createInterface({ input: child.stdout });
  const ready = Promise.withResolvers();
  let control;
  let port;
  let stopped;
  child.stderr.resume();
  lines.on('line', (line) => {
    if (line[0] !== '{' || line.length > 8192) return;
    try {
      const value = JSON.parse(line);
      if (value.status === 'READY') ready.resolve(value);
      if (value.status === 'R07A_CONTROL') control?.resolve(value);
    } catch { /* The JVM owns its own diagnostic console; do not store it. */ }
  });
  async function stop() {
    if (!stopped) stopped = (async () => {
      child.stdin.end();
      try {
        invariant(await bound(done, 25_000, 'R08_JVM_STOP_TIMEOUT') === 0, 'JVM_EARLY_EXIT');
        invariant(!port || await isFree(port), 'JVM_PORT_STILL_OPEN');
        runtime.record('JVM_STOP', { pid: child.pid, port: port ?? null });
      } finally { lines.close(); }
    })();
    return stopped;
  }
  runtime.own(stop);
  child.stdin.write(JSON.stringify({ ...shared, nodeId, proofKey }) + '\n');
  const data = await bound(Promise.race([ready.promise, done.then(() => invariant(false, 'JVM_EARLY_EXIT'))]),
    90_000, 'R08_JVM_READY_TIMEOUT');
  port = data.port;
  invariant(data.pid === child.pid && data.nodeId === nodeId && UUID.test(data.instanceId) && HEX.test(data.configDigest)
    && HEX.test(data.sharedConfigDigest) && Number.isInteger(port) && port > 1023 && port <= 65535
    && !FROZEN_PORTS.includes(port) && port !== expectedInferencePort && data.profile === 'ISOLATED_MYSQL' && data.dbPort === dbPort
    && data.inferencePort === expectedInferencePort && data.hikariMaxPoolSize === 12 && data.revocationMode === 'DURABLE_DB_REQUIRED'
    && (expectedFaceAuthEnabled === undefined || data.faceAuthEnabled === expectedFaceAuthEnabled)
    && (!requireHeapDumpDisabled || data.jvmHeapDumpDisabled === true)
    && Object.entries(VERSIONS).every(([k, v]) => data[k] === v), 'JVM_READY_IDENTITY');
  runtime.ports.add(port);
  const safeIdentity = { nodeId, instanceId: data.instanceId, pid: data.pid, businessPort: port,
    configDigest: data.configDigest, sharedConfigDigest: data.sharedConfigDigest };
  const attestation = Object.freeze({ ...safeIdentity, inferencePort: data.inferencePort,
    ...(expectedFaceAuthEnabled === undefined ? {} : { faceAuthEnabled: data.faceAuthEnabled }),
    ...(requireHeapDumpDisabled ? { jvmHeapDumpDisabled: data.jvmHeapDumpDisabled } : {}) });
  const identity = { ...safeIdentity, proofKey };
  const sign = (parts) => createHmac('sha256', Buffer.from(proofKey, 'base64url')).update(parts.join('\n')).digest();
  const signed = (proof, parts) => typeof proof === 'string' && HEX.test(proof)
    && timingSafeEqual(Buffer.from(proof, 'hex'), sign(parts));
  async function assertOwner() {
    invariant(child.exitCode === null && child.signalCode === null && child.pid === data.pid, 'JVM_NOT_ALIVE');
    await assertOwnedListener(port, [data.pid]);
  }
  async function proof({ 'X-D1-Nonce': nonce = randomBytes(32).toString('base64url'), 'X-D1-Operation-Id': op } = {}) {
    await assertOwner();
    const response = await direct(port, '/_d1/instance', { 'X-D1-Nonce': nonce, ...(op ? { 'X-D1-Operation-Id': op } : {}) });
    const d = response.json;
    invariant(response.status === 200 && d?.instanceId === data.instanceId && d.pid === data.pid && d.port === port
      && d.address === '127.0.0.1' && d.profile === data.profile && d.configDigest === data.configDigest
      && (op ? ['UNKNOWN', 'IN_FLIGHT', 'FINISHED'].includes(d.operationState) : d.operationState === 'NONE')
      && signed(d.proof, ['D2-HARNESS-V1', nonce, d.instanceId, d.pid, d.address, d.port, d.profile, d.configDigest,
        op ?? '-', d.operationState]), 'JVM_INSTANCE_PROOF');
    return d;
  }
  async function timing() {
    await assertOwner();
    const nonce = randomBytes(32).toString('base64url');
    const response = await direct(port, '/_d2/timing-summary', { 'X-D2-Nonce': nonce,
      'X-D2-Authorization': sign(['D2-TIMING-REQUEST-V1', nonce, data.instanceId, data.configDigest]).toString('hex') });
    const d = response.json;
    const keys = ['sampleCount', 'droppedCount', 'timeoutCount', 'p50Ms', 'p95Ms', 'maxMs'];
    const groups = ['ENROLL', 'UPDATE', 'LOGIN', 'OTHER'];
    invariant(response.status === 200 && d?.instanceId === data.instanceId && d.configDigest === data.configDigest
      && keys.every((k, i) => num(d[k]) || (i >= 3 && d.sampleCount === 0 && d[k] === null))
      && groups.every((k) => num(d.byPurpose?.[k]?.count) && num(d.byPurpose[k].timeoutCount))
      && signed(d.proof, ['D2-TIMING-RESPONSE-V1', nonce, data.instanceId, data.configDigest, ...keys.map((k) => d[k] ?? ''),
        ...groups.map((k) => `${k}=${d.byPurpose[k].count},${d.byPurpose[k].timeoutCount}`)]), 'JVM_TIMING_PROOF');
    return { ...Object.fromEntries(keys.map((k) => [k, d[k]])), byPurpose: Object.fromEntries(groups.map((k) => [k,
      { count: d.byPurpose[k].count, timeoutCount: d.byPurpose[k].timeoutCount }])) };
  }
  async function metric(op) {
    invariant(!control && ['pool', 'spills'].includes(op), 'JVM_CONTROL');
    control = Promise.withResolvers();
    try {
      child.stdin.write(JSON.stringify({ op }) + '\n');
      const value = await bound(control.promise, 6000, 'R08_JVM_CONTROL_TIMEOUT');
      invariant(value.ok === true, 'JVM_CONTROL');
      if (op === 'spills') { invariant(value.creates === 0, 'SERVLET_SPILL'); return value.creates; }
      const fields = ['active', 'idle', 'pending', 'total', 'max'];
      invariant(fields.every((k) => num(value[k])) && value.max === 12, 'JVM_CONTROL_POOL');
      return Object.fromEntries(fields.map((k) => [k, value[k]]));
    } finally { control = null; }
  }
  await proof();
  const health = await direct(port, '/api/health');
  const h = health.json?.data;
  invariant(health.status === 200 && h?.database === 'UP' && h.revocationMode === 'DURABLE_DB_REQUIRED'
    && h.revocationStoreStatus === 'DB_PRIMARY_UP' && h.redisStatus === 'DISABLED', 'JVM_DURABLE_HEALTH');
  return { identity, ready: attestation, stop, proof, timing, metric, assertOwner };
}

export async function edgeControl(runtime, runId) {
  const get = await ps(`& ${psQuote(join(REPO, 'scripts/windows/get-walker-azure-ssh.ps1'))} -UserName azureuser | ConvertTo-Json -Compress`, REPO);
  invariant(get.code === 0, 'PINNED_SSH_IDENTITY');
  const conn = JSON.parse(get.output);
  invariant(conn.Address === '100.105.79.96' && conn.Target === 'azureuser@100.105.79.96'
    && win32.isAbsolute(conn.Ssh) && win32.basename(conn.Ssh).toLowerCase() === 'ssh.exe'
    && ['StrictHostKeyChecking=yes', 'HostKeyAlgorithms=ssh-ed25519', 'IdentitiesOnly=yes', 'BatchMode=yes',
      'UserKnownHostsFile=~/.ssh/known_hosts', 'GlobalKnownHostsFile=none', 'HostKeyAlias=20.247.49.90', 'UpdateHostKeys=no']
      .every((v) => conn.Options?.includes(v)), 'PINNED_SSH_IDENTITY');
  const parts = await Promise.all(['../r07a/linux-remote-agent.py', './r08-remote-agent.py']
    .map((value) => readFile(new URL(value, import.meta.url))));
  invariant(parts.every((bytes) => bytes.length > 0 && bytes.length < 256 * 1024), 'REMOTE_AGENT_SIZE');
  const loader = 'import sys;b=sys.stdin.buffer;read=lambda:b.read(int(b.readline(10)));r=read();s=read();' +
    'exec(compile(s,"<r08a>","exec"),{"__name__":"__main__","R07_SOURCE":r,"AGENT_SOURCE":s})';
  async function call(action, data = {}) {
    invariant(['preflight', 'prepare-sockets', 'start', 'snapshot', 'access-log', 'stop', 'cleanup', 'dump_audit', 'sync-formal'].includes(action)
      && /^[a-f0-9]{16}$/u.test(runId), 'REMOTE_AGENT_ACTION');
    const request = Buffer.from(JSON.stringify(data));
    invariant(request.length < 64 * 1024, 'REMOTE_AGENT_PAYLOAD');
    const input = Buffer.concat([...parts.flatMap((p) => [Buffer.from(String(p.length) + '\n'), p]), request]);
    const result = await run(conn.Ssh, [...conn.Options, '-T', conn.Target, `python3 -I -B -c '${loader}' ${action} ${runId}`],
      { input, outputLimit: 1024 * 1024, timeout: action === 'start' ? 150_000 : 70_000 });
    let reply;
    try { reply = JSON.parse(result.stdout); } catch { /* Never echo SSH payloads. */ }
    invariant(!result.overflow && result.code === 0 && reply?.ok === true, 'REMOTE_' + action.toUpperCase().replaceAll('-', '_')
      + (/^[A-Z][A-Z0-9_]{0,45}$/u.test(reply?.error ?? '') ? '_' + reply.error : '_FAILED'));
    return reply;
  }
  let reverse;
  let forward;
  let prepared = false;
  let releasing;
  const release = () => releasing ??= (async () => {
    let failed;
    if (forward) { try { await forward.close(); } catch (e) { failed ??= e; } }
    if (reverse) {
      try {
        if (reverse.child.exitCode === null && reverse.child.signalCode === null) reverse.child.kill();
        await bound(reverse.done, 8000, 'R08_REVERSE_RELEASE');
      } catch (e) { failed ??= e; }
    }
    if (prepared) {
      try { const receipt = await call('cleanup'); runtime.record('EDGE_CLEANUP', receipt); }
      catch (e) { failed ??= e; }
    }
    if (failed) throw failed;
  })();
  return {
    call,
    async connect(nodes, expectedFormalId, { formalState = 'running' } = {}) {
      invariant(!prepared && ['running', 'exited'].includes(formalState), 'STREAMLOCAL_PLAN');
      const transport = describeTransport({ runId, javaAPort: nodes[0].identity.businessPort,
        javaBPort: nodes[1].identity.businessPort });
      // Register cleanup before prepare: losing a success response must not lose the ability to clean this run.
      prepared = true;
      runtime.own(release);
      const paths = await call('prepare-sockets', formalState === 'running' ? { scheme: 'A' } : { scheme: 'A', formalState });
      invariant(paths.scheme === 'A' && paths.socketDir === transport.socketDir && paths.mode === '0700'
        && paths.formal?.id === expectedFormalId && paths.formal.status === formalState && paths.formal.image === INFERENCE_IMAGE_ID
        && (formalState === 'running' || (paths.formal.pid === 0 && paths.formal.restarts === 0 && paths.formal.oom === false))
        && JSON.stringify(paths.socketPaths) === JSON.stringify(transport.expectedUnixSockets), 'STREAMLOCAL_PLAN');
      reverse = launch(conn.Ssh, [...conn.Options, ...transport.sshArgs, conn.Target], { cwd: REPO, stdio: 'ignore' });
      const local = await createSshHarness(REPO);
      forward = await local.openTunnel();
      runtime.ports.add(forward.port);
      runtime.record('STREAMLOCAL', { scheme: 'A', forwardPid: forward.pid, reversePid: reverse.child.pid,
        localPort: forward.port, hostPort: 18443 });
      return {
        port: forward.port,
        formal: Object.freeze({ ...paths.formal }),
        close: release,
        async verify() {
          invariant(reverse.child.pid > 0 && reverse.child.exitCode === null && reverse.child.signalCode === null,
            'STREAMLOCAL_SSH_EXIT');
          await assertOwnedListener(forward.port, [forward.pid]);
        },
      };
    },
  };
}

export function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const p = (n) => sorted.length === 0 ? null : sorted[Math.ceil(sorted.length * n) - 1];
  return { n: sorted.length, p50Ms: p(.5), p95Ms: p(.95), maxMs: p(1) };
}

// Baseline grayscale JPEG: 40 x 30 constant 8x8 blocks, minimal Huffman tables.
// Vary a rectangular patch as the frame index changes. No files, camera or image assets.
export function noFaceFrame(index) {
  invariant(Number.isInteger(index) && index >= 0 && index < 8, 'SYNTHETIC_FRAME_INDEX');
  const stream = [];
  let byte = 0; let count = 0; let previous = 0;
  const bits = (n, size) => {
    for (let i = size - 1; i >= 0; --i) {
      byte = (byte << 1) | (n >> i & 1);
      if (++count === 8) { stream.push(byte); if (byte === 255) stream.push(0); count = 0; byte = 0; }
    }
  };
  for (let y = 0; y < 30; y++) for (let x = 0; x < 40; x++) {
    const sample = x >= 5 + index && x < 19 + index && y >= 7 && y < 19 ? 56 : -80;
    const delta = sample - previous;
    const size = delta === 0 ? 0 : 1 + Math.floor(Math.log2(Math.abs(delta)));
    bits(size, 4);
    if (size) bits(delta < 0 ? (1 << size) - 1 + delta : delta, size);
    bits(0, 1);
    previous = sample;
  }
  if (count) bits((1 << (8 - count)) - 1, 8 - count);
  const segment = (marker, data) => Buffer.concat([Buffer.from([255, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), Buffer.from(data)]);
  const dc = [0, 0, 0, 0, 12, ...Array(12).fill(0), ...Array.from({ length: 12 }, (_, i) => i)];
  const ac = [16, 1, ...Array(16).fill(0)];
  return Buffer.concat([Buffer.from([255, 216]), segment(219, [0, ...Array(64).fill(8)]),
    segment(192, [8, 0, 240, 1, 64, 1, 1, 17, 0]), segment(196, [...dc, ...ac]),
    segment(218, [1, 1, 0, 0, 63, 0]), Buffer.from(stream), Buffer.from([255, 217])]);
}

export function faceForm(challengeId, count, { username, total } = {}) {
  const parts = [{ name: 'challengeId', data: challengeId }, ...Array.from({ length: count }, (_, i) => ({
    name: 'frames', data: noFaceFrame(i), filename: `geometry-${i}.jpg`, mime: 'image/jpeg',
  }))];
  if (username) parts.push({ name: 'username', data: username });
  const boundary = 'r08a2-' + randomBytes(16).toString('hex');
  if (total) {
    const bufferLen = buildMultipart(parts, boundary).body.length;
    invariant(total === LIMIT + 1 && bufferLen < total, 'PROBE_BODY_LIMIT');
    parts.at(1).data = Buffer.concat([parts.at(1).data, Buffer.alloc(total - bufferLen, 88)]);
  }
  const form = buildMultipart(parts, boundary);
  invariant(total ? form.body.length === total : form.body.length < LIMIT, 'PROBE_BODY_LIMIT');
  return form;
}

export async function probeHttps(front, { method, path, headers, body, chunked, tlsVersion, servername, ca = front.ca }) {
  const started = performance.now();
  const open = openHttps({ port: front.port, ca, method, path, headers, tlsVersion, servername });
  const { req, response } = open;
  let reply;
  if (chunked) {
    const peerClosed = (error) => error?.code === 'EPIPE' || error?.code === 'ECONNRESET';
    let received;
    let settled = false;
    req.once('response', (res) => {
      received = { status: res.statusCode, headers: res.headers, protocol: res.socket?.getProtocol?.() ?? null, body: Buffer.alloc(0) };
    });
    const outcome = response.catch((error) => {
      if (received?.status === 413 && peerClosed(error)) return received;
      throw error;
    });
    void outcome.finally(() => { settled = true; }).catch(() => {});
    try {
      let stopped = false;
      for (let offset = 0; offset < body.length && !settled && !received && !stopped; offset += 32_768) {
        const chunk = body.subarray(offset, offset + 32_768);
        const written = new Promise((resolve) => { req.write(chunk, (error) => resolve({ error })); });
        const step = await Promise.race([written, outcome.then(() => ({ done: true }), () => ({ done: true }))]);
        if (step.done || received || peerClosed(step.error)) { stopped = true; break; }
        if (step.error) throw step.error;
        await delay(2);
      }
      if (!req.destroyed && !settled && !received && !stopped) req.end();
      reply = await outcome;
    } finally {
      if (!req.destroyed) req.destroy();
    }
  } else {
    const peerClosed = (error) => error?.code === 'EPIPE' || error?.code === 'ECONNRESET';
    let received;
    req.once('response', (res) => {
      received = { status: res.statusCode, headers: res.headers, protocol: res.socket?.getProtocol?.() ?? null, body: Buffer.alloc(0) };
    });
    const outcome = response.catch((error) => {
      if (received?.status === 413 && peerClosed(error)) return received;
      throw error;
    });
    try {
      req.end(body);
      reply = await outcome;
    } finally {
      if (received?.status === 413 && !req.destroyed) req.destroy();
    }
  }
  let value;
  if (/^application\/json(?:;|$)/iu.test(reply.headers['content-type'] ?? '')) {
    try { value = JSON.parse(reply.body); } catch { /* Not a complete Java response. */ }
  }
  return { ...reply, value, durationMs: Math.round(performance.now() - started) };
}

async function expectTlsRefusal(front, options, codes) {
  let code;
  try { await probeHttps(front, { path: '/api/health', method: 'GET', ...options }); }
  catch (e) { code = e.code; }
  invariant(codes.includes(code), 'TLS_NEGATIVE_PROBE');
  return code;
}

function assertNoFaceTemplate(state) {
  invariant(state?.d2?.unchanged === true && state.stageBAccounts?.viewer === true && state.stageBAccounts?.admin === true
    && state.stageBTemplates?.viewer === 0 && state.stageBTemplates?.admin === 0 && state.templateCount === 0,
  'STAGE_B_TEMPLATE_OR_D2_CHANGED');
}

async function stageB({ db, cp, scratch, recovery, runtime, runId }) {
  const edge = await edgeControl(runtime, runId);
  const preflight = await edge.call('preflight');
  const budget = assertResourceBudget(preflight);
  invariant(preflight.host === 'yixun-face-auth' && preflight.portFree === true && preflight.uid === 1000 && preflight.gid === 1000
    && preflight.formal?.status === 'exited' && preflight.formal.image === INFERENCE_IMAGE_ID && HEX.test(preflight.formal.id),
    'EDGE_PREFLIGHT_IDENTITY');
  runtime.record('EDGE_PREFLIGHT', { ...preflight, budget });
  const accounts = await ensureStageBAccounts(db, { javaClasspath: cp });
  runtime.secret(accounts.viewer.password);
  runtime.secret(accounts.admin.password);
  assertNoFaceTemplate(await observeR08(db));
  const azure = await initAzure(REPO, runtime.own, runtime.record, runtime.secret);
  const shared = { ...db.javaDbConfig(), ...secretValues(), ...VERSIONS,
    inferenceBaseUrl: `http://127.0.0.1:${inferencePort}`, inferenceToken: azure.inferenceToken };
  for (const field of ['dbPassword', 'jwtSecret', 'templateMasterKey', 'rateLimitKey', 'inferenceToken']) runtime.secret(shared[field]);
  const nodes = [];
  for (const name of ['A', 'B']) nodes.push(await startNode({ dir: join(scratch, name), cp, nodeId: `r08b-${runId}-${name}`, shared, runtime }));
  const identities = nodes.map((node) => node.identity);
  const verified = assertSharedInstanceConfig(...identities.map((identity) => ({ ...shared, ...identity,
    redisEnabled: false, revocationMode: 'DURABLE_DB_REQUIRED' })));
  invariant(['configDigest', 'sharedConfigDigest'].every((k) => identities[0][k] === identities[1][k]), 'JVM_CONFIG_DISAGREEMENT');
  runtime.record('DUAL_IDENTITY', { ...verified, configDigest: identities[0].configDigest,
    sharedConfigDigest: identities[0].sharedConfigDigest, proof: 'D2-HARNESS-V1' });

  const certs = await issueCertificates(scratch);
  runtime.secret(certs['server.key']);
  const front = await edge.connect(nodes, preflight.formal.id);
  front.ca = certs['ca.crt'];
  const completedPhases = [];
  let liveEdge;
  let phase = 'TLS_EXPIRED';
  const checked = (reply) => validateAccessLog(reply.accessLog, runtime.sentinels);
  const start = async (mode, { primaryDown = false, expired = false } = {}) => {
    await front.verify();
    const workerProcesses = 2;
    const receipt = await edge.call('start', { mode, workerProcesses, primaryDown,
      config: renderR08Config({ mode, workerProcesses }), cert: certs[expired ? 'expired.crt' : 'server.crt'], key: certs['server.key'] });
    liveEdge = true;
    invariant(receipt.started === true && receipt.mode === mode && receipt.nativeConfigTest === true
      && receipt.workers === workerProcesses && receipt.hostPort === 18443, 'NATIVE_NGINX_READY');
    runtime.record('EDGE_START', { phase, ...receipt });
  };
  const saveEdge = async () => {
    if (!liveEdge) return;
    const receipt = await edge.call('stop');
    liveEdge = false;
    const rows = checked(receipt);
    invariant(receipt.stopped === true && receipt.portReleased === true && receipt.storage?.runtimeWritableLayerDelta === 0
      && receipt.storage.watcherNoTempWrites === true && receipt.storage.swapZero === true && receipt.storage.finalFiles === 0
      && receipt.storage.errorLogSanitized === true && receipt.stopReceipt?.status === 'exited'
      && receipt.stopReceipt.pid === 0 && receipt.stopReceipt.timeoutSeconds === 4, 'EDGE_RUNTIME_RECEIPT');
    completedPhases.push({ phase, rows });
    const { accessLog: _omit, ...audit } = receipt;
    runtime.record('EDGE_STOP', { phase, ...audit, requests: rows.length,
      request: statistics(rows.map((r) => Math.round(1000 * r.requestTime))),
      upstream: statistics(rows.flatMap((r) => r.upstreamTime.split(', ').filter((t) => t !== '-').map((t) => Math.round(1000 * Number(t))))) });
  };
  runtime.own(saveEdge);
  await start('active-active', { expired: true });
  const failedExpired = await expectTlsRefusal(front, {}, ['CERT_HAS_EXPIRED']);
  await saveEdge();

  phase = 'ACTIVE_ACTIVE';
  await start('active-active');
  const tls = [];
  for (const tlsVersion of ['TLSv1.2', 'TLSv1.3']) {
    const probe = await probeHttps(front, { method: 'GET', path: '/api/health', tlsVersion });
    invariant(probe.status === 200 && probe.protocol === tlsVersion, 'STRICT_TLS_PROTOCOL');
    tls.push(probe.protocol);
  }
  runtime.record('TLS', { passed: tls, expired: failedExpired,
    wrongSan: await expectTlsRefusal(front, { servername: 'unmatched.invalid' }, ['ERR_TLS_CERT_ALTNAME_INVALID']),
    untrustedCa: await expectTlsRefusal(front, { ca: certs['other.crt'] },
      ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED']) });

  let primaryStopped = false;
  const requests = [];
  const beforeRequest = async () => {
    invariant(!runtime.interrupted(), 'INTERRUPTED');
    await front.verify();
    if (!primaryStopped) await nodes[0].assertOwner();
    await nodes[1].assertOwner();
  };
  async function access(trace) {
    let result;
    await until(async () => {
      const snapshot = await edge.call('access-log');
      const rows = checked(snapshot).filter((r) => r.traceId === trace);
      invariant(rows.length < 2, 'DUPLICATE_TRACE');
      if (rows.length === 1) result = { text: snapshot.accessLog, row: rows[0] };
      return result;
    }, 30_000, 'R08_EDGE_TRACE_MISSING');
    return result;
  }
  async function request(label, path, { step, method = 'GET', jwt, json, form, chunked = false, status = 200, code,
    unknown = false, classification = 'business' } = {}) {
    await beforeRequest();
    const body = form?.body ?? (json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
    const headers = jwt ? { authorization: 'Bearer ' + jwt } : {};
    if (body) {
      headers['content-type'] = form?.type ?? 'application/json';
      if (chunked) headers['transfer-encoding'] = 'chunked';
      else headers['content-length'] = String(body.length);
    } else if (method === 'POST') headers['content-length'] = '0';
    const operation = step ? recovery.begin({ route: 'PROXIED_DUAL', path, step, nodes: identities }) : undefined;
    if (operation) headers['X-D1-Operation-Id'] = operation;
    const reply = await probeHttps(front, { method, path, headers, body, chunked });
    const trace = reply.headers['x-trace-id'];
    invariant(TRACE.test(trace ?? ''), 'RESPONSE_TRACE');
    if (operation) recovery.bindTrace(operation, trace);
    const { value } = reply;
    const data = value?.data;
    if (typeof data?.token === 'string') runtime.secret(data.token);
    if (typeof data?.challengeId === 'string') runtime.secret(data.challengeId);
    invariant(reply.status === status, label + '_STATUS');
    invariant(!code || data?.errorCode === code, label + '_ERROR_CODE');
    if (!unknown && method !== 'HEAD') invariant(value?.code === status, label + '_ENVELOPE');
    if (status >= 400) invariant(!Object.hasOwn(value ?? {}, 'token') && !Object.hasOwn(data ?? {}, 'token'), 'TOKEN_ON_REJECTION');
    if (path.startsWith(SELF) || path.startsWith(FACE)) invariant(reply.headers['cache-control'] === 'no-store', 'NO_STORE_REQUIRED');
    // Assert one immutable upstream attempt for every normal write, before settling its durable marker.
    if (operation && !unknown) {
      const { row } = await access(trace);
      invariant(row.method === 'POST' && row.status === status && UPSTREAMS.includes(row.upstream), 'WRITE_SINGLE_DISPATCH');
      recovery.complete(operation, { status, value });
    }
    const measured = { label, phase, trace, classification, method, status, durationMs: reply.durationMs,
      ...(code ? { publicErrorCode: code } : {}) };
    requests.push(measured);
    runtime.record('HTTPS_PROBE', measured);
    return { ...reply, data, trace, operation };
  }

  const timing = async () => Promise.all(nodes.map((n) => n.timing()));
  const totalSamples = async () => (await timing()).reduce((sum, v) => sum + v.sampleCount, 0);
  const observe = async (options) => {
    const state = await observeR08(db, options);
    assertNoFaceTemplate(state);
    return state;
  };
  const requireChallengeState = async (challenge, expected) => {
    const result = await observe({ challengeId: challenge.challengeId });
    invariant(result.challengeStatus === expected, 'DURABLE_CHALLENGE_STATE');
    return result;
  };
  const checkNoTemplate = (value) => invariant(value?.status === 'NOT_ENROLLED' && value.templateVersion === null,
    'UNEXPECTED_TEMPLATE');
  async function ownerRead(jwt, active = nodes) {
    for (const node of active) {
      await node.proof();
      const result = await direct(node.identity.businessPort, SELF + 'status', { authorization: 'Bearer ' + jwt });
      invariant(result.status === 200 && result.json?.code === 200, 'OWNER_STATE_UNVERIFIED');
      checkNoTemplate(result.json.data);
    }
  }
  async function recover(reply, { jwt, challenge, consumed, knownLimit = false, stoppedNode } = {}) {
    const { text: accessLog, row } = await access(reply.trace);
    invariant(row.status === reply.status && row.method === 'POST', 'RECOVERY_TRACE_STATUS');
    if (!knownLimit && !stoppedNode) {
      const idx = UPSTREAMS.indexOf(row.upstream);
      invariant(idx >= 0, 'RECOVERY_UPSTREAM_UNPROVEN');
      const node = nodes[idx];
      await until(async () => {
        const { headers } = recovery.proofChallenge(reply.operation, node.identity.nodeId);
        const receipt = await node.proof(headers);
        if (receipt.operationState !== 'FINISHED') return false;
        recovery.acceptFinishedProof(reply.operation, node.identity.nodeId, receipt, node.identity.proofKey);
        return true;
      }, 10_000, 'R08_FINISHED_PROOF_UNAVAILABLE');
    }
    await ownerRead(jwt, stoppedNode ? nodes.filter((n) => n !== stoppedNode) : nodes);
    const observed = challenge ? await requireChallengeState(challenge, consumed ? 'CONSUMED' : 'ISSUED') : await observe();
    const evidence = { targetSchema: TARGET_SCHEMA, accessLog, readOnlyStateVerified: true, dbStateVerified: true };
    if (knownLimit) {
      invariant(!reply.value && /^text\/html(?:;|$)/iu.test(reply.headers['content-type'] ?? '') && row.upstream === '-',
        'EDGE_413_NOT_ZERO_DISPATCH');
      recovery.reconcileProxyReject(reply.operation, { ...evidence, status: 413, chunked: false, zeroDispatchVerified: true });
    } else if (stoppedNode) {
      invariant(!reply.value && /^text\/html(?:;|$)/iu.test(reply.headers['content-type'] ?? '') && row.upstream === UPSTREAMS[0]
        && observed.transactions === 0 && await isFree(stoppedNode.identity.businessPort), 'PRIMARY_STOP_UNPROVEN');
      const { instanceId, nodeId, pid } = stoppedNode.identity;
      recovery.reconcile(reply.operation, { ...evidence, activeInnoDbTransactions: observed.transactions,
        stoppedNodes: [{ instanceId, nodeId, pid, processExited: true }] });
    } else recovery.reconcile(reply.operation, evidence);
    invariant(recovery.status() === 'RECONCILED', 'RECOVERY_NOT_COMMITTED');
    runtime.record('RECOVERY', { trace: reply.trace, httpStatus: reply.status, upstream: row.upstream,
      proof: knownLimit ? 'EDGE_ZERO_DISPATCH' : stoppedNode ? 'SINGLE_502_STOPPED_OWNER' : 'SINGLE_SIGNED_FINISHED' });
  }

  const { viewer, admin } = accounts;
  async function login(account, label) {
    const { data } = await request(label, AUTH + 'login', { step: 'D-01', method: 'POST', json: account });
    invariant(data?.user?.username === account.username && data.user.roleCode === (account === admin ? 'SYSTEM_ADMIN' : 'QUERY_VIEWER')
      && data.tokenType === 'Bearer' && typeof data.token === 'string' && data.token.length > 40, 'LOGIN_CONTRACT');
    return data.token;
  }
  async function signout(jwt, label, living = nodes) {
    const before = (await observe()).revocations;
    const reply = await request(label, AUTH + 'logout', { step: 'D-13', method: 'POST', jwt });
    const after = await observe();
    const { row } = await access(reply.trace);
    const idx = UPSTREAMS.indexOf(row.upstream);
    invariant(idx >= 0 && after.revocations === before + 1 && after.latestLogoutInstanceId === identities[idx].nodeId,
      'DURABLE_LOGOUT_OWNER');
    for (const node of living) for (const path of [AUTH + 'me', SELF + 'status', PERSONS]) {
      await node.assertOwner();
      invariant((await direct(node.identity.businessPort, path, { authorization: 'Bearer ' + jwt })).status === 401, 'OLD_JWT_REJECT');
    }
  }
  const seen = new Set();
  function challengeReceipt(data, purpose) {
    const p = data?.capturePolicy;
    invariant(data?.purpose === purpose && /^[A-Za-z0-9_-]{43}$/u.test(data.challengeId) && !seen.has(data.challengeId)
      && ['TURN_LEFT', 'TURN_RIGHT'].includes(data.action) && data.expiresAt > Date.now()
      && p?.maxRequestBytes === LIMIT && p.maxFrameBytes === 204_800 && p.maxWidth >= 320 && p.maxHeight >= 240
      && p.maxFrames === 8, 'CHALLENGE_CONTRACT');
    seen.add(data.challengeId);
    return data;
  }
  const reauth = async (jwt, suffix, account = viewer, status = 200, code) => {
    const r = await request('ENROLL_CHALLENGE_' + suffix, SELF + 'reauth', { step: 'D-03', method: 'POST', jwt, status, code,
      json: { currentPassword: account.password, purpose: 'ENROLL', consentAccepted: true, consentVersion: shared.consentVersion } });
    return status === 200 ? challengeReceipt(r.data, 'ENROLL') : r.data;
  };
  const loginChallenge = async (suffix) => challengeReceipt((await request('LOGIN_CHALLENGE_' + suffix, FACE + 'challenge', {
    step: 'D-07', method: 'POST', json: { username: viewer.username },
  })).data, 'LOGIN');
  const upload = (label, challenge, frames, { publicLogin = false, jwt, status, code, total, chunked, unknown,
    classification } = {}) => request(label, publicLogin ? FACE + 'login' : SELF + 'enroll', {
    method: 'POST', step: publicLogin ? 'D-08' : 'D-04', jwt: publicLogin ? undefined : jwt,
    form: faceForm(challenge.challengeId, frames, { username: publicLogin ? viewer.username : undefined, total }),
    status, code, unknown, chunked, classification,
  });

  const first = await login(viewer, 'VIEWER_PASSWORD');
  const adminJwt = await login(admin, 'ADMIN_PASSWORD');
  const adminStatus = await request('ADMIN_STATE', SELF + 'status', { jwt: adminJwt });
  invariant(adminStatus.data?.roleRestricted === true, 'ADMIN_ROLE_GATE');
  await reauth(adminJwt, 'ADMIN', admin, 403, 'FACE_FORBIDDEN');
  await signout(adminJwt, 'ADMIN_LOGOUT');
  for (const node of nodes) {
    const r = await direct(node.identity.businessPort, AUTH + 'me', { authorization: 'Bearer ' + first });
    invariant(r.status === 200 && r.json?.data?.username === viewer.username, 'SHARED_JWT');
  }
  await ownerRead(first);
  for (const [label, path, status, jwt] of [['ME', AUTH + 'me', 200, first], ['PERSONS', PERSONS, 200, first],
    ['APPROVALS_DENIED', '/api/approvals/pending', 403, first], ['PERSONS_ANONYMOUS', PERSONS, 401]]) {
    await request(label, path, { jwt, status });
  }
  for (const path of ['/_d1/instance', '/_d2/timing-summary', '/internal/v1/health', '/diag/v1/health', '/actuator/health']) {
    const r = await request('PRIVATE_ROUTE', path, { status: 404, unknown: true });
    invariant((await access(r.trace)).row.upstream === '-', 'PRIVATE_ROUTE_DISPATCH');
  }
  const wrong = await request('WRONG_METHOD', FACE + 'login', { status: 405, unknown: true });
  invariant(wrong.headers.allow === 'POST' && (await access(wrong.trace)).row.upstream === '-', 'METHOD_ALLOW');

  for (const publicLogin of [false, true]) for (const frames of [3, 6, 8]) {
    const name = (publicLogin ? 'LOGIN_' : 'ENROLL_') + frames;
    const c = publicLogin ? await loginChallenge(String(frames)) : await reauth(first, String(frames));
    await requireChallengeState(c, 'ISSUED');
    const before = await totalSamples();
    const result = await upload(name + '_NO_FACE', c, frames, { publicLogin, jwt: first, status: 422, code: 'NO_FACE',
      chunked: frames === 6, classification: 'model_no_face' });
    await requireChallengeState(c, 'CONSUMED');
    invariant(await totalSamples() === before + 1 && !result.data?.token, 'REAL_INFERENCE_ONCE');
    // Intentional negative test with a new operation id, only after durable consumption is confirmed.
    if (frames === 3) {
      await upload(name + '_CONSUMED_REPLAY', c, 3, { publicLogin, jwt: first, status: 409, code: 'CHALLENGE_INVALID',
        classification: 'controller_reject' });
      invariant(await totalSamples() === before + 1, 'CHALLENGE_REPLAY_REACHED_INFERENCE');
    }
  }

  const excessive = await reauth(first, 'LIMIT');
  const beforeLimits = await totalSamples();
  await recover(await upload('LENGTH_413', excessive, 3, { jwt: first, status: 413, total: LIMIT + 1,
    unknown: true, classification: 'edge_413' }), { jwt: first, challenge: excessive, knownLimit: true });
  await recover(await upload('CHUNKED_413', excessive, 3, { jwt: first, status: 413, total: LIMIT + 1,
    unknown: true, chunked: true, classification: 'chunked_413' }), { jwt: first, challenge: excessive });
  invariant(await totalSamples() === beforeLimits, 'LIMIT_REACHED_INFERENCE');

  const outage = await reauth(first, 'OUTAGE');
  const beforeOutage = await totalSamples();
  await azure.tunnel.stop();
  const unavailable = await upload('PYTHON_TUNNEL_503', outage, 3, { jwt: first, status: 503, code: 'FACE_SERVICE_UNAVAILABLE',
    unknown: true, classification: 'inference_unavailable' });
  invariant(unavailable.value?.code === 503, 'UNAVAILABLE_ENVELOPE');
  await recover(unavailable, { jwt: first, challenge: outage, consumed: true });
  invariant(await totalSamples() === beforeOutage + 1, 'UNAVAILABLE_SINGLE_ATTEMPT');
  await signout(first, 'OUTAGE_ORIGINAL_LOGOUT');
  const outageJwt = await login(viewer, 'OUTAGE_PASSWORD');
  await ownerRead(outageJwt);
  checkNoTemplate((await request('OUTAGE_IDEMPOTENT_REVOKE', SELF + 'revoke', { step: 'D-11', method: 'POST', jwt: outageJwt,
    json: { currentPassword: viewer.password } })).data);
  await signout(outageJwt, 'OUTAGE_PASSWORD_LOGOUT');
  await azure.tunnel.start();

  const forBackup = await login(viewer, 'BACKUP_SETUP_PASSWORD');
  const observations = [];
  for (const node of nodes) observations.push({ nodeId: node.identity.nodeId, timing: await node.timing(),
    pool: await node.metric('pool'), spills: await node.metric('spills') });
  runtime.record('JAVA_SIGNED_TIMINGS_AND_STORAGE', { nodes: observations, timingBudgetMs: 5000 });
  await saveEdge();
  const active = completedPhases.find((item) => item.phase === 'ACTIVE_ACTIVE').rows;
  invariant(UPSTREAMS.every((peer) => active.some((row) => row.method === 'POST' && row.upstream === peer)), 'DUAL_ACTIVE_NO_SPLIT');

  phase = 'ACTIVE_BACKUP';
  await nodes[0].stop();
  primaryStopped = true;
  invariant(await isFree(identities[0].businessPort) && (await observe()).transactions === 0, 'PRIMARY_NOT_STOPPED');
  await start('active-backup', { primaryDown: true });
  for (const method of ['GET', 'HEAD']) {
    const result = await request('FAILOVER_' + method, '/api/health', { method });
    const { row } = await access(result.trace);
    invariant(row.upstream === UPSTREAMS.join(', ') && row.upstreamStatus === '502, 200', 'READ_FAILOVER');
  }
  const write = await request('PRIMARY_502_NO_REPLAY', SELF + 'reauth', { method: 'POST', step: 'D-03', jwt: forBackup,
    json: { currentPassword: viewer.password, purpose: 'ENROLL', consentAccepted: true, consentVersion: shared.consentVersion },
    status: 502, unknown: true, classification: 'edge_primary_502' });
  await recover(write, { jwt: forBackup, stoppedNode: nodes[0] });
  await saveEdge();
  // The no-retry deployment cannot deliver a logout via a dead primary. Use the independently signed live node,
  // through a separately journaled direct request, only after the proxy 502 marker is reconciled.
  await logoutRemainingNode(nodes[1], recovery, forBackup, observe, runtime);
  const joined = completedPhases.flatMap((p) => p.rows);
  const grouped = Object.fromEntries([...new Set(requests.map((r) => r.classification))].map((name) => {
    const subset = requests.filter((r) => r.classification === name);
    const evidence = subset.map(({ trace }) => joined.find((r) => r.traceId === trace));
    invariant(evidence.every(Boolean), 'HTTPS_ACCESS_TRACE_SET');
    const peers = evidence.map((r) => r.upstream);
    return [name, { client: statistics(subset.map((r) => r.durationMs)),
      nginxRequest: statistics(evidence.map((r) => Math.round(1000 * r.requestTime))),
      nginxUpstream: statistics(evidence.flatMap((r) => r.upstreamTime.split(', ').filter((t) => t !== '-')
        .map((t) => Math.round(1000 * Number(t))))),
      attemptsByPeer: Object.fromEntries(UPSTREAMS.map((peer) => [peer, peers.filter((p) => p.split(', ').includes(peer)).length])) }];
  }));
  runtime.record('STAGE_B_TOTALS', { groups: grouped, recovery: recovery.status(), noFaceTemplates: true });
}

async function logoutRemainingNode(node, recovery, jwt, observe, runtime) {
  await node.proof();
  const before = (await observe()).revocations;
  const op = recovery.begin({ route: 'DIRECT_NODE', path: AUTH + 'logout', step: 'D-13', nodes: [node.identity] });
  const response = await new Promise((ok, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port: node.identity.businessPort, path: AUTH + 'logout', method: 'POST',
      agent: false, headers: { Authorization: `Bearer ${jwt}`, 'X-D1-Operation-Id': op, 'Content-Length': '0' } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => {
        text += chunk;
        if (text.length > 16_384) req.destroy(new Error('DIRECT_LOGOUT_RESPONSE_LIMIT'));
      }).once('error', fail).once('end', () => {
        try { ok({ status: res.statusCode, value: JSON.parse(text) }); } catch { fail(new Error('DIRECT_LOGOUT_PROTOCOL')); }
      });
    });
    req.once('error', fail).setTimeout(5000, () => req.destroy(new Error('DIRECT_LOGOUT_TIMEOUT')));
    req.end();
  });
  invariant(response.status === 200 && response.value?.code === 200, 'BACKUP_DIRECT_LOGOUT');
  const { headers } = recovery.proofChallenge(op, node.identity.nodeId);
  recovery.acceptFinishedProof(op, node.identity.nodeId, await node.proof(headers), node.identity.proofKey);
  const after = await observe();
  invariant(after.revocations === before + 1 && after.latestLogoutInstanceId === node.identity.nodeId
    && (await direct(node.identity.businessPort, AUTH + 'me', { authorization: 'Bearer ' + jwt })).status === 401,
  'BACKUP_DIRECT_DURABLE_LOGOUT');
  recovery.complete(op, response);
  runtime.record('BACKUP_DIRECT_LOGOUT', { status: 200, oldJwtStatus: 401, nodeId: node.identity.nodeId });
}

export async function runAuthorized(stage) {
  const head = await verifiedCheckout(stage);  // No resource or non-repository file before authorization and freeze checks.
  const base = await knownYixun();
  const prior = await readStageA(base);
  await assertPriorProxyReconciled(base);
  if (stage === '--run-stage-b') assertCompletedStageA(prior);
  invariant(await physical(dirname(RUNTIME), 'dir'), 'RUNTIME_PARENT');
  if (!await physical(RUNTIME, 'dir', true)) await mkdir(RUNTIME, { mode: 0o700 });
  await physical(RUNTIME, 'dir');
  const lockPath = join(RUNTIME, 'active-run.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch(() => invariant(false, 'RUN_ALREADY_OWNED'));
  const cleanup = [];
  const report = { head, stage, startedAtUtc: new Date().toISOString(), evidenceLevel: 'E2_LIVE_PENDING', records: [], cleanupErrors: [] };
  let interrupted = false;
  const signals = ['SIGINT', 'SIGTERM'];
  const interrupt = () => { interrupted = true; };
  for (const signal of signals) process.on(signal, interrupt);
  const sentinels = [];
  const runtime = {
    ports: new Set(FROZEN_PORTS), own: (fn) => cleanup.push(fn), sentinels, interrupted: () => interrupted,
    record(label, value) { report.records.push({ label, ...value }); },
    secret(value) { if (typeof value === 'string' && value.length >= 8 && !sentinels.includes(value)) sentinels.push(value); },
  };
  const runId = randomBytes(8).toString('hex');
  report.runId = runId;
  let scratch;
  let recovery;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, runId }));
    await lock.sync();
    // Recheck persistent interlocks after winning the local run lock. Never remove a blocker automatically.
    const lockedBase = await knownYixun();
    await assertPriorProxyReconciled(lockedBase);
    const lockedPrior = await readStageA(lockedBase);
    invariant(lockedPrior?.runId === prior?.runId, 'STAGE_A_MARKER_CHANGED');
    if (stage === '--run-stage-b') assertCompletedStageA(lockedPrior);
    for (const port of runtime.ports) invariant(await isFree(port), 'PORT_BUSY_' + port);
    if (stage === '--run-stage-b') {
      scratch = await mkdtemp(join(RUNTIME, 'scratch-'));
      runtime.own(() => recycleRunChild(RUNTIME, basename(scratch)));
    }
    if (stage === '--init-r08-db') {
      await initR08Schema(runtime);
    } else {
      const cp = stage === '--run-stage-b' ? await classpath(scratch) : null;
      if (stage === '--run-stage-b') {
        recovery = prepareDualRecovery();
        invariant(['EMPTY', 'RECONCILED'].includes(recovery.status()), 'PROXY_RECOVERY_REQUIRED');
      }
      const db = await openR08Database(runtime);
      if (stage === '--run-stage-a') {
        const result = await withMaven(['-o', '-Dstyle.color=never', ...JVM_FLAGS, '-Dtest=FaceR08DualInstanceMySql84IT', 'test'],
          { env: { ...stripRuntimeEnv(), ...db.stageAEnv() }, timeout: 420_000 });
        const summary = [...result.output.matchAll(/Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)/gu)].at(-1);
        const samples = [...result.output.matchAll(/^R08 MySQL ([a-z0-9-]{1,64}) appSessions=(\d+) active=(\d+) innodbTransactions=(\d+) lockWaits=(\d+) globalDeadlocks=(\d+)\r?$/gmu)]
          .map(([, phase, appSessions, active, innodbTransactions, lockWaits, globalDeadlocks]) => ({ phase,
            appSessions: Number(appSessions), active: Number(active), innodbTransactions: Number(innodbTransactions),
            lockWaits: Number(lockWaits), globalDeadlocks: Number(globalDeadlocks) }));
        const observations = result.output.split(/\r?\n/u).filter((line) =>
          /^R08 (?:A2\/MySQL |Hikari |bounded read snapshots:|descriptive login timing )/u.test(line));
        runtime.record('STAGE_A_MAVEN', { exitCode: result.code,
          counts: summary ? { tests: Number(summary[1]), failures: Number(summary[2]), errors: Number(summary[3]), skipped: Number(summary[4]) } : null,
          readOnlyDatabaseSamples: samples, stageAObservations: observations });
        invariant(result.code === 0 && summary?.[1] === '1' && summary.slice(2).every((n) => n === '0'), 'STAGE_A_MATRIX_FAILED');
        const completed = await readStageA(await knownYixun());
        assertCompletedStageA(completed);
        const after = await observeR08(db);
        invariant(completed.runId !== prior?.runId && after.transactions === 0 && after.appSessions === 0 && after.d2.unchanged,
          'STAGE_A_MATRIX_FINAL_STATE');
        runtime.record('STAGE_A_COMPLETION', { marker: completed, database: { transactions: after.transactions, appSessions: after.appSessions },
          poolEvidence: 'BOUNDED_READ_SNAPSHOTS_NOT_FOUR_T2_LOAD' });
      } else await stageB({ db, cp, scratch, recovery, runtime, runId });
    }
    invariant(!interrupted, 'INTERRUPTED');
    report.result = 'PASS';
  } catch (error) {
    report.result = 'FAIL';
    report.failureCode = safeCode(error);
  } finally {
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch (error) { report.cleanupErrors.push(safeCode(error)); }
    }
    for (const port of runtime.ports) {
      try { if (!await isFree(port)) report.cleanupErrors.push('R08A2_PORT_STILL_OPEN_' + port); }
      catch (error) { report.cleanupErrors.push(safeCode(error)); }
    }
    await lock.close();
    // Keep the exclusive run guard if cleanup could not be verified. Reconcile the named resources before recycling it.
    if (!report.cleanupErrors.length) {
      try {
        const safe = await physical(lockPath, 'file');
        const current = JSON.parse(await readFile(lockPath, 'utf8'));
        invariant(safe && current.pid === process.pid && current.runId === runId, 'RUN_LOCK_REPLACED');
        const result = await ps('Add-Type -AssemblyName Microsoft.VisualBasic; ' +
          `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(${psQuote(lockPath)},'OnlyErrorDialogs','SendToRecycleBin')`);
        invariant(result.code === 0 && !await physical(lockPath, 'file', true), 'RUN_LOCK_RELEASE');
      } catch (error) { report.cleanupErrors.push(safeCode(error)); }
    }
    for (const signal of signals) process.removeListener(signal, interrupt);
  }
  if (report.cleanupErrors.length || interrupted) report.result = 'FAIL';
  report.evidenceLevel = report.result === 'PASS' ? 'E2' : 'LIVE_NOT_PASSED';
  report.finishedAtUtc = new Date().toISOString();
  if (recovery) report.recoveryStatus = recovery.status();
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  invariant(!sentinels.some((v) => bytes.includes(v) || bytes.includes(JSON.stringify(v).slice(1, -1)))
    && !/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/u.test(bytes.toString('utf8')), 'SENSITIVE_RECEIPT');
  const file = join(RUNTIME, `${stage.slice(2)}-${runId}.json`);
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ result: report.result, stage, head, receipt: file, sha256: sha256(bytes),
    failureCode: report.failureCode, cleanupErrors: report.cleanupErrors }));
  return report.result === 'PASS' ? 0 : 1;
}
