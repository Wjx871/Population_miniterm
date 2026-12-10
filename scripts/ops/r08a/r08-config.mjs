/** Pure configuration and evidence guards for R08-A1. No process or network operations. */
import { readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { ACCESS_LOG_KEYS, NGINX_IMAGE, PYTHON_IMAGE } from '../r07a/linux-config.mjs';

export { ACCESS_LOG_KEYS, NGINX_IMAGE, PYTHON_IMAGE };
export const INFERENCE_IMAGE_ID = 'sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d';
export const TARGET_SCHEMA = 'face_d2_app_r08';
export const VERSIONS = Object.freeze({
  modelBundleVersion: 'r02-bundle-v1',
  preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
  policyVersion: 'r02-policy-v1',
});
export const UPSTREAMS = Object.freeze([
  'unix:/run/r08a/upstreams/u1.sock',
  'unix:/run/r08a/upstreams/u2.sock',
]);

const MiB = 1024 ** 2;
export const CONTAINER_MEMORY_MIB = Object.freeze({
  inference: 1536, nginx: 256, observer: 64, optionalBridge: 64,
});
export const MAX_CONTAINER_PEAK_MEMORY_BYTES = Object.values(CONTAINER_MEMORY_MIB)
  .reduce((sum, megabytes) => sum + megabytes, 0) * MiB;
export const MIN_AVAILABLE_MEMORY_BYTES = 2304 * MiB;
export const MIN_AVAILABLE_DISK_BYTES = 4 * 1024 ** 3;

const templatePath = new URL('../../../config/nginx/face-auth-https-linux-r08-dual-isolated.conf.template',
  import.meta.url);
const ADDRESS = '100.105.79.96';
const SSH_FINGERPRINT = 'SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978';
const NODE_ID = /^[A-Za-z0-9._-]{1,64}$/u;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const BASE64_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=?$/u;
const HEX_KEY = /^[\da-f]{64}$/iu;
// Canonical 32-byte Base64URL, as required by the Java HMAC proof.
const PROOF_KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

function requireValue(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function matches(value, pattern) {
  return typeof value === 'string' && !/[\r\n]/u.test(value) && pattern.test(value);
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function renderR08Config(options = {}) {
  requireValue(options && typeof options === 'object' && !Array.isArray(options)
    && Object.keys(options).every((name) => ['mode', 'workerProcesses', 'httpsPort'].includes(name)),
  'INVALID_R08_NGINX_OPTIONS');
  const { mode = 'active-active', workerProcesses = 1, httpsPort = 8443 } = options;
  requireValue(mode === 'active-active' || mode === 'active-backup', 'INVALID_R08_UPSTREAM_MODE');
  requireValue(workerProcesses === 1 || workerProcesses === 2, 'INVALID_R08_WORKER_COUNT');
  requireValue(validPort(httpsPort), 'INVALID_R08_HTTPS_PORT');
  const config = readFileSync(templatePath, 'utf8');
  const tokens = {
    '@@WORKER_PROCESSES@@': String(workerProcesses),
    '@@HTTPS_PORT@@': String(httpsPort),
    ' @@UPSTREAM_2_FLAGS@@': mode === 'active-backup' ? ' backup' : '',
  };
  let rendered = config;
  for (const [token, value] of Object.entries(tokens)) {
    requireValue(rendered.split(token).length === 2, 'INVALID_R08_TEMPLATE_TOKEN');
    rendered = rendered.replace(token, value);
  }
  requireValue(!rendered.includes('@@'), 'INVALID_R08_TEMPLATE_TOKEN');
  return rendered;
}

export function assertPinnedImage(value) {
  requireValue([NGINX_IMAGE, PYTHON_IMAGE, INFERENCE_IMAGE_ID].includes(value), 'UNAPPROVED_R08_IMAGE');
  return value;
}

export function assertResourceBudget({ availableMemoryBytes, availableDiskBytes, swapTotalBytes } = {}) {
  requireValue(Number.isSafeInteger(availableMemoryBytes) && availableMemoryBytes >= MIN_AVAILABLE_MEMORY_BYTES,
    'INSUFFICIENT_R08_AVAILABLE_MEMORY');
  requireValue(Number.isSafeInteger(availableDiskBytes) && availableDiskBytes >= MIN_AVAILABLE_DISK_BYTES,
    'INSUFFICIENT_R08_AVAILABLE_DISK');
  requireValue(swapTotalBytes === 0, 'R08_HOST_SWAP_NOT_ZERO');
  return Object.freeze({
    peakMemoryBytes: MAX_CONTAINER_PEAK_MEMORY_BYTES,
    minimumAvailableMemoryBytes: MIN_AVAILABLE_MEMORY_BYTES,
    minimumAvailableDiskBytes: MIN_AVAILABLE_DISK_BYTES,
    swapTotalBytes,
  });
}

function nonzeroKey(value, allowHex = false) {
  const hex = allowHex && matches(value, HEX_KEY);
  if (!hex && !matches(value, BASE64_KEY)) return false;
  const bytes = Buffer.from(value, hex ? 'hex' : 'base64');
  try {
    return bytes.length === 32 && bytes.some((byte) => byte !== 0);
  } finally {
    bytes.fill(0);
  }
}

function validPreviousKeys(value, activeVersion) {
  if (value === '') return true;
  if (typeof value !== 'string' || value.length > 1024) return false;
  const versions = new Set([activeVersion]);
  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    const version = entry.slice(0, separator);
    if (separator < 1 || !matches(version, IDENTIFIER) || versions.has(version)
      || !nonzeroKey(entry.slice(separator + 1), true)) return false;
    versions.add(version);
  }
  return true;
}

export function assertSharedInstanceConfig(a, b, { maxConcurrentT2 = 4, margin = 4 } = {}) {
  requireValue(Number.isInteger(maxConcurrentT2) && maxConcurrentT2 >= 1 && maxConcurrentT2 <= 16
    && Number.isInteger(margin) && margin >= 1 && margin <= 30, 'INVALID_R08_POOL_BUDGET');
  const requiredPoolSize = 2 * maxConcurrentT2 + margin;
  requireValue(requiredPoolSize <= 32, 'INVALID_R08_POOL_BUDGET');
  const faceAuthSupplied = [a, b].some((node) => node != null && Object.hasOwn(node, 'faceAuthEnabled'));
  const shared = {
    expectedSchema: (v) => v === TARGET_SCHEMA,
    expectedServerUuid: (v) => matches(v, UUID),
    expectedDatadir: (v) => typeof v === 'string' && !/[\x00-\x1f]/u.test(v)
      && (win32.isAbsolute(v) || posix.isAbsolute(v)),
    jwtSecret: (v) => matches(v, /^[!-~]{32,256}$/u) && !v.includes('${')
      && v !== 'local-development-jwt-secret-change-before-production-2026',
    templateKeyVersion: (v) => matches(v, IDENTIFIER),
    templateMasterKey: (v) => nonzeroKey(v, true),
    templatePreviousKeys: (v, node) => validPreviousKeys(v, node.templateKeyVersion),
    rateLimitKey: (v) => nonzeroKey(v),
    consentVersion: (v) => matches(v, IDENTIFIER),
    revocationMode: (v) => v === 'DURABLE_DB_REQUIRED',
    redisEnabled: (v) => v === false,
    ...(faceAuthSupplied ? { faceAuthEnabled: (v) => typeof v === 'boolean' } : {}),
    ...Object.fromEntries(Object.entries(VERSIONS).map(([name, version]) => [name, (v) => v === version])),
  };
  const identities = {
    instanceId: (v) => matches(v, UUID),
    nodeId: (v) => matches(v, NODE_ID),
    proofKey: (v) => matches(v, PROOF_KEY) && v !== 'A'.repeat(43),
    businessPort: validPort,
    pid: (v) => Number.isSafeInteger(v) && v > 0,
  };
  for (const node of [a, b]) {
    requireValue(node && typeof node === 'object' && !Array.isArray(node), 'INVALID_R08_INSTANCE_CONFIG');
    for (const [field, valid] of Object.entries(shared)) {
      requireValue(Object.hasOwn(node, field) && valid(node[field], node), 'INVALID_R08_SHARED_CONFIG');
    }
    for (const [field, valid] of Object.entries(identities)) {
      requireValue(Object.hasOwn(node, field) && valid(node[field]), 'INVALID_R08_INSTANCE_IDENTITY');
    }
    requireValue(Object.hasOwn(node, 'hikariMaxPoolSize') && Number.isInteger(node.hikariMaxPoolSize)
      && node.hikariMaxPoolSize >= Math.max(6, requiredPoolSize) && node.hikariMaxPoolSize <= 32,
    'INSUFFICIENT_R08_POOL_CAPACITY');
  }
  requireValue(Object.keys(shared).every((name) => a[name] === b[name]), 'R08_SHARED_CONFIG_MISMATCH');
  requireValue(Object.keys(identities).every((name) => {
    if (name === 'instanceId') return a.instanceId.toLowerCase() !== b.instanceId.toLowerCase();
    return a[name] !== b[name];
  }), 'DUPLICATE_R08_INSTANCE_IDENTITY');
  return Object.freeze({
    schema: TARGET_SCHEMA,
    versions: VERSIONS,
    revocationMode: 'DURABLE_DB_REQUIRED',
    redisEnabled: false,
    ...(faceAuthSupplied ? { faceAuthEnabled: a.faceAuthEnabled } : {}),
    requiredPoolSize,
    nodes: Object.freeze([a, b].map(({ instanceId, nodeId, businessPort, pid, hikariMaxPoolSize }) =>
      Object.freeze({ instanceId, nodeId, businessPort, pid, hikariMaxPoolSize }))),
  });
}

const LOG_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER']);
const LOG_PEERS = new Set([...UPSTREAMS, 'face_backend']);
const sensitiveLog = /(?:\b(?:authorization|cookie|set-cookie|x-face-internal-token|content-disposition)\s*:|\bbearer\s+\S|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----)/iu;

function validUpstreamLog({ upstream, upstreamStatus, upstreamTime }) {
  if ([upstream, upstreamStatus, upstreamTime].some((value) => typeof value !== 'string')) return false;
  if (upstream === '-') return upstreamStatus === '-' && upstreamTime === '-';
  const peers = upstream.split(', ');
  const statuses = upstreamStatus.split(', ');
  const times = upstreamTime.split(', ');
  return peers.length <= 2 && peers.length === statuses.length && peers.length === times.length
    && peers.every((peer) => LOG_PEERS.has(peer))
    && statuses.every((status) => /^(?:-|[1-5]\d\d)$/u.test(status))
    && times.every((time) => /^(?:-|\d+\.\d{3})$/u.test(time));
}

export function validateAccessLog(text, sentinels = []) {
  requireValue(typeof text === 'string', 'INVALID_R08_ACCESS_LOG');
  requireValue(Array.isArray(sentinels) && sentinels.every((v) => typeof v === 'string' && v.length > 0),
    'INVALID_R08_LOG_SENTINELS');
  const containsSensitive = (value) => sensitiveLog.test(value) || sentinels.some((needle) => value.includes(needle));
  requireValue(!containsSensitive(text), 'SENSITIVE_R08_ACCESS_LOG');
  return text.split(/\r?\n/u).filter(Boolean).map((line) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // A JSON parse error may echo an untrusted log line.
      throw new Error('INVALID_R08_ACCESS_LOG_JSON');
    }
    requireValue(row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).length === ACCESS_LOG_KEYS.length
      && ACCESS_LOG_KEYS.every((key) => Object.hasOwn(row, key))
      && [...line.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length === ACCESS_LOG_KEYS.length,
    'INVALID_R08_ACCESS_LOG_SCHEMA');
    requireValue(!Object.values(row).some((value) => typeof value === 'string' && containsSensitive(value)),
      'SENSITIVE_R08_ACCESS_LOG');
    for (const name of ['upstream', 'upstreamStatus', 'upstreamTime']) {
      if (row[name] === '') row[name] = '-';
    }
    requireValue(matches(row.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:[+-]\d\d:\d\d|Z)$/u)
      && LOG_METHODS.has(row.method)
      && Number.isInteger(row.status) && row.status >= 100 && row.status <= 599
      && Number.isFinite(row.requestTime) && row.requestTime >= 0
      && matches(row.traceId, /^[a-f\d]{32}$/u) && validUpstreamLog(row),
    'INVALID_R08_ACCESS_LOG_SCHEMA');
    return Object.freeze(row);
  });
}

export function describeTransport(options = {}) {
  requireValue(options && typeof options === 'object' && !Array.isArray(options)
    && Object.keys(options).every((name) =>
      ['scheme', 'runId', 'javaAPort', 'javaBPort', 'streamLocalUnsupported'].includes(name)),
  'INVALID_R08_TRANSPORT_OPTIONS');
  const { scheme = 'A', runId, javaAPort, javaBPort, streamLocalUnsupported = false } = options;
  requireValue(scheme === 'A' || scheme === 'B', 'INVALID_R08_TRANSPORT_SCHEME');
  requireValue(matches(runId, /^[a-f\d]{16}$/u), 'INVALID_R08_RUN_ID');
  requireValue(validPort(javaAPort) && validPort(javaBPort) && javaAPort !== javaBPort,
    'INVALID_R08_JAVA_PORTS');
  requireValue(typeof streamLocalUnsupported === 'boolean'
    && streamLocalUnsupported === (scheme === 'B'), 'R08_STREAMLOCAL_PREFLIGHT_REQUIRED');

  const socketDir = `/tmp/yixun-r08a-${runId}/upstreams`;
  const socketPaths = [`${socketDir}/u1.sock`, `${socketDir}/u2.sock`];
  const relayTcpPorts = scheme === 'B' ? [18181, 18182] : [];
  const ports = [javaAPort, javaBPort];
  const forwards = ports.flatMap((port, i) => ['-R',
    `${scheme === 'A' ? socketPaths[i] : `127.0.0.1:${relayTcpPorts[i]}`}:127.0.0.1:${port}`]);
  return Object.freeze({
    scheme, address: ADDRESS, target: `azureuser@${ADDRESS}`,
    approvedSshHelper: 'scripts/windows/get-walker-azure-ssh.ps1',
    hostKeyFingerprint: SSH_FINGERPRINT,
    requiredSshOptions: Object.freeze(['StrictHostKeyChecking=yes', 'HostKeyAlgorithms=ssh-ed25519',
      'BatchMode=yes', 'IdentitiesOnly=yes', 'UpdateHostKeys=no']),
    publicFallback: false,
    sshArgs: Object.freeze(['-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3', ...forwards]),
    socketDir,
    directoriesMode: '0700',
    expectedUnixSockets: Object.freeze(socketPaths),
    nginxSocketMount: Object.freeze({ source: socketDir, target: '/run/r08a/upstreams', readOnly: true }),
    hostNetworking: false,
    hostGateway: false,
    bridge: scheme === 'A' ? null : Object.freeze({
      addresses: Object.freeze(relayTcpPorts.map((port) => `127.0.0.1:${port}`)),
      sockets: Object.freeze([...socketPaths]),
      unprivileged: true,
      persistentBuffering: false,
    }),
  });
}
