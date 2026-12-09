import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WINDOWS = process.platform === 'win32';
const MODULE = fileURLToPath(import.meta.url);
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const NAME = 'face_d2_app.json';
const PROFILE = 'ISOLATED_MYSQL';
const LIMIT = 1024;
const ID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
const DIGEST = /^[a-f\d]{64}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MARKER_KEYS = ['schemaVersion', 'profile', 'status', 'instanceId', 'pid', 'configDigest', 'step', 'path', 'updatedAtUtc'];
// Keep these POST aliases and step pairs identical to the D2 Bridge recovery schema.
const STEPS = new Map([
  ['auth/login', ['D-01', 'D-13']], ['auth/logout', ['D-13']], ['face/reauth', ['D-03', 'D-06']],
  ['face/enroll', ['D-04']], ['face/template/update', ['D-06']], ['face/revoke', ['D-11']],
  ['face/challenge', ['D-07', 'D-08', 'D-12']], ['face/login', ['D-08', 'D-12']],
]);
const PUBLIC_PATHS = new Map([...STEPS.keys()].map((alias) => [
  `/api/${alias.startsWith('auth/') ? alias : `${['face/challenge', 'face/login'].includes(alias) ? 'auth' : 'me'}/${alias}`}`,
  alias,
]));
const UPLOADS = new Set(['face/enroll', 'face/template/update', 'face/login']);
const FINAL_STATUS = new Set([200, 400, 401, 403, 409, 410, 413, 422, 429]);
const canon = (path) => WINDOWS ? path.toLowerCase() : path;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(reason) {
  const code = `R07A_RECOVERY_${reason}`;
  throw Object.assign(new Error(code), { code });
}

function protectedFs(action) {
  try { return action(); }
  catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('R07A_RECOVERY_')) throw error;
    fail('STATE_UNAVAILABLE');
  }
}

function canUseIdentity(identity) {
  return record(identity) && typeof identity.instanceId === 'string' && ID.test(identity.instanceId)
    && natural(identity.pid) && identity.pid > 0 && typeof identity.configDigest === 'string'
    && DIGEST.test(identity.configDigest) && (identity.profile === undefined || identity.profile === PROFILE);
}

function parseMarker(bytes) {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(raw);
  if (!record(value) || Object.keys(value).length !== MARKER_KEYS.length
    || !MARKER_KEYS.every((key) => Object.hasOwn(value, key))
    // Marker values are scalars with no quotes. Count keys as written, including duplicates JSON.parse discards.
    || [...raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length !== MARKER_KEYS.length
    || value.schemaVersion !== 1 || value.profile !== PROFILE || !['UNKNOWN', 'RECONCILED'].includes(value.status)
    || !canUseIdentity(value) || !STEPS.get(value.path)?.includes(value.step) || typeof value.updatedAtUtc !== 'string'
    || !DATE.test(value.updatedAtUtc) || new Date(value.updatedAtUtc).toISOString() !== value.updatedAtUtc) fail('UNSAFE_MARKER');
  return Object.freeze(Object.fromEntries(MARKER_KEYS.map((key) => [key, value[key]])));
}

function windowsPowerShell(script, input = {}) {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, 'utf16le').toString('base64');
  const child = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, ...input }, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 4096,
  });
  if (child.error || child.status !== 0) fail('STATE_UNAVAILABLE');
  return child.stdout.trim();
}

function cleanAbsolute(path) {
  return typeof path === 'string' && isAbsolute(path) && !/[\x00-\x1f\x7f]/u.test(path)
    && (!WINDOWS || (/^[a-z]:[\\/]/iu.test(path) && !/[:<>"|?*]/u.test(path.slice(2))))
    && !path.split(/[\\/]/u).some((part) => part === '.' || part === '..' || (WINDOWS && /[ .]$/u.test(part)))
    && !/[\\/]$/u.test(path);
}

function fixedPath() {
  if (!WINDOWS) fail('WINDOWS_REQUIRED');
  // The Windows known folder is independent of process.env.LOCALAPPDATA. Reject a redirected env value.
  const known = windowsPowerShell("[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('LocalApplicationData')");
  const local = process.env.LOCALAPPDATA;
  if (!cleanAbsolute(known) || !cleanAbsolute(local) || canon(resolve(local)) !== canon(resolve(known))) fail('FIXED_PATH_REQUIRED');
  return join(known, 'yixun', 'd2-business-recovery', NAME);
}

function checkReparse(paths) {
  if (!WINDOWS) return;
  // Node lstat identifies junctions/symlinks but does not expose arbitrary Windows reparse attributes.
  const outcome = windowsPowerShell(`
    foreach ($p in (ConvertFrom-Json -InputObject $env:YIXUN_R07A_RECOVERY_CHECK_PATHS)) {
      if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { 'REPARSE'; exit 0 }
    }
    'OK'`, { YIXUN_R07A_RECOVERY_CHECK_PATHS: JSON.stringify(paths) });
  if (outcome !== 'OK') fail('UNSAFE_PATH');
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.nlink === right.nlink
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function checkedFile(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(LIMIT)
    || canon(realpathSync.native(path)) !== canon(path)) fail('UNSAFE_MARKER');
  return stat;
}

function checkedDirectory(directory) {
  for (const parent of [REPO, realpathSync.native(REPO)]) {
    const suffix = relative(parent, directory);
    if (!suffix || (suffix !== '..' && !/^\.\.[\\/]/u.test(suffix) && !isAbsolute(suffix))) fail('UNSAFE_PATH');
  }
  const paths = [];
  for (let path = directory; ; path = dirname(path)) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || canon(realpathSync.native(path)) !== canon(path)) fail('UNSAFE_PATH');
    paths.push(path);
    if (dirname(path) === path) return paths;
  }
}

function inspect(file, pending) {
  return protectedFs(() => {
    const directory = dirname(file);
    const paths = checkedDirectory(directory);
    for (const entry of readdirSync(directory)) {
      const name = canon(entry);
      if (pending && name === canon(basename(pending))) continue;
      if (name.startsWith(canon(`${NAME}.login-`)) || name.startsWith(canon(`${NAME}.pending`))
        || /^\.d2-recovery-.*\.tmp$/iu.test(name)) fail('ALTERNATE_MARKER');
    }
    const prior = checkedFile(file);
    checkReparse([...paths, file, ...(pending ? [pending] : [])]);
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !sameFile(prior, opened)) fail('UNSAFE_MARKER');
      const bytes = Buffer.alloc(LIMIT + 1);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      if (BigInt(length) !== prior.size || !sameFile(prior, fstatSync(fd, { bigint: true }))
        || !sameFile(prior, checkedFile(file))) fail('UNSAFE_MARKER');
      return { marker: parseMarker(bytes.subarray(0, length)), stat: prior };
    } finally { closeSync(fd); }
  });
}

function requireClean(file) {
  const inspected = inspect(file);
  if (inspected.marker.status !== 'RECONCILED') fail('STATE_UNKNOWN');
  return inspected;
}

function requireUnchanged(previous, current) {
  if (!sameFile(previous.stat, current.stat) || JSON.stringify(previous.marker) !== JSON.stringify(current.marker)) {
    fail('STATE_CHANGED');
  }
}

function persist(file, previous, marker) {
  return protectedFs(() => {
    requireUnchanged(previous, inspect(file));
    const pending = `${file}.pending`;
    // The exclusive pending file serializes writers until rename publishes the next state. A write/rename
    // failure leaves it in place so startup cannot mistake an interrupted transition for a clean state.
    const fd = openSync(pending, 'wx', 0o600);
    let written;
    try {
      writeFileSync(fd, `${JSON.stringify(marker)}\n`);
      fsyncSync(fd);
      written = fstatSync(fd, { bigint: true });
    } finally { closeSync(fd); }
    requireUnchanged(previous, inspect(file, pending));
    if (!sameFile(written, checkedFile(pending))) fail('UNSAFE_MARKER');
    renameSync(pending, file);
    if (!WINDOWS) {
      const directory = openSync(dirname(file), constants.O_RDONLY);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    const saved = inspect(file);
    if (JSON.stringify(saved.marker) !== JSON.stringify(marker)) fail('STATE_CHANGED');
    return saved;
  });
}

function openAt(file) {
  let previous = requireClean(file);
  let current = null;
  let blocked = false;

  function update(marker) {
    // If any persistence step throws, this guard cannot authorize another operation.
    blocked = true;
    previous = persist(file, previous, marker);
    blocked = false;
  }

  function requireOperation(operationId) {
    if (blocked || current === null || operationId !== current || previous.marker.status !== 'UNKNOWN') fail('OPERATION_MISMATCH');
  }

  function setReconciled() {
    update({ ...previous.marker, status: 'RECONCILED', updatedAtUtc: new Date().toISOString() });
    current = null;
  }

  return Object.freeze({
    status: () => blocked ? 'BLOCKED' : previous.marker.status,

    begin({ step, path, identity } = {}) {
      if (blocked || current !== null || previous.marker.status !== 'RECONCILED') fail('STATE_UNKNOWN');
      const alias = PUBLIC_PATHS.get(path) ?? path;
      if (!canUseIdentity(identity) || !STEPS.get(alias)?.includes(step)) fail('INVALID_OPERATION');
      const operationId = randomUUID();
      update({ schemaVersion: 1, profile: PROFILE, status: 'UNKNOWN', instanceId: identity.instanceId, pid: identity.pid,
        configDigest: identity.configDigest, step, path: alias, updatedAtUtc: new Date().toISOString() });
      current = operationId;
      return operationId;
    },

    complete(operationId, { status, value } = {}) {
      requireOperation(operationId);
      if (!FINAL_STATUS.has(status) || !record(value) || value.code !== status || !natural(value.timestamp)
        || typeof value.message !== 'string') fail('INVALID_FINAL_EVIDENCE');
      setReconciled();
    },

    completeEdgeReject(operationId, { status, contentType, requestBytes, upstreamStatus } = {}) {
      requireOperation(operationId);
      // Only the matched Nginx access-log entry can establish that this HTML 413 did not reach Java.
      if (!UPLOADS.has(previous.marker.path) || status !== 413 || requestBytes !== (3 * 1024 * 1024) + 1
        || upstreamStatus !== '-' || typeof contentType !== 'string' || !/^text\/html(?:\s*;|$)/iu.test(contentType)) {
        fail('INVALID_FINAL_EVIDENCE');
      }
      setReconciled();
    },

    reconcile(operationId, evidence) {
      requireOperation(operationId);
      const { instanceId, pid, configDigest } = previous.marker;
      // The caller must verify the signature and both read-only observations before supplying this evidence.
      if (!record(evidence) || evidence.instanceId !== instanceId || evidence.pid !== pid || evidence.configDigest !== configDigest
        || evidence.operationId !== operationId || evidence.operationState !== 'FINISHED'
        || evidence.dbStateVerified !== true || evidence.readOnlyStateVerified !== true) fail('INVALID_FINAL_EVIDENCE');
      setReconciled();
    },
  });
}

export function preflightRecovery() {
  if (arguments.length !== 0) fail('PATH_OVERRIDE_FORBIDDEN');
  return requireClean(fixedPath()).marker;
}

export function openRecovery() {
  if (arguments.length !== 0) fail('PATH_OVERRIDE_FORBIDDEN');
  return openAt(fixedPath());
}

const FIXTURE_PREFIX = 'yixun-r07a-recovery-selftest-';
const FIXTURE_PATH_ENV = 'YIXUN_R07A_RECOVERY_SELFTEST_PATH';

function fixturePath() {
  const root = process.env[FIXTURE_PATH_ENV];
  if (!cleanAbsolute(root) || canon(dirname(root)) !== canon(realpathSync.native(tmpdir()))
    || !basename(root).startsWith(FIXTURE_PREFIX)) fail('UNSAFE_FIXTURE');
  return root;
}

function runSelfTest() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), FIXTURE_PREFIX));
  const identity = { instanceId: randomUUID(), pid: process.pid, configDigest: 'a'.repeat(64) };
  const seed = { schemaVersion: 1, profile: PROFILE, status: 'RECONCILED', ...identity, step: 'D-13', path: 'auth/logout',
    updatedAtUtc: new Date().toISOString() };
  function seedMarker(dir, raw = JSON.stringify(seed)) {
    const directory = join(root, dir);
    mkdirSync(directory);
    const file = join(directory, NAME);
    writeFileSync(file, raw, { flag: 'wx', mode: 0o600 });
    return file;
  }
  try {
    const file = seedMarker('main');
    const store = openAt(file);
    const other = openAt(file);
    const login = { path: '/api/auth/login', step: 'D-01', identity };
    assert.throws(() => openRecovery(file), /PATH_OVERRIDE_FORBIDDEN/u);
    assert.throws(() => preflightRecovery(file), /PATH_OVERRIDE_FORBIDDEN/u);
    assert.throws(() => store.begin({ ...login, step: 'D-04' }), /INVALID_OPERATION/u);
    const first = store.begin(login);
    assert.match(first, ID);
    assert.equal(inspect(file).marker.status, 'UNKNOWN');
    assert.throws(() => other.begin(login), /STATE_CHANGED/u);
    assert.throws(() => store.begin(login), /STATE_UNKNOWN/u);
    const child = spawnSync(process.execPath, [MODULE, '--self-test-child'], {
      env: { ...process.env, [FIXTURE_PATH_ENV]: root, ...(WINDOWS ? { LOCALAPPDATA: root } : {}) },
      encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.throws(() => store.complete(first, { status: 503, value: { code: 503, timestamp: 0, message: '' } }), /INVALID_FINAL_EVIDENCE/u);
    const evidence = { ...identity, operationId: first, operationState: 'FINISHED', dbStateVerified: true, readOnlyStateVerified: true };
    for (const change of [{ operationId: randomUUID() }, { instanceId: randomUUID() }, { operationState: 'IN_FLIGHT' },
      { dbStateVerified: false }, { readOnlyStateVerified: false }]) {
      assert.throws(() => store.reconcile(first, { ...evidence, ...change }), /INVALID_FINAL_EVIDENCE/u);
    }
    assert.equal(inspect(file).marker.status, 'UNKNOWN');
    store.reconcile(first, evidence);
    assert.equal(inspect(file).marker.status, 'RECONCILED');

    const second = store.begin({ ...login, path: '/api/me/face/enroll', step: 'D-04' });
    assert.notEqual(second, first);
    const rejected = { status: 413, contentType: 'text/html; charset=UTF-8', requestBytes: 3145729, upstreamStatus: '-' };
    assert.throws(() => store.completeEdgeReject(second, { ...rejected, upstreamStatus: '413' }), /INVALID_FINAL_EVIDENCE/u);
    store.completeEdgeReject(second, rejected);
    const third = store.begin(login);
    assert.notEqual(third, second);
    assert.throws(() => store.complete(first, { status: 200, value: { code: 200, timestamp: 0, message: '' } }), /OPERATION_MISMATCH/u);
    assert.throws(() => store.complete(third, { status: 200, value: { code: 400, timestamp: 0, message: '' } }), /INVALID_FINAL_EVIDENCE/u);
    store.complete(third, { status: 422, value: { code: 422, timestamp: 0, message: '' } });
    assert.equal(inspect(file).marker.status, 'RECONCILED');

    const previousDuplicates = JSON.stringify(seed).replace('"schemaVersion":1', '"schemaVersion":0,"schemaVersion":1');
    assert.throws(() => openAt(seedMarker('duplicate', previousDuplicates)), /UNSAFE_MARKER/u);
    assert.throws(() => openAt(seedMarker('invalid-step', JSON.stringify({ ...seed, step: 'D-04' }))), /UNSAFE_MARKER/u);
    assert.throws(() => openAt(seedMarker('extra-key', JSON.stringify({ ...seed, extra: false }))), /UNSAFE_MARKER/u);
    for (const suffix of ['.login-invalid', '.pending']) {
      const alternative = seedMarker(suffix.slice(1));
      writeFileSync(`${alternative}${suffix}`, '', { flag: 'wx' });
      assert.throws(() => openAt(alternative), /ALTERNATE_MARKER/u);
    }
    const hardLinked = seedMarker('hard-link');
    linkSync(hardLinked, join(dirname(hardLinked), 'other-link'));
    assert.throws(() => openAt(hardLinked), /UNSAFE_MARKER/u);
    const linkedDirectory = join(root, 'junction');
    symlinkSync(dirname(file), linkedDirectory, WINDOWS ? 'junction' : 'dir');
    assert.throws(() => openAt(join(linkedDirectory, NAME)), /UNSAFE_PATH/u);
    process.stdout.write('PASS R07-A2 recovery self-test (offline fixture; no real marker writes)\n');
  } finally {
    if (WINDOWS) {
      if (canon(dirname(root)) !== canon(realpathSync.native(tmpdir())) || !basename(root).startsWith(FIXTURE_PREFIX)
        || canon(realpathSync.native(root)) !== canon(root)) fail('UNSAFE_FIXTURE');
      // Recycle this run's fixture directory only. Leave it in place if the recycle operation is unavailable.
      windowsPowerShell(`Add-Type -AssemblyName Microsoft.VisualBasic;
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:${FIXTURE_PATH_ENV}, 'OnlyErrorDialogs', 'SendToRecycleBin')`,
      { [FIXTURE_PATH_ENV]: root });
    }
  }
}

if (process.argv[1] && canon(resolve(process.argv[1])) === canon(MODULE)) {
  if (process.argv.length !== 3) fail('FIXTURE_MODE_REQUIRED');
  if (process.argv[2] === '--self-test') runSelfTest();
  else if (process.argv[2] === '--self-test-child') {
    assert.throws(() => openAt(join(fixturePath(), 'main', NAME)), /STATE_UNKNOWN/u);
    if (WINDOWS) assert.throws(() => openRecovery(), /FIXED_PATH_REQUIRED/u);
  } else fail('FIXTURE_MODE_REQUIRED');
}
