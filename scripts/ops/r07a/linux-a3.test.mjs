import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_LOG_KEYS, assertPinnedImage, assertResourceBudget, MAX_CONTAINER_PEAK_MEMORY_BYTES,
  MIN_AVAILABLE_DISK_BYTES, MIN_AVAILABLE_MEMORY_BYTES, NGINX_IMAGE, PYTHON_IMAGE,
  renderLinuxConfig, validateAccessLog,
} from './linux-config.mjs';
import { buildMultipart, issueCertificates, recycleRunChild, RUNTIME_ROOT, run, sha256 } from './linux-ssh-harness.mjs';
import { assertWritableLayer, cleanupFailureCode, probeChunkedOverlimit } from '../verify-r07a3-linux-ingress.mjs';

const root = new URL('../../../', import.meta.url);
const cli = fileURLToPath(new URL('scripts/ops/verify-r07a3-linux-ingress.mjs', root));
const routes = ['/api/me/face/status', '/api/me/face/reauth', '/api/me/face/enroll',
  '/api/me/face/template/update', '/api/me/face/revoke', '/api/auth/face/challenge', '/api/auth/face/login'];
const uploads = new Set(['/api/me/face/enroll', '/api/me/face/template/update', '/api/auth/face/login']);
const normalize = (config) => config.replaceAll('\r\n', '\n').replace(/^[ \t]*#.*\n/gmu, '');
const routeBlocks = (config) => new Map([...config.replaceAll('\r\n', '\n')
  .matchAll(/^ {8}location = (\/api\/[^ ]+) \{([\s\S]*?)^ {8}\}/gmu)].map(([, path, block]) => [path, block]));

for (const dual of [false, true]) {
  const label = dual ? 'dual' : 'single';
  test(label + ' Linux routes and proxy directives match the accepted A1 variant', async () => {
    const a1Name = 'config/nginx/face-auth-https-' + (dual ? 'dual-' : '') + 'isolated.conf.template';
    const a1 = await readFile(new URL(a1Name, root), 'utf8');
    const config = renderLinuxConfig({ dual });

    assert.match(config, /^pid \/run\/r07a3\/runtime\/nginx\.pid;/mu);
    assert.match(config, /^error_log \/run\/r07a3\/logs\/error\.log emerg;/mu);
    assert.match(config, /access_log \/run\/r07a3\/logs\/access\.log isolated;/u);
    assert.match(config, /ssl_certificate \/etc\/r07a3\/tls\/server\.crt;/u);
    assert.match(config, /ssl_certificate_key \/etc\/r07a3\/tls\/server\.key;/u);
    for (const module of ['client', 'proxy', 'fastcgi', 'uwsgi', 'scgi']) {
      assert(config.includes('_temp_path /run/r07a3/temp/' + module + ';'));
    }
    assert.match(config, /listen 0\.0\.0\.0:8443 ssl;/u);
    assert.match(config, /server r07a3-u1:18081 max_fails=0;/u);
    assert.equal(config.includes('server r07a3-u2:18081 max_fails=0 backup;'), dual);

    // Replace only OS-specific directives. Everything else, including fallback
    // matches and inherited defaults, must compare equal to the accepted template.
    const a1Layout = config
      .replace('pid /run/r07a3/runtime/nginx.pid;', 'pid nginx.pid;')
      .replaceAll('/run/r07a3/logs/', 'logs/')
      .replaceAll('/run/r07a3/temp/', 'temp/')
      .replaceAll('/etc/r07a3/tls/', 'tls/')
      .replace('listen 0.0.0.0:8443 ssl;', 'listen 127.0.0.1:@@HTTPS_PORT@@ ssl;')
      .replace('server_name localhost;', 'server_name localhost 127.0.0.1;')
      .replace('r07a3-u1:18081', '127.0.0.1:@@UPSTREAM_1_PORT@@')
      .replace('r07a3-u2:18081', '127.0.0.1:@@UPSTREAM_2_PORT@@');
    assert.equal(normalize(a1Layout), normalize(a1).trimEnd() + '\n');

    const blocks = routeBlocks(config);
    assert.deepEqual([...blocks.keys()], routes);
    assert.match(blocks.get(routes[0]), /set \$face_allow "GET, HEAD";/u);
    for (const [path, block] of blocks) {
      assert.ok(block.includes('proxy_pass http://face_backend' + path + ';'));
      assert.equal(block.includes('client_max_body_size 3m;'), uploads.has(path));
    }
  });

  test(label + ' buffering control differs only in the three upload blocks', () => {
    const normal = renderLinuxConfig({ dual, workerProcesses: 2 });
    const control = renderLinuxConfig({ dual, workerProcesses: 2, control: true });
    const normalLines = normal.split(/\r?\n/u);
    const controlLines = control.split(/\r?\n/u);
    assert.equal(controlLines.length, normalLines.length);
    const diff = normalLines.flatMap((line, index) => line === controlLines[index] ? [] : [[line.trim(), controlLines[index].trim()]]);
    assert.deepEqual(diff, Array.from({ length: 3 }, () => [
      ['client_body_buffer_size 3m;', 'client_body_buffer_size 8k;'],
      ['proxy_request_buffering off;', 'proxy_request_buffering on;'],
    ]).flat());
    const controlBlocks = routeBlocks(control);
    for (const [path, block] of routeBlocks(normal)) {
      assert.equal(controlBlocks.get(path), uploads.has(path)
        ? block.replace('client_body_buffer_size 3m;', 'client_body_buffer_size 8k;')
          .replace('proxy_request_buffering off;', 'proxy_request_buffering on;')
        : block);
    }
  });
}

test('render resolves worker, port and DNS tokens without accepting directive injection or IP aliases', () => {
  const config = renderLinuxConfig({ dual: true, workerProcesses: 2, httpsPort: 18444,
    upstream1: 'r07a3-u1:18082', upstream2: 'node-2.internal:65535' });
  assert.doesNotMatch(config, /@@/u);
  assert.match(config, /^worker_processes 2;/mu);
  assert.match(config, /listen 0\.0\.0\.0:18444 ssl;/u);
  assert.match(config, /server r07a3-u1:18082 max_fails=0;/u);
  assert.match(config, /server node-2\.internal:65535 max_fails=0 backup;/u);
  for (const bad of ['localhost:1', 'sub.localhost:1', 'HOST.DOCKER.INTERNAL:1', '127.0.0.1:1',
    '127.1:1', '2130706433:1', '0x7f.1:1', '0177.0.0.1:1', '[::1]:1', '::1:1', 'gateway:0', 'gateway:65536',
    'gateway:080', 'gateway:1\n', 'gateway:1;#', 'http://gateway:1', '-bad:1', 'a..b:1', 'host.:1', 'K:1']) {
    assert.throws(() => renderLinuxConfig({ upstream1: bad }), /INVALID_LINUX_UPSTREAM/u);
    assert.throws(() => renderLinuxConfig({ dual: true, upstream2: bad }), /INVALID_LINUX_UPSTREAM/u);
  }
  for (const bad of [0, 3, '2', 1.5, Number.NaN]) {
    assert.throws(() => renderLinuxConfig({ workerProcesses: bad }), /INVALID_LINUX_WORKER_COUNT/u);
  }
  for (const bad of [0, 443, 1023, 65536, -1, '8443', 80.5, Infinity]) {
    assert.throws(() => renderLinuxConfig({ httpsPort: bad }), /INVALID_LINUX_HTTPS_PORT/u);
  }
  for (const bad of [{ dual: 'false' }, { control: 1 }]) {
    assert.throws(() => renderLinuxConfig(bad), /INVALID_LINUX_CONFIG_MODE/u);
  }
});

test('only the two fixed digests are admitted, and resource floors are exact bytes', () => {
  const nginx = 'docker.io/library/nginx@sha256:0616b208d25086f7a903e993626c56193787307fec4423bf7d3ce77194d2b1c5';
  const python = 'docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285';
  assert.equal(NGINX_IMAGE, nginx);
  assert.equal(PYTHON_IMAGE, python);
  assertPinnedImage(nginx);
  assertPinnedImage(python);
  for (const bad of ['nginx:latest', 'python:3', nginx.slice(10), nginx + ' ', python.slice(0, -1) + '6',
    nginx.replace('/nginx@', '/python@'), undefined]) {
    assert.throws(() => assertPinnedImage(bad), /UNAPPROVED_R07A3_IMAGE/u);
  }

  const memory = 1_610_612_736;
  const disk = 4_294_967_296;
  assert.equal(MIN_AVAILABLE_MEMORY_BYTES, memory);
  assert.equal(MIN_AVAILABLE_DISK_BYTES, disk);
  assert.equal(MAX_CONTAINER_PEAK_MEMORY_BYTES, 603_979_776);
  assertResourceBudget({ availableMemoryBytes: memory, availableDiskBytes: disk });
  assertResourceBudget({ availableMemoryBytes: memory + 1, availableDiskBytes: disk + 1 });
  for (const bad of [memory - 1, String(memory), Infinity, Number.NaN, undefined]) {
    assert.throws(() => assertResourceBudget({ availableMemoryBytes: bad, availableDiskBytes: disk }), /AVAILABLE_MEMORY/u);
  }
  for (const bad of [disk - 1, String(disk), disk + 0.5, Infinity, Number.NaN, undefined]) {
    assert.throws(() => assertResourceBudget({ availableMemoryBytes: memory, availableDiskBytes: bad }), /AVAILABLE_DISK/u);
  }
});

const retry = { time: '2026-12-10T10:11:12+00:00', method: 'GET', status: 200, requestTime: 0.008,
  traceId: '0292a4bcdef3b567a890ea1c2345678f', upstream: '172.23.0.2:18081, [fd00::9]:18081',
  upstreamStatus: '503, 200', upstreamTime: '0.005, 0.003' };
const log = (record) => JSON.stringify(record) + '\n';

test('access logs project exactly eight fields and retain attempts in order', () => {
  const blocked = { ...retry, method: 'OTHER', status: 404, upstream: '', upstreamStatus: '', upstreamTime: '' };
  const selected = { ...retry, upstream: '172.23.0.2:18081', upstreamStatus: '200', upstreamTime: '0.006' };
  const unavailable = { ...retry, status: 502, upstream: 'face_backend', upstreamStatus: '502', upstreamTime: '0.000' };
  const rows = validateAccessLog([blocked, selected, retry, unavailable].map(log).join('').replaceAll('\n', '\r\n'));
  assert.deepEqual(rows, [
    { ...blocked, upstream: '-', upstreamStatus: '-', upstreamTime: '-' }, selected, retry, unavailable,
  ]);
  assert.deepEqual(ACCESS_LOG_KEYS, ['time', 'method', 'status', 'requestTime', 'traceId',
    'upstream', 'upstreamStatus', 'upstreamTime']);
  assert(rows.every((row) => Object.keys(row).length === 8 && Object.isFrozen(row)));
  assert.deepEqual(validateAccessLog(''), []);
});

test('access logs reject extra, duplicate or malformed fields and never echo rejected content', () => {
  const marker = 'A3-LOG-SYNTHETIC-MARKER';
  const escapedMarker = log({ ...retry, traceId: marker }).replace(marker, '\\u0041' + marker.slice(1));
  for (const candidate of [log({ ...retry, request: marker }), escapedMarker, log(retry) + 'Cookie: ' + marker,
    log({ ...retry, upstream: 'Authorization: Bearer ' + marker })]) {
    assert.throws(() => validateAccessLog(candidate, [marker]), (error) => error.message === 'SENSITIVE_R07A3_ACCESS_LOG');
  }
  for (const bad of [null, { ...retry, upstreamTime: undefined }, { ...retry, request: 'GET /secret' },
    { ...retry, method: 'GET /secret' }, { ...retry, requestTime: '0.008' }, { ...retry, status: 600 },
    { ...retry, upstream: 'https://host/api' }, { ...retry, upstream: '-', upstreamStatus: '503', upstreamTime: '-' },
    { ...retry, upstreamStatus: '200' }, { ...retry, traceId: 'not-a-trace' }]) {
    assert.throws(() => validateAccessLog(log(bad)), /INVALID_R07A3_ACCESS_LOG_SCHEMA/u);
  }
  assert.throws(() => validateAccessLog('{"status":401,' + log(retry).slice(1)), /INVALID_R07A3_ACCESS_LOG_SCHEMA/u);
  assert.throws(() => validateAccessLog('{malformed:' + marker), (error) => error.message === 'INVALID_R07A3_ACCESS_LOG_JSON');
});

test('multipart helper preserves repeated frame order, filenames and binary bytes', () => {
  const boundary = 'r07a3-unit-boundary';
  const frames = [Buffer.from([0xff, 0xd8, 0x0d, 0x0a, 0x01, 0xff, 0xd9]),
    Buffer.from([0xff, 0xd8, 0x00, 0xc0, 0x0a, 0xff, 0xd9]), Buffer.from([0xff, 0xd8, 0x03, 0xff, 0xd9])];
  const { body, type } = buildMultipart([
    { name: 'challengeId', data: 'challenge' },
    ...frames.map((data, i) => ({ name: 'frames', data, filename: 'in-' + (3 - i) + '.jpg', mime: 'image/jpeg' })),
  ], boundary);
  assert.equal(type, 'multipart/form-data; boundary=' + boundary);
  const [prefix, field, ...entries] = body.toString('latin1').split('--' + boundary);
  assert.equal(prefix, '');
  assert.equal(entries.pop(), '--\r\n');
  assert.equal(field, '\r\nContent-Disposition: form-data; name="challengeId"\r\n\r\nchallenge\r\n');
  assert.equal(entries.length, frames.length);
  for (const [i, entry] of entries.entries()) {
    const [header, ...parts] = entry.split('\r\n\r\n');
    assert.match(header, /^\r\nContent-Disposition: form-data; name="frames"; filename="in-\d\.jpg"\r\nContent-Type: image\/jpeg$/u);
    assert.ok(header.includes('in-' + (3 - i) + '.jpg'));
    const data = parts.join('\r\n\r\n');
    assert.ok(data.endsWith('\r\n'));
    assert.deepEqual(Buffer.from(data.slice(0, -2), 'latin1'), frames[i]);
  }
  assert.throws(() => buildMultipart([], 'bad\r\nboundary'));
  assert.throws(() => buildMultipart([{ name: 'frames', data: frames[0], filename: 'abc"\r\nbad', mime: 'image/jpeg' }]));
});

test('generic material multipart retains the whole 4 MiB file above the face limit', () => {
  const boundary = 'r07a3-material-fixture';
  const data = Buffer.alloc(4 * 1024 ** 2, 0x4d);
  const { body, type } = buildMultipart([
    { name: 'file', data, filename: 'material.bin', mime: 'application/octet-stream' },
  ], boundary);
  const start = body.indexOf('\r\n\r\n') + 4;
  const end = body.length - Buffer.byteLength('\r\n--' + boundary + '--\r\n');
  assert.equal(type, 'multipart/form-data; boundary=' + boundary);
  assert(body.length > 3 * 1024 ** 2 && body.length < 10 * 1024 ** 2);
  assert.equal(end - start, data.length);
  assert.equal(sha256(body.subarray(start, end)), sha256(data));
});

const denyExternalActivity = [
  "import child from 'node:child_process';",
  "import net from 'node:net';",
  "import tls from 'node:tls';",
  "import dns from 'node:dns';",
  "import dgram from 'node:dgram';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "const denied = () => { process.stderr.write('OFFLINE_EXTERNAL_ACTIVITY\\n'); process.exit(91); };",
  "for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[method] = denied;",
  "for (const method of ['createConnection', 'connect']) net[method] = denied;",
  'net.Socket.prototype.connect = denied;',
  'net.Server.prototype.listen = denied;',
  'tls.connect = denied;',
  'dgram.createSocket = denied;',
  'dns.lookup = dns.resolve = dns.promises.lookup = dns.promises.resolve = denied;',
  'globalThis.fetch = denied;',
  'syncBuiltinESMExports();',
].join('\n');

function offlineCli(args) {
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {};
  return spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', '--import=data:text/javascript,' + encodeURIComponent(denyExternalActivity), cli, ...args,
  ], { cwd: fileURLToPath(root), env: { ...env, PATH: '' }, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
}

test('default CLI renders an offline plan, with process, network and file-write access blocked', () => {
  const result = offlineCli([]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.phase, 'A3.1');
  assert.equal(report.mode, 'OFFLINE_PLAN');
  assert.equal(report.evidenceLevel, 'E0');
  assert.equal(report.azure, 'NOT_RUN');
  assert.equal(report.templateHashes.length, 4);
  assert.equal(new Set(report.templateHashes).size, 4);
  assert(report.templateHashes.every((hex) => /^[a-f0-9]{64}$/u.test(hex)));
});

test('invalid or combined CLI arguments fail closed before any external activity', () => {
  for (const args of [['--unknown'], ['--run-azure-a3', '--unknown'], ['--run-azure-a3', '--run-azure-a3']]) {
    const result = offlineCli(args);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /R07-A3 stopped: INVALID_A3_ARGUMENTS/u);
    assert.doesNotMatch(result.stderr, /OFFLINE_EXTERNAL_ACTIVITY/u);
  }
});

test('chunked over-limit probe requires HTTP 413 and counts bounded dispatch', async () => {
  const limit = 3 * 1024 * 1024;
  async function exercise({ close, status = 413, type = 'text/html', dispatches = 0, missingResponse = false } = {}) {
    const req = new EventEmitter();
    const { promise: response, resolve, reject } = Promise.withResolvers();
    let bytes = 0;
    let requested = 0;
    let ended = false;
    let destroyed = false;
    const headers = { 'content-type': type };
    req.write = (chunk, callback) => {
      assert(chunk.length <= 64 * 1024);
      bytes += chunk.length;
      if (!close || bytes <= limit) { callback(); return; }
      const error = Object.assign(new Error('test peer closed'), { code: close });
      if (!missingResponse) req.emit('response', { statusCode: status, headers });
      callback(error);
      reject(error);
    };
    req.end = () => { ended = true; resolve({ status, headers }); };
    req.destroy = () => { destroyed = true; };
    const ctx = {
      begin(options) {
        assert.deepEqual(options, { path: '/api/auth/face/login', method: 'POST',
          headers: { 'transfer-encoding': 'chunked' } });
        requested++;
        return { req, response, id: 'chunked-test' };
      },
      async byCase(id) {
        assert.equal(id, 'chunked-test');
        return { primary: Array(dispatches).fill({}), secondary: [] };
      },
    };
    try { return await probeChunkedOverlimit(ctx); }
    finally {
      assert.equal(bytes, limit + 1);
      assert.equal(requested, 1);
      assert.equal(ended, !close);
      assert.equal(destroyed, true);
    }
  }
  assert.deepEqual(await exercise(), { chunkedOverlimitStatus: 413, chunkedOverlimitDispatches: 0 });
  for (const close of ['EPIPE', 'ECONNRESET']) {
    assert.deepEqual(await exercise({ close, dispatches: 1 }), { chunkedOverlimitStatus: 413, chunkedOverlimitDispatches: 1 });
    await assert.rejects(exercise({ close, missingResponse: true }), { code: close });
  }
  await assert.rejects(exercise({ status: 200 }), { code: 'ERR_ASSERTION' });
  await assert.rejects(exercise({ type: 'application/json' }), { code: 'ERR_ASSERTION' });
  await assert.rejects(exercise({ dispatches: 2 }), /CHUNKED_OVERLIMIT_REPLAYED/u);
});

test('runtime receipt reports only role-specific mount stubs with zero writable-layer delta', () => {
  const receipt = (diff, runtimeWritableLayerDelta = 0) => ({ diff, mountpointStubDiffEntries: diff, runtimeWritableLayerDelta });
  const watcher = ['A /agent.py', 'A /run/r07-control', 'A /watch', 'C /run'];
  const nginx = ['A /etc/r07a3/nginx.conf', 'A /etc/r07a3/tls/server.crt', 'A /run/r07a3/runtime', 'C /etc', 'C /etc/r07a3/tls'];
  assert.deepEqual(assertWritableLayer('watcher', receipt(watcher)), {
    rootfsDiffEntries: 4, mountpointStubDiffEntries: watcher, runtimeWritableLayerDelta: 0,
  });
  assert.equal(assertWritableLayer('nginx', receipt(nginx)).rootfsDiffEntries, nginx.length);
  assert.equal(assertWritableLayer('secondary', receipt([])).rootfsDiffEntries, 0);
  for (const forbidden of ['A /tmp/x', 'C /etc/nginx/nginx.conf', 'D /run/r07a3/temp', 'C /run/r07a3/temp', 'C /']) {
    assert.throws(() => assertWritableLayer('nginx', receipt([forbidden])), /UNEXPECTED_WRITABLE_LAYER_ENTRY/u);
  }
  assert.throws(() => assertWritableLayer('primary', receipt(['A /watch'])), /UNEXPECTED_WRITABLE_LAYER_ENTRY/u);
  assert.throws(() => assertWritableLayer('nginx', receipt(nginx, 1)), /NONZERO_RUNTIME_WRITABLE_LAYER_DELTA/u);
  assert.throws(() => assertWritableLayer('watcher', { ...receipt(watcher), mountpointStubDiffEntries: [] }),
    /INCONSISTENT_MOUNTPOINT_STUB_RECEIPT/u);
});

test('cleanup receipt only includes the sanitized failure code or class', () => {
  assert.equal(cleanupFailureCode(Object.assign(new Error('private detail'), { code: 'CONTAINER_STOP_VERIFY' })),
    'CONTAINER_STOP_VERIFY');
  assert.equal(cleanupFailureCode(new TypeError('private detail')), 'TypeError');
  assert.equal(cleanupFailureCode({ code: 'path with private details' }), 'UNCLASSIFIED_CLEANUP_ERROR');
});

test('pinned Windows Nginx parses single, dual and control syntax only', { skip: process.platform !== 'win32' }, async (t) => {
  const runtime = await realpath(RUNTIME_ROOT);
  const slash = (value) => value.replaceAll('\\', '/');
  assert.equal(slash(runtime).toLowerCase(), RUNTIME_ROOT.toLowerCase());
  const binary = join(runtime, 'nginx-1.30.8', 'nginx.exe');
  assert.equal(sha256(await readFile(binary)), '4114597a00814c144de174f7d2a586a0233e9bda53c5d39cc7a19c26438b5fad');
  const dir = await mkdtemp(join(runtime, 'r07a3-syntax-'));
  try {
    await issueCertificates(dir);
    await Promise.all(['logs', 'runtime', 'temp'].map((name) => mkdir(join(dir, name))));
    const cases = [
      ['single', {}], ['dual', { dual: true, workerProcesses: 2, upstream1: 'r07a3-u1:18082' }],
      ['buffered control', { control: true }],
    ];
    for (const [name, options] of cases) await t.test(name, async () => {
      // Nginx -t never starts workers; the mapped names also avoid any DNS resolution.
      const config = renderLinuxConfig(options)
        .replace('listen 0.0.0.0:8443', 'listen 127.0.0.1:8443')
        .replace(/r07a3-u1:(1808[12])/u, '127.0.0.1:$1')
        .replace('r07a3-u2:18081', '127.0.0.1:18083')
        .replaceAll('/run/r07a3/', '')
        .replaceAll('/etc/r07a3/tls/', 'certificate-work/');
      const filename = name.replaceAll(' ', '-') + '.conf';
      await writeFile(join(dir, filename), config, { flag: 'wx' });
      const result = await run(binary, ['-p', slash(dir) + '/', '-e', 'logs/error.log', '-c', filename, '-t'], { cwd: dir });
      assert.equal(result.code, 0, 'WINDOWS_NGINX_SYNTAX_' + name);
      assert.equal(result.overflow, false);
    });
  } finally {
    await recycleRunChild(runtime, basename(dir));
  }
});
