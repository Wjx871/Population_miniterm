/** Offline rendering and validation for the R07-A3 Linux ingress harness. */
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

const MiB = 1024 ** 2;
export const MIN_AVAILABLE_MEMORY_BYTES = 1536 * MiB;
export const MIN_AVAILABLE_DISK_BYTES = 4 * 1024 ** 3;
export const MAX_CONTAINER_PEAK_MEMORY_BYTES = 576 * MiB;

export const NGINX_IMAGE = 'docker.io/library/nginx@sha256:0616b208d25086f7a903e993626c56193787307fec4423bf7d3ce77194d2b1c5';
export const PYTHON_IMAGE = 'docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285';
export const ACCESS_LOG_KEYS = Object.freeze([
  'time', 'method', 'status', 'requestTime', 'traceId', 'upstream', 'upstreamStatus', 'upstreamTime',
]);

const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER']);
const sensitiveLog = /(?:\b(?:Authorization|Cookie|X-Face-Internal-Token|content-disposition)\s*:|\bBearer\s+\S|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----)/iu;
const dnsLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/iu;
const numericHost = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/iu;

function requireValue(condition, code) {
  if (!condition) throw new Error(code);
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function validPortText(port) {
  return validPort(Number(port)) && String(Number(port)) === port;
}

function isolatedUpstream(value) {
  requireValue(typeof value === 'string' && !/[^a-zA-Z\d.:-]/u.test(value), 'INVALID_LINUX_UPSTREAM');
  const [hostname, port, ...rest] = value.split(':');
  const host = hostname.toLowerCase();
  requireValue(rest.length === 0 && validPortText(port) && host.length <= 253
    && host.split('.').every((label) => dnsLabel.test(label))
    && isIP(host) === 0 && !numericHost.test(host)
    && host !== 'localhost' && !host.endsWith('.localhost')
    && host !== 'host.docker.internal', 'INVALID_LINUX_UPSTREAM');
  return value;
}

export function renderLinuxConfig({
  dual = false,
  workerProcesses = 1,
  httpsPort = 8443,
  upstream1 = 'r07a3-u1:18081',
  upstream2 = 'r07a3-u2:18081',
  control = false,
} = {}) {
  requireValue(typeof dual === 'boolean' && typeof control === 'boolean', 'INVALID_LINUX_CONFIG_MODE');
  requireValue(workerProcesses === 1 || workerProcesses === 2, 'INVALID_LINUX_WORKER_COUNT');
  requireValue(validPort(httpsPort) && httpsPort >= 1024, 'INVALID_LINUX_HTTPS_PORT');
  const replacement = {
    '@@WORKER_PROCESSES@@': String(workerProcesses),
    '@@HTTPS_PORT@@': String(httpsPort),
    '@@UPSTREAM_1@@': isolatedUpstream(upstream1),
    '@@UPSTREAM_2@@': isolatedUpstream(upstream2),
  };
  const template = new URL(`../../../config/nginx/face-auth-https-linux-${dual ? 'dual-' : ''}isolated.conf.template`, import.meta.url);
  let config = readFileSync(template, 'utf8').replace(/@@[A-Z_\d]+@@/gu, (key) => replacement[key] ?? key);
  requireValue(!config.includes('@@'), 'UNRESOLVED_LINUX_TEMPLATE_TOKEN');
  if (control) {
    let count = 0;
    config = config.replace(/client_body_buffer_size 3m;(\r?\n +)proxy_request_buffering off;/gu, (_, newline) => {
      count += 1;
      return `client_body_buffer_size 8k;${newline}proxy_request_buffering on;`;
    });
    requireValue(count === 3, 'LINUX_BUFFER_CONTROL_LOCATIONS');
  }
  return config;
}

export function assertPinnedImage(value) {
  requireValue(value === NGINX_IMAGE || value === PYTHON_IMAGE, 'UNAPPROVED_R07A3_IMAGE');
  return value;
}

export function assertResourceBudget({ availableMemoryBytes, availableDiskBytes } = {}) {
  requireValue(Number.isSafeInteger(availableMemoryBytes) && availableMemoryBytes >= MIN_AVAILABLE_MEMORY_BYTES,
    'INSUFFICIENT_R07A3_AVAILABLE_MEMORY');
  requireValue(Number.isSafeInteger(availableDiskBytes) && availableDiskBytes >= MIN_AVAILABLE_DISK_BYTES,
    'INSUFFICIENT_R07A3_AVAILABLE_DISK');
}

function loggedEndpoint(value) {
  const ipv4 = /^([\d.]+):([1-9]\d{0,4})$/u.exec(value);
  if (ipv4) return isIP(ipv4[1]) === 4 && validPortText(ipv4[2]);
  const ipv6 = /^\[([\da-f:.]+)\]:([1-9]\d{0,4})$/iu.exec(value);
  return Boolean(ipv6 && isIP(ipv6[1]) === 6 && validPortText(ipv6[2]));
}

function validUpstreamLog({ upstream, upstreamStatus, upstreamTime }) {
  if (upstream === '-') return upstreamStatus === '-' && upstreamTime === '-';
  if (![upstream, upstreamStatus, upstreamTime].every((value) => typeof value === 'string')) return false;
  const peers = upstream.split(', ');
  const statuses = upstreamStatus.split(', ');
  const times = upstreamTime.split(', ');
  return peers.length === statuses.length && peers.length === times.length
    && peers.every((peer) => peer === 'face_backend' || loggedEndpoint(peer))
    && statuses.every((status) => /^(?:-|[1-5]\d\d)$/u.test(status))
    && times.every((time) => /^(?:-|\d+\.\d{3})$/u.test(time));
}

export function validateAccessLog(text, sentinels = []) {
  requireValue(typeof text === 'string', 'INVALID_R07A3_ACCESS_LOG');
  requireValue(Array.isArray(sentinels) && sentinels.every((value) => typeof value === 'string' && value.length > 0),
    'INVALID_R07A3_LOG_SENTINELS');
  const containsSensitive = (value) => sensitiveLog.test(value) || sentinels.some((needle) => value.includes(needle));
  requireValue(!containsSensitive(text), 'SENSITIVE_R07A3_ACCESS_LOG');
  return text.split(/\r?\n/u).filter(Boolean).map((line) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // The parser message can repeat part of the offending line.
      throw new Error('INVALID_R07A3_ACCESS_LOG_JSON');
    }
    requireValue(row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).length === ACCESS_LOG_KEYS.length
      && ACCESS_LOG_KEYS.every((key) => Object.hasOwn(row, key))
      && [...line.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length === ACCESS_LOG_KEYS.length,
    'INVALID_R07A3_ACCESS_LOG_SCHEMA');
    requireValue(!Object.values(row).some((value) => typeof value === 'string' && containsSensitive(value)),
      'SENSITIVE_R07A3_ACCESS_LOG');
    for (const name of ['upstream', 'upstreamStatus', 'upstreamTime']) {
      if (row[name] === '') row[name] = '-';
    }
    requireValue(typeof row.time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:[+-]\d\d:\d\d|Z)$/u.test(row.time)
      && allowedMethods.has(row.method)
      && Number.isInteger(row.status) && row.status >= 100 && row.status <= 599
      && Number.isFinite(row.requestTime) && row.requestTime >= 0
      && typeof row.traceId === 'string' && /^[a-f\d]{32}$/u.test(row.traceId)
      && validUpstreamLog(row), 'INVALID_R07A3_ACCESS_LOG_SCHEMA');
    return Object.freeze(row);
  });
}
