import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readSync,
  mkdirSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_SCHEMA, UPSTREAMS, validateAccessLog } from './r08-config.mjs';

const WINDOWS = process.platform === 'win32';
const REPO = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
export const RECOVERY_SCHEMA = TARGET_SCHEMA;
export const RECOVERY_DIRECTORY = 'r08-dual-recovery';
export const RECOVERY_NAME = `${RECOVERY_SCHEMA}.json`;
export const FIXTURE_PREFIX = 'yixun-r08-recovery-selftest-';
const MAX_MARKER_BYTES = 4096;
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
const NODE = /^[A-Za-z0-9._-]{1,64}$/u;
const DIGEST = /^[a-f\d]{64}$/u;
const TRACE = /^[a-f\d]{32}$/u;
const BASE64 = /^[A-Za-z0-9_-]{43}$/u;
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const MODES = ['DIRECT_NODE', 'PROXIED_DUAL'];
const FINAL = new Set([200, 400, 401, 403, 409, 410, 413, 422, 429]);
const STEPS = new Map([
  ['/api/auth/login', ['D-01', 'D-13']], ['/api/me/face/reauth', ['D-03', 'D-06']],
  ['/api/me/face/enroll', ['D-04']], ['/api/me/face/template/update', ['D-06']],
  ['/api/auth/face/challenge', ['D-07', 'D-08', 'D-12']], ['/api/auth/face/login', ['D-08', 'D-12']],
  ['/api/me/face/revoke', ['D-11']], ['/api/auth/logout', ['D-13']],
]);
const FIELDS = ['schemaVersion', 'targetSchema', 'status', 'route', 'step', 'path', 'operationId',
  'nodes', 'traceId', 'updatedAtUtc'];
const NODE_FIELDS = ['nodeId', 'instanceId', 'pid', 'configDigest', 'businessPort', 'proofKeyFingerprint'];
const PROOF_FIELDS = ['instanceId', 'pid', 'address', 'port', 'profile', 'configDigest', 'operationState', 'proof'];

const exact = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
const int = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const matches = (expression, value) => typeof value === 'string' && expression.test(value);
const canon = (path) => WINDOWS ? path.toLowerCase() : path;
const allDistinct = (objects, fields) => fields.every((field) => new Set(objects.map((object) => object[field])).size === objects.length);

function requireValue(ok, reason) {
  if (!ok) {
    const code = `R08_RECOVERY_${reason}`;
    throw Object.assign(new Error(code), { code });
  }
}

function publicIdentity(node) {
  requireValue(matches(NODE, node?.nodeId) && matches(UUID, node.instanceId) && int(node.pid, 1)
    && matches(DIGEST, node.configDigest) && int(node.businessPort, 1024, 65535)
    && matches(DIGEST, node.proofKeyFingerprint), 'INVALID_NODE');
  return Object.freeze(Object.fromEntries(NODE_FIELDS.map((field) => [field, node[field]])));
}

function validMarker(value) {
  requireValue(exact(value, FIELDS) && value.schemaVersion === 1 && value.targetSchema === RECOVERY_SCHEMA
    && ['UNKNOWN', 'RECONCILED'].includes(value.status) && MODES.includes(value.route)
    && STEPS.get(value.path)?.includes(value.step) && matches(UUID, value.operationId)
    && (value.traceId === null || (value.route === 'PROXIED_DUAL' && matches(TRACE, value.traceId)))
    && matches(UTC, value.updatedAtUtc) && Number.isFinite(Date.parse(value.updatedAtUtc))
    && new Date(value.updatedAtUtc).toISOString() === value.updatedAtUtc
    && Array.isArray(value.nodes) && value.nodes.length === (value.route === 'DIRECT_NODE' ? 1 : 2)
    && value.nodes.every((node) => exact(node, NODE_FIELDS))
    && allDistinct(value.nodes, ['nodeId', 'instanceId', 'pid', 'businessPort', 'proofKeyFingerprint'])
    && new Set(value.nodes.map((node) => node.configDigest)).size === 1, 'UNSAFE_MARKER');
  return Object.freeze({ ...value, nodes: Object.freeze(value.nodes.map(publicIdentity)) });
}

function parseMarker(bytes) {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = validMarker(JSON.parse(raw));
  requireValue([...raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length === FIELDS.length + value.nodes.length * NODE_FIELDS.length,
    'UNSAFE_MARKER');
  return value;
}

function cleanAbsolute(path) {
  return typeof path === 'string' && isAbsolute(path) && !/[\x00-\x1f\x7f]/u.test(path)
    && (!WINDOWS || (/^[a-z]:[\\/]/iu.test(path) && !/[:<>"|?*]/u.test(path.slice(2))))
    && !path.split(/[\\/]/u).some((part) => part === '..' || part === '.' || (WINDOWS && /[ .]$/u.test(part)))
    && !/[\\/]$/u.test(path);
}

function powerShell(script, extraEnv = {}) {
  // This verifier targets the approved Windows host. Do not resolve a binary via caller-controlled PATH/SystemRoot.
  const host = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const command = Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, 'utf16le').toString('base64');
  const ps = spawnSync(host, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
    env: { ...process.env, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 4096,
  });
  requireValue(!ps.error && ps.status === 0, 'STATE_UNAVAILABLE');
  return ps.stdout.trim();
}

export function fixedRecoveryLocation(knownFolder, localAppData) {
  requireValue(cleanAbsolute(knownFolder) && cleanAbsolute(localAppData)
    && canon(resolve(knownFolder)) === canon(resolve(localAppData)), 'LOCALAPPDATA_MISMATCH');
  return join(knownFolder, 'yixun', RECOVERY_DIRECTORY, RECOVERY_NAME);
}

function assertReparseFree(paths) {
  if (!WINDOWS) return;
  const outcome = powerShell(`
    foreach ($p in (ConvertFrom-Json -InputObject $env:R08_RECOVERY_PATH_CHECK)) {
      if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { 'REPARSE'; exit 0 }
    }
    'OK'`, { R08_RECOVERY_PATH_CHECK: JSON.stringify(paths) });
  requireValue(outcome === 'OK', 'UNSAFE_PATH');
}

function safeFilesystem(fn) {
  try { return fn(); }
  catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('R08_RECOVERY_')) throw error;
    requireValue(false, 'STATE_UNAVAILABLE');
  }
}

function sameStat(a, b) {
  if (!a || !b) return a === b;
  return ['dev', 'ino', 'size', 'nlink', 'ctimeNs', 'mtimeNs'].every((key) => a[key] === b[key]);
}

function checkedFile(path) {
  const stat = lstatSync(path, { bigint: true });
  requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size > 0n
    && stat.size <= BigInt(MAX_MARKER_BYTES) && canon(realpathSync.native(path)) === canon(path), 'UNSAFE_MARKER');
  return stat;
}

function inspect(file, pending = null) {
  return safeFilesystem(() => {
    const directory = dirname(file);
    const toCheck = [];
    for (const root of [REPO, realpathSync.native(REPO)]) {
      const suffix = relative(root, directory);
      requireValue(suffix === '..' || /^\.\.[\\/]/u.test(suffix) || isAbsolute(suffix), 'UNSAFE_PATH');
    }
    for (let path = directory; ; path = dirname(path)) {
      const stat = lstatSync(path);
      requireValue(stat.isDirectory() && !stat.isSymbolicLink() && canon(realpathSync.native(path)) === canon(path), 'UNSAFE_PATH');
      toCheck.push(path);
      if (dirname(path) === path) break;
    }
    const entries = readdirSync(directory).map(canon);
    requireValue(entries.every((entry) => entry === canon(RECOVERY_NAME)
      || (pending !== null && entry === canon(basename(pending)))), 'ALTERNATE_MARKER');
    if (pending !== null) toCheck.push(pending);
    if (!entries.includes(canon(RECOVERY_NAME))) {
      assertReparseFree(toCheck);
      return { marker: null, stat: null };
    }
    const stat = checkedFile(file);
    assertReparseFree([...toCheck, file]);
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      requireValue(sameStat(stat, fstatSync(fd, { bigint: true })), 'UNSAFE_MARKER');
      const bytes = Buffer.alloc(MAX_MARKER_BYTES + 1);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      requireValue(BigInt(length) === stat.size && sameStat(stat, fstatSync(fd, { bigint: true }))
        && sameStat(stat, checkedFile(file)), 'UNSAFE_MARKER');
      return { marker: parseMarker(bytes.subarray(0, length)), stat };
    } finally { closeSync(fd); }
  });
}

function persist(file, previous, next) {
  return safeFilesystem(() => {
    const unchanged = (current) => sameStat(previous.stat, current.stat)
      && JSON.stringify(previous.marker) === JSON.stringify(current.marker);
    requireValue(unchanged(inspect(file)), 'STATE_CHANGED');
    const pending = `${file}.pending`;
    // An interrupted or competing transition leaves a blocking side file. Never unlink it to unlock writes.
    const fd = openSync(pending, 'wx', 0o600);
    let written;
    try {
      writeFileSync(fd, `${JSON.stringify(next)}\n`);
      fsyncSync(fd);
      written = fstatSync(fd, { bigint: true });
    } finally { closeSync(fd); }
    requireValue(unchanged(inspect(file, pending)) && sameStat(written, checkedFile(pending)), 'STATE_CHANGED');
    renameSync(pending, file);
    if (!WINDOWS) {
      const dir = openSync(dirname(file), constants.O_RDONLY);
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
    const saved = inspect(file);
    requireValue(JSON.stringify(saved.marker) === JSON.stringify(next), 'STATE_CHANGED');
    return saved;
  });
}

function atFile(file) {
  let snapshot = inspect(file);
  const state = createStateMachine(snapshot.marker, (marker) => { snapshot = persist(file, snapshot, marker); });
  return state;
}

// This is the sole live entry: no caller-supplied path, and no IO at import time.
export function openDualRecovery() {
  requireValue(arguments.length === 0, 'PATH_OVERRIDE_FORBIDDEN');
  return atFile(liveRecoveryLocation());
}

function liveRecoveryLocation() {
  requireValue(WINDOWS, 'WINDOWS_REQUIRED');
  const known = powerShell("[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('LocalApplicationData')");
  return fixedRecoveryLocation(known, process.env.LOCALAPPDATA);
}

// Only the authorized runner may provision this exact directory before opening the journal.
export function prepareDualRecovery() {
  requireValue(arguments.length === 0, 'PATH_OVERRIDE_FORBIDDEN');
  const file = liveRecoveryLocation();
  safeFilesystem(() => {
    const directory = dirname(file);
    for (const root of [REPO, realpathSync.native(REPO)]) {
      const suffix = relative(root, directory);
      requireValue(suffix === '..' || /^\.\.[\\/]/u.test(suffix) || isAbsolute(suffix), 'UNSAFE_PATH');
    }
    const ensure = (path) => {
      const attrs = lstatSync(path, { throwIfNoEntry: false });
      if (!attrs) return false;
      requireValue(attrs.isDirectory() && !attrs.isSymbolicLink()
        && canon(realpathSync.native(path)) === canon(path), 'UNSAFE_PATH');
      assertReparseFree([path]);
      return true;
    };
    for (let ancestor = dirname(dirname(directory)); ; ancestor = dirname(ancestor)) {
      requireValue(ensure(ancestor), 'UNSAFE_PATH');
      if (dirname(ancestor) === ancestor) break;
    }
    for (const path of [dirname(directory), directory]) {
      if (!ensure(path)) {
        mkdirSync(path, { mode: 0o700 });
        requireValue(ensure(path), 'UNSAFE_PATH');
      }
    }
  });
  return atFile(file);
}

export function openRecoveryFixture(directory) {
  requireValue(cleanAbsolute(directory) && canon(dirname(directory)) === canon(realpathSync.native(tmpdir()))
    && new RegExp(`^${FIXTURE_PREFIX}[A-Za-z0-9]{6}$`, 'u').test(basename(directory)), 'UNSAFE_FIXTURE_PATH');
  return atFile(join(directory, RECOVERY_NAME));
}

function proofValid(node, operationId, nonce, receipt, proofKey) {
  if (!exact(receipt, PROOF_FIELDS) || receipt.instanceId !== node.instanceId || receipt.pid !== node.pid
    || receipt.address !== '127.0.0.1' || receipt.port !== node.businessPort || receipt.profile !== 'ISOLATED_MYSQL'
    || receipt.configDigest !== node.configDigest || receipt.operationState !== 'FINISHED'
    || !matches(DIGEST, receipt.proof) || !matches(BASE64, proofKey)) return false;
  const bytes = Buffer.from(proofKey, 'base64url');
  try {
    if (bytes.toString('base64url') !== proofKey || createHash('sha256').update(bytes).digest('hex') !== node.proofKeyFingerprint) return false;
    const expected = createHmac('sha256', bytes).update(['D2-HARNESS-V1', nonce, node.instanceId, node.pid,
      receipt.address, node.businessPort, receipt.profile, node.configDigest, operationId, 'FINISHED'].join('\n')).digest();
    return timingSafeEqual(expected, Buffer.from(receipt.proof, 'hex'));
  } finally { bytes.fill(0); }
}

// File and fixture use the same transition and proof checks. The memory variant runs no child process or IO.
function createStateMachine(initial, write) {
  let marker = initial;
  let blocked = false;
  let locallyDispatched = false;
  const awaiting = new Map();
  const finished = new Set();
  function save(next) {
    blocked = true;
    const valid = validMarker(next);
    write(valid);
    marker = valid;
    blocked = false;
  }
  function check(operationId) {
    requireValue(!blocked && marker?.status === 'UNKNOWN' && marker.operationId === operationId, 'OPERATION_MISMATCH');
  }
  function settle() {
    save({ ...marker, status: 'RECONCILED', updatedAtUtc: new Date().toISOString() });
    locallyDispatched = false;
    awaiting.clear();
    finished.clear();
  }
  return Object.freeze({
    status: () => blocked ? 'BLOCKED' : marker?.status ?? 'EMPTY',
    snapshot: () => marker,
    begin({ route, path, step, nodes } = {}) {
      requireValue(!blocked && marker?.status !== 'UNKNOWN', 'STATE_UNKNOWN');
      requireValue(MODES.includes(route) && STEPS.get(path)?.includes(step) && Array.isArray(nodes), 'INVALID_OPERATION');
      const operationId = randomUUID();
      const identities = nodes.map((node) => {
        requireValue(matches(BASE64, node?.proofKey), 'INVALID_PROOF_KEY');
        const secret = Buffer.from(node.proofKey, 'base64url');
        try {
          requireValue(secret.toString('base64url') === node.proofKey && secret.some((byte) => byte !== 0), 'INVALID_PROOF_KEY');
          return publicIdentity({ ...node, proofKeyFingerprint: createHash('sha256').update(secret).digest('hex') });
        } finally { secret.fill(0); }
      });
      const next = validMarker({ schemaVersion: 1, targetSchema: RECOVERY_SCHEMA, status: 'UNKNOWN',
        route, step, path, operationId, nodes: identities, traceId: null, updatedAtUtc: new Date().toISOString() });
      save(next);
      locallyDispatched = true;
      return operationId;
    },
    bindTrace(operationId, traceId) {
      check(operationId);
      requireValue(locallyDispatched && marker.route === 'PROXIED_DUAL' && matches(TRACE, traceId)
        && (marker.traceId === null || marker.traceId === traceId), 'INVALID_TRACE');
      if (marker.traceId === null) save({ ...marker, traceId, updatedAtUtc: new Date().toISOString() });
    },
    complete(operationId, { status, value } = {}) {
      check(operationId);
      requireValue(locallyDispatched && FINAL.has(status) && value?.code === status
        && int(value.timestamp, 0) && typeof value.message === 'string', 'INVALID_FINAL_RESPONSE');
      settle();
    },
    proofChallenge(operationId, nodeId) {
      check(operationId);
      const target = marker.nodes.find((candidate) => candidate.nodeId === nodeId);
      requireValue(target, 'INVALID_NODE');
      const nonce = randomBytes(32).toString('base64url');
      awaiting.set(nodeId, nonce);
      return Object.freeze({ target, path: '/_d1/instance', headers: Object.freeze({
        'X-D1-Nonce': nonce, 'X-D1-Operation-Id': operationId,
      }) });
    },
    acceptFinishedProof(operationId, nodeId, receipt, proofKey) {
      check(operationId);
      const nonce = awaiting.get(nodeId);
      awaiting.delete(nodeId);
      const target = marker.nodes.find((candidate) => candidate.nodeId === nodeId);
      requireValue(target && nonce && proofValid(target, operationId, nonce, receipt, proofKey), 'INVALID_PROOF');
      finished.add(nodeId);
    },
    reconcileProxyReject(operationId, evidence) {
      check(operationId);
      requireValue(evidence?.chunked === false, 'CHUNKED_NOT_ZERO_DISPATCH');
      requireValue(marker.route === 'PROXIED_DUAL' && marker.traceId !== null && evidence.status === 413,
        'PROXY_REJECT_UNVERIFIED');
      requireValue(evidence.targetSchema === RECOVERY_SCHEMA && evidence.readOnlyStateVerified === true
        && evidence.dbStateVerified === true && evidence.zeroDispatchVerified === true, 'OBSERVATION_REQUIRED');
      validateAccessLog(evidence.accessLog);
      // Nginx log_format escape=json emits "" for unset $upstream_* variables when no upstream was
      // selected, while non-JSON or normalized forms emit "-". Require all three raw fields to carry
      // the exact same zero-dispatch sentinel with no mixed or populated upstream values.
      const rows = evidence.accessLog.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line))
        .filter((row) => row.traceId === marker.traceId);
      const zeroSentinel = (row) => (row.upstream === '-' || row.upstream === '')
        && row.upstreamStatus === row.upstream && row.upstreamTime === row.upstream;
      requireValue(rows.length === 1 && rows[0].method === 'POST' && rows[0].status === 413
        && zeroSentinel(rows[0]),
      'PROXY_REJECT_UNVERIFIED');
      settle();
    },
    reconcile(operationId, evidence) {
      check(operationId);
      requireValue(evidence?.targetSchema === RECOVERY_SCHEMA && evidence.readOnlyStateVerified === true
        && evidence.dbStateVerified === true, 'OBSERVATION_REQUIRED');
      const verified = marker.nodes.every((node) => finished.has(node.nodeId));
      if (!verified) {
        // Deliberate asymmetry: DIRECT_NODE requires the signed target proof; dual may use the explicit alternatives.
        requireValue(marker.route === 'PROXIED_DUAL', 'FINISHED_PROOF_REQUIRED');
        const stopped = evidence.stoppedNodes;
        const stoppedProof = (node) => evidence.activeInnoDbTransactions === 0 && Array.isArray(stopped)
          && stopped.filter((entry) => entry?.instanceId === node.instanceId && entry.pid === node.pid
            && entry.nodeId === node.nodeId && entry.processExited === true).length === 1;
        let traceMatched = false;
        if (marker.traceId !== null && typeof evidence.accessLog === 'string') {
          const rows = validateAccessLog(evidence.accessLog).filter((row) => row.traceId === marker.traceId);
          if (rows.length === 1 && rows[0].method === 'POST') {
            const match = UPSTREAMS.indexOf(rows[0].upstream);
            if (match >= 0) {
              const target = marker.nodes[match];
              traceMatched = finished.has(target.nodeId) || (rows[0].status === 502
                && rows[0].upstreamStatus === '502' && stoppedProof(target));
            }
          }
        }
        const allExited = Array.isArray(stopped) && stopped.length === 2 && marker.nodes.every(stoppedProof);
        requireValue(traceMatched || allExited, 'DUAL_COMPLETION_UNVERIFIED');
      }
      settle();
    },
  });
}

export function createOfflineRecoveryModel() {
  return createStateMachine(null, () => {});
}
