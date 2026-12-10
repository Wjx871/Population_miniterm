/** R07-A3.1 is offline by default. The real runner is for the separately authorized A3.2. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPinnedImage, assertResourceBudget, NGINX_IMAGE, PYTHON_IMAGE, renderLinuxConfig, validateAccessLog,
} from './r07a/linux-config.mjs';
import {
  buildMultipart, createSshHarness, HOST_PORT, issueCertificates, openHttps, recycleRunChild, RUNTIME_ROOT, run, sha256, waitUntil,
} from './r07a/linux-ssh-harness.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const BASE = '6a503fe986bd12e02b1434363ec0dfd39a35a237';
const BRANCH = 'personal/walker/face-auth/r07-a3-linux-ingress';
const MIB = 1024 * 1024;
const LIMIT = 3 * MIB;
const UPLOADS = ['/api/me/face/enroll', '/api/me/face/template/update', '/api/auth/face/login'];
const WRITES = [...UPLOADS, '/api/me/face/reauth', '/api/me/face/revoke', '/api/auth/face/challenge'];
const NORMALIZED = ['/api/auth/face/%6cogin', '//api//auth//face//login', '/api/auth/face/./login'];
const BLOCKED = ['/api/auth/face/LOGIN', '/api/me/face/enroll/', '/api/me/face/enroll/extra',
  '/api/auth/face/login;v=1', '/api/auth/face/login%3bv=1', '/internal/v1/health', '/diag/v1/health',
  '/diagnostics/health', '/actuator/health', '/api/internal/health', '/api/diag/health'];
const ROLE_MOUNT_TARGETS = {
  watcher: ['/agent.py', '/watch', '/run/r07-control'],
  primary: ['/agent.py', '/run/r07-control'],
  secondary: ['/agent.py', '/run/r07-control'],
  nginx: ['/etc/r07a3/nginx.conf', '/etc/r07a3/tls/server.crt', '/etc/r07a3/tls/server.key',
    '/run/r07a3/temp', '/run/r07a3/runtime', '/run/r07a3/logs'],
};
const DELIVERABLES = [
  'config/nginx/face-auth-https-linux-isolated.conf.template', 'config/nginx/face-auth-https-linux-dual-isolated.conf.template',
  'scripts/ops/verify-r07a3-linux-ingress.mjs', 'scripts/ops/r07a/linux-config.mjs', 'scripts/ops/r07a/linux-remote-agent.py',
  'scripts/ops/r07a/linux-ssh-harness.mjs', 'scripts/ops/r07a/linux-a3.test.mjs', 'scripts/ops/r07a/test_linux_remote_agent.py',
  'doc/course/face-auth/r07-a3-linux-ingress-evidence.md',
];

export function offlinePlan() {
  assertPinnedImage(NGINX_IMAGE);
  assertPinnedImage(PYTHON_IMAGE);
  assertResourceBudget({ availableMemoryBytes: 1536 * MIB, availableDiskBytes: 4096 * MIB });
  const variants = [{}, { dual: true, workerProcesses: 2 }, { control: true },
    { dual: true, upstream1: 'r07a3-u1:18082' }];
  const templateHashes = variants.map((variant) => {
    const config = renderLinuxConfig(variant);
    assert(!config.includes('@@'));
    return sha256(config);
  });
  return { phase: 'A3.1', mode: 'OFFLINE_PLAN', evidenceLevel: 'E0', checks: 7, templateHashes, azure: 'NOT_RUN' };
}

async function assertFrozenCheckout() {
  assert.equal(process.platform, 'win32', 'A3_AZURE_RUN_REQUIRES_WINDOWS');
  const git = async (...args) => run('git.exe', args, { cwd: REPO });
  const branch = await git('symbolic-ref', '--quiet', '--short', 'HEAD');
  assert.equal(branch.code, 0);
  assert.equal(branch.stdout.trim(), BRANCH, 'A3_WRONG_BRANCH');
  const head = await git('rev-parse', '--verify', 'HEAD');
  assert.equal(head.code, 0);
  const sha = head.stdout.trim();
  assert.match(sha, /^[a-f0-9]{40}$/u);
  assert.notEqual(sha, BASE, 'A3_IMPLEMENTATION_NOT_FROZEN');
  assert.equal((await git('merge-base', '--is-ancestor', BASE, sha)).code, 0, 'A3_BAD_BASE');
  const changed = await git('diff', '--name-only', BASE, sha);
  assert.equal(changed.code, 0);
  assert.deepEqual(changed.stdout.trim().split(/\r?\n/u).sort(), [...DELIVERABLES].sort(), 'A3_COMMITTED_SCOPE_UNEXPECTED');
  const working = await git('status', '--porcelain=v1', '--untracked-files=normal');
  assert.equal(working.code, 0);
  const allowed = new Set([' M .gitignore', ' M scripts/windows/start_all.bat', '?? .agent-teams/']);
  assert(working.stdout.split(/\r?\n/u).filter(Boolean).every((row) => allowed.has(row)), 'A3_WORKTREE_NOT_FROZEN');
  return sha;
}

function caseId() { return 'c-' + randomBytes(8).toString('hex'); }
function uploadFixture(route) {
  // A1's in-memory 8×8 solid-color JPEG, with distinct legal COM segments for ordering checks.
  const square = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ALgBSz//2Q==', 'base64');
  const frames = [0x31, 0x32, 0x33].map((n) => Buffer.concat([
    square.subarray(0, -2), Buffer.from([0xff, 0xfe, 0, 3, n]), square.subarray(-2),
  ]));
  const parts = [{ name: 'challengeId', data: 'r07a3-synthetic' },
    ...(route === UPLOADS[2] ? [{ name: 'username', data: 'synthetic' }] : []),
    ...frames.map((data, index) => ({ name: 'frames', data, filename: 'frame-' + index + '.jpg', mime: 'image/jpeg' }))];
  return { ...buildMultipart(parts), frames };
}

function scenarioClient(ssh, runId, tunnel, ca) {
  const snapshot = (full = false) => ssh.call('snapshot', runId, { full });
  function begin(options = {}) {
    const id = options.id ?? caseId();
    const { body, ...requestOptions } = options;
    const { req, response } = openHttps({ port: tunnel.port, ca, path: '/api/health',
      ...requestOptions, headers: { 'x-r07-case': id, ...(requestOptions.headers ?? {}) } });
    return { req, response, id };
  }
  async function request(options = {}) {
    const body = options.body;
    const { req, response, id } = begin({ ...options, headers: {
      ...(body ? { 'content-length': body.length } : {}), ...options.headers,
    } });
    req.end(body);
    return { ...await response, id };
  }
  async function byCase(id, state) {
    const { observations } = state ?? await snapshot();
    return {
      primary: observations.primary.filter((row) => row.caseId === id),
      secondary: observations.secondary.filter((row) => row.caseId === id),
    };
  }
  async function assertDispatch(response, primary, secondary, body) {
    const found = await byCase(response.id);
    assert.equal(found.primary.length, primary, 'PRIMARY_DISPATCH_COUNT');
    assert.equal(found.secondary.length, secondary, 'SECONDARY_DISPATCH_COUNT');
    if (body) for (const rec of [...found.primary, ...found.secondary]) {
      assert.equal(rec.complete, true);
      assert.equal(rec.bytes, body.length);
      assert.equal(rec.sha256, sha256(body));
    }
    return found;
  }
  return { snapshot, begin, request, byCase, assertDispatch };
}

function assertReportSafe(text, markers) {
  assert(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|authorization:\s*bearer|X-Face-Internal-Token\s*:/iu.test(text),
    'UNSAFE_LOG_CONTENT');
  for (const marker of markers) assert(!text.includes(marker), 'SENTINEL_LEAKAGE');
}

export async function probeChunkedOverlimit(ctx) {
  const { req, response, id } = ctx.begin({ path: UPLOADS[2], method: 'POST',
    headers: { 'transfer-encoding': 'chunked' } });
  const peerClosed = (error) => error?.code === 'EPIPE' || error?.code === 'ECONNRESET';
  let received;
  req.once('response', (res) => { received = { status: res.statusCode, headers: res.headers }; });
  const settled = response.catch((error) => {
    if (received && peerClosed(error)) return received;
    throw error;
  }).then((result) => ({ result }));
  try {
    const chunk = Buffer.alloc(64 * 1024, 0x43);
    let stopped = false;
    for (let remaining = LIMIT + 1; remaining > 0 && !received && !stopped; remaining -= chunk.length) {
      const written = new Promise((resolve) => {
        req.write(chunk.subarray(0, Math.min(chunk.length, remaining)), (error) => resolve({ error }));
      });
      const { result, error } = await Promise.race([written, settled]);
      stopped = Boolean(result) || peerClosed(error);
      if (error && !stopped) throw error;
    }
    if (!received && !stopped) req.end();
    // A write-side close is acceptable only if a real HTTP 413 was received.
    const { result } = await settled;
    assert.equal(result.status, 413);
    assert.match(result.headers['content-type'], /^text\/html\b/u);
    const { primary, secondary } = await ctx.byCase(id);
    assert(primary.length <= 1 && secondary.length === 0, 'CHUNKED_OVERLIMIT_REPLAYED');
    return { chunkedOverlimitStatus: result.status, chunkedOverlimitDispatches: primary.length };
  } finally { req.destroy(); }
}

export function assertWritableLayer(role, { diff, mountpointStubDiffEntries, runtimeWritableLayerDelta }) {
  assert(Object.hasOwn(ROLE_MOUNT_TARGETS, role), 'UNKNOWN_WRITABLE_LAYER_ROLE');
  const allowed = new Set();
  for (const target of ROLE_MOUNT_TARGETS[role]) {
    allowed.add('A ' + target);
    const parts = target.split('/');
    while (parts.length > 2) {
      parts.pop();
      const ancestor = parts.join('/');
      allowed.add('A ' + ancestor);
      allowed.add('C ' + ancestor);
    }
  }
  assert(Array.isArray(diff) && diff.every((entry) => allowed.has(entry)), 'UNEXPECTED_WRITABLE_LAYER_ENTRY');
  assert.deepEqual(mountpointStubDiffEntries, diff, 'INCONSISTENT_MOUNTPOINT_STUB_RECEIPT');
  assert.equal(runtimeWritableLayerDelta, 0, 'NONZERO_RUNTIME_WRITABLE_LAYER_DELTA');
  return { rootfsDiffEntries: diff.length, mountpointStubDiffEntries, runtimeWritableLayerDelta };
}

export function cleanupFailureCode(error) {
  const code = error?.code ?? error?.name;
  return typeof code === 'string' && /^(?:[A-Z][A-Z0-9_]{0,63}|[A-Za-z]{0,48}Error)$/u.test(code)
    ? code : 'UNCLASSIFIED_CLEANUP_ERROR';
}

function assertRuntime(snapshot, options, markers) {
  const { runtime, sampler } = snapshot;
  const nginx = runtime.nginx;
  assert.equal(nginx.readOnlyRootfs, true);
  assert.equal(nginx.erofs, true);
  assert.equal(nginx.configuredImage, NGINX_IMAGE);
  assert.equal(nginx.version, '1.30.8');
  assert.match(nginx.user, /^[1-9]\d*:[1-9]\d*$/u);
  assert.deepEqual(nginx.capDrop, ['ALL']);
  assert(nginx.securityOpt.includes('no-new-privileges:true') || nginx.securityOpt.includes('no-new-privileges'));
  assert.equal(nginx.memory, 256 * MIB);
  assert.equal(nginx.nanoCpus, 1_000_000_000);
  assert.equal(nginx.pidsLimit, 64);
  assert.equal(nginx.workers, options.workerProcesses ?? 1);
  assert.equal(nginx.cgroups.memoryMax, 256 * MIB);
  assert.equal(nginx.cgroups.memorySwapMax, 0);
  assert.equal(nginx.cgroups.memorySwapCurrent, 0);
  assert(nginx.cgroups.memoryPeak >= nginx.cgroups.memoryCurrent);
  assert(nginx.cgroups.memoryPeak <= nginx.cgroups.memoryMax);
  assert.equal(nginx.cgroups.pidsMax, 64);
  assert.equal(nginx.cgroups.oomKills, 0);
  const [quota, period] = nginx.cgroups.cpuMax.split(' ').map(Number);
  assert(quota > 0 && quota === period);
  for (const [kind, size] of [['temp', 16], ['runtime', 4], ['logs', 8]]) {
    const mount = nginx.mounts['/run/r07a3/' + kind];
    assert.equal(mount.fsType, 'tmpfs');
    assert.equal(mount.capacityBytes, size * MIB);
    for (const option of ['noexec', 'nosuid', 'nodev']) assert(mount.options.includes(option) || mount.superOptions.includes(option));
  }
  const rows = validateAccessLog(nginx.accessLog, markers);
  assertReportSafe(nginx.daemonLog + '\n' + nginx.errorLog, markers);
  assert.equal(sampler.healthy, true);
  assert.equal(sampler.overflow, false);
  assert(sampler.polls > 0);
  assert.equal(sampler.capacityBytes, 16 * MIB);
  assert.equal(sampler.finalFiles, 0);
  if (!options.materialOnly) {
    if (options.control) assert(sampler.fileEvents > 0);
    else {
      assert.equal(sampler.fileEvents, 0);
      assert.equal(sampler.peakFiles, 0);
    }
  }
  const containers = Object.fromEntries(Object.entries(runtime).filter(([, value]) => value).map(([role, value]) => [
    role, {
      id: value.id, pid: value.pid, imageId: value.image, image: value.configuredImage, user: value.user,
      networkMode: value.networkMode, ports: value.ports, readOnlyRootfs: value.readOnlyRootfs,
      capDrop: value.capDrop, securityOpt: value.securityOpt, memorySwap: value.memorySwap,
      cgroups: value.cgroups, mounts: value.mounts, roProbes: value.roProbes,
      ...assertWritableLayer(role, value), logSettings: value.logSettings,
    },
  ]));
  return { nginxVersion: nginx.version, openssl: nginx.openssl, workers: nginx.workers, accessRows: rows.length,
    spillEvents: sampler.fileEvents, peakTempBytes: sampler.peakBytes, finalTempFiles: sampler.finalFiles,
    watcher: { events: sampler.events, polls: sampler.polls, capacityBytes: sampler.capacityBytes, areas: sampler.areas },
    containers };
}

async function sweepSingle(ctx, certs, check, markers) {
  await check('TLS versions and strict SAN / unknown CA rejection', async () => {
    for (const tlsVersion of ['TLSv1.2', 'TLSv1.3']) {
      const result = await ctx.request({ tlsVersion });
      assert.equal(result.status, 200);
      assert.equal(result.protocol, tlsVersion);
    }
    await assert.rejects(ctx.request({ servername: 'wrong.invalid' }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    await assert.rejects(ctx.request({ ca: certs['other.crt'] }), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  });

  await check('Exact 3 MiB limit, normalized path and blocked variants', async () => {
    const accepted = Buffer.alloc(LIMIT, 0x56);
    const exceeded = LIMIT + 1;
    const exact = await ctx.request({ path: UPLOADS[2], method: 'POST', body: accepted });
    assert.equal(exact.status, 200);
    await ctx.assertDispatch(exact, 1, 0, accepted);
    for (const path of [UPLOADS[2], ...NORMALIZED]) {
      // Nginx should reject the declared overage before any body or upstream dispatch.
      const denied = await ctx.request({ path, method: 'POST', headers: { 'content-length': exceeded } });
      assert.equal(denied.status, 413);
      assert.match(denied.headers['content-type'], /^text\/html\b/u);
      await ctx.assertDispatch(denied, 0, 0);
    }
    for (const path of NORMALIZED) {
      const body = Buffer.from('normalized');
      const result = await ctx.request({ path, method: 'POST', body });
      assert.equal(result.status, 200);
      assert.equal((await ctx.assertDispatch(result, 1, 0, body)).primary[0].route, UPLOADS[2]);
    }
    for (const path of BLOCKED) {
      const result = await ctx.request({ path, method: 'POST', body: Buffer.from('blocked') });
      assert.equal(result.status, 404);
      await ctx.assertDispatch(result, 0, 0);
    }
    for (const [path, method, allow] of [
      ...WRITES.map((path) => [path, 'GET', 'POST']), ['/api/me/face/status', 'POST', 'GET, HEAD'],
    ]) {
      const response = await ctx.request({ path, method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.allow, allow);
      await ctx.assertDispatch(response, 0, 0);
    }
    return { acceptedBytes: accepted.length, rejectedBytes: exceeded, normalized: NORMALIZED.length, blocked: BLOCKED.length };
  });

  await check('Trusted proxy headers, no-store and multipart order and digest on all uploads', async () => {
    const marker = 'R07A3-SENTINEL-' + randomBytes(16).toString('hex');
    markers.push(marker);
    const body = Buffer.from(marker);
    const response = await ctx.request({ path: UPLOADS[0] + '?' + marker + '=1', method: 'POST', body, headers: {
      'content-type': 'application/octet-stream', 'x-forwarded-for': '198.51.100.88, ' + marker, forwarded: 'for=' + marker,
      'x-real-ip': marker, 'x-forwarded-proto': 'http', 'x-trace-id': marker, cookie: 'probe=' + marker,
      authorization: 'Bearer ' + marker,
    } });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    // On a Docker bridge, the trusted peer can be the bridge gateway, not the local SSH client.
    const record = (await ctx.assertDispatch(response, 1, 0, body)).primary[0];
    assertReportSafe(JSON.stringify(record), markers);
    const { headers } = record;
    assert.match(headers.realIp, /^\d{1,3}(?:\.\d{1,3}){3}$/u);
    assert.equal(headers.forwardedFor, headers.realIp);
    assert.notEqual(headers.realIp, '198.51.100.88');
    assert.equal(headers.forwardedPresent, false);
    assert.equal(headers.forwardedProto, 'https');
    assert.match(headers.traceId, /^[a-f0-9]{32}$/u);
    assert.equal(headers.traceId, response.headers['x-trace-id']);
    assert.equal(headers.contentType, 'application/octet-stream');
    for (const path of UPLOADS) {
      const fixture = uploadFixture(path);
      const result = await ctx.request({ path, method: 'POST', body: fixture.body, headers: { 'content-type': fixture.type } });
      assert.equal(result.status, 200);
      const record = (await ctx.assertDispatch(result, 1, 0, fixture.body)).primary[0];
      assert.equal(record.headers.contentType, 'multipart/form-data');
      assert.equal(record.headers.contentTypeSha256, sha256(fixture.type));
      assert.equal(record.multipart.valid, true);
      assert.deepEqual(record.multipart.parts.filter((part) => part.kind === 'frame').map(({ sha256 }) => sha256),
        fixture.frames.map(sha256));
    }
    return { uploads: UPLOADS.length };
  });

  await check('Fixed-length / chunked partial observation, chunked over-limit and cancellation', async () => {
    for (const framing of ['length', 'chunked']) {
      const body = Buffer.alloc(240 * 1024, framing === 'length' ? 0x42 : 0x43);
      const partial = ctx.begin({ path: UPLOADS[2], method: 'POST',
        headers: framing === 'length' ? { 'content-length': body.length } : { 'transfer-encoding': 'chunked' } });
      try {
        partial.req.write(body.subarray(0, 160 * 1024));
        const rec = await waitUntil(async () => {
          const found = (await ctx.byCase(partial.id)).primary[0];
          return found?.firstSegmentAtNs ? found : null;
        }, 15_000, 'UPSTREAM_DID_NOT_RECEIVE_PARTIAL_BODY');
        assert.equal(rec.complete, false);
        assert.equal(rec.framing, framing);
        partial.req.end(body.subarray(160 * 1024));
        const result = await partial.response;
        assert.equal(result.status, 200);
        await ctx.assertDispatch({ ...result, id: partial.id }, 1, 0, body);
      } finally { partial.req.destroy(); }
    }
    const overlimit = await probeChunkedOverlimit(ctx);
    await canceledUpload(ctx);
    return overlimit;
  });

  await check('Unbuffered face route preserves a large synthetic upstream response', async () => {
    const body = Buffer.from('synthetic-response-probe');
    const result = await ctx.request({ path: UPLOADS[2], method: 'POST', body, headers: { 'x-r07-fault': 'large' } });
    assert.equal(result.status, 200);
    assert.equal(result.body.length, 4 * MIB);
    assert.equal(sha256(result.body), sha256(Buffer.alloc(4 * MIB, 0x5a)));
    await ctx.assertDispatch(result, 1, 0, body);
    return { responseBytes: result.body.length };
  });
}

async function canceledUpload(ctx) {
  const partial = ctx.begin({ path: UPLOADS[2], method: 'POST', headers: { 'content-length': LIMIT } });
  try {
    partial.req.write(Buffer.alloc(160 * 1024, 0x71));
    await waitUntil(async () => (await ctx.byCase(partial.id)).primary[0]?.firstSegmentAtNs, 15_000, 'CANCEL_NO_PARTIAL');
    partial.req.destroy();
    await assert.rejects(partial.response);
    await waitUntil(async () => (await ctx.byCase(partial.id)).primary[0]?.aborted, 15_000, 'UPSTREAM_CANCEL_NOT_OBSERVED');
  } finally { partial.req.destroy(); }
}

async function sweepDual(ctx, check, primaryDown = false) {
  if (primaryDown) {
    await check('No primary listener: one failed attempt, zero write replay, GET/HEAD recovery', async () => {
      for (const path of WRITES) {
        const result = await ctx.request({ path, method: 'POST', body: Buffer.from('no-replay') });
        assert.equal(result.status, 502);
        await ctx.assertDispatch(result, 0, 0);
        const { runtime } = await ctx.snapshot(true);
        const entries = validateAccessLog(runtime.nginx.accessLog).filter((row) => row.traceId === result.headers['x-trace-id']);
        assert.equal(entries.length, 1);
        assert.match(entries[0].upstream, /:18082$/u);
        assert.equal(String(entries[0].upstreamStatus), '502');
      }
      for (const method of ['GET', 'HEAD']) {
        const result = await ctx.request({ method });
        assert.equal(result.status, 200);
        await ctx.assertDispatch(result, 0, 1);
      }
    });
    return;
  }
  await check('Dual upstream write matrix: response loss / 502 / 503 / timeout never replay', async () => {
    const statuses = { disconnect: 502, 502: 502, 503: 503, timeout: 504 };
    for (const path of WRITES) {
      for (const [fault, status] of Object.entries(statuses)) {
        const body = Buffer.from('write-must-not-replay');
        const result = await ctx.request({ path, method: 'POST', body, headers: { 'x-r07-fault': fault } });
        assert.equal(result.status, status);
        assert.equal(result.headers['cache-control'], 'no-store');
        if (fault === 'disconnect' || fault === 'timeout') assert.match(result.headers['content-type'], /^text\/html\b/u);
        await ctx.assertDispatch(result, 1, 0, body);
      }
    }
    const body = Buffer.from('ordinary-write');
    const ordinary = await ctx.request({ path: '/api/ordinary-write', method: 'POST', body, headers: { 'x-r07-fault': '502' } });
    assert.equal(ordinary.status, 502);
    await ctx.assertDispatch(ordinary, 1, 0, body);
    for (const status of [301, 302, 307]) {
      const result = await ctx.request({ path: UPLOADS[2], method: 'POST', body, headers: { 'x-r07-fault': String(status) } });
      assert.equal(result.status, status);
      assert.equal(result.headers.location, 'http://face_backend/api/target/' + status);
      assert.equal((await ctx.assertDispatch(result, 1, 0, body)).primary[0].method, 'POST');
    }
    for (const method of ['GET', 'HEAD']) {
      const result = await ctx.request({ method, headers: { 'x-r07-fault': '503' } });
      assert.equal(result.status, 200);
      await ctx.assertDispatch(result, 1, 1);
    }
    return { mutationFaultCases: WRITES.length * Object.keys(statuses).length, backupWrites: 0, backupReads: 2 };
  });

  await check('Bounded near-limit concurrency and recovery', async () => {
    const memory = async () => {
      const { runtime, sampler } = await ctx.snapshot(true);
      return { ...runtime.nginx.cgroups, tempPeak: sampler.peakBytes, workers: runtime.nginx.workers };
    };
    const before = await memory();
    const body = Buffer.alloc(LIMIT - 1, 0x61);
    const streams = Array.from({ length: 4 }, () => ctx.begin({ path: UPLOADS[2], method: 'POST',
      headers: { 'content-length': body.length } }));
    const slow = ctx.begin({ path: UPLOADS[2], method: 'POST',
      headers: { 'content-length': 2, 'x-r07-fault': 'timeout' } });
    try {
      slow.req.end('ok');
      const cancel = canceledUpload(ctx);
      void cancel.catch(() => {});
      for (const stream of streams) stream.req.write(body.subarray(0, 200 * 1024));
      await waitUntil(async () => {
        const { observations } = await ctx.snapshot();
        return streams.every(({ id }) => observations.primary.some((row) => row.caseId === id &&
          row.firstSegmentAtNs && !row.complete)) && observations.primary.some((row) => row.caseId === slow.id && row.complete);
      }, 20_000, 'CONCURRENT_PARTIAL_TRAFFIC_NOT_OBSERVED');
      const during = await memory();
      for (const stream of streams) stream.req.end(body.subarray(200 * 1024));
      const responses = await Promise.all(streams.map((stream) => stream.response));
      await cancel;
      assert.equal((await slow.response).status, 504, 'CONCURRENT_SLOW_EXPECTED_504');
      for (let i = 0; i < streams.length; i++) {
        assert.equal(responses[i].status, 200, 'CONCURRENT_STREAM_EXPECTED_200');
        await ctx.assertDispatch({ id: streams[i].id }, 1, 0, body);
      }
      await ctx.assertDispatch({ id: slow.id }, 1, 0, Buffer.from('ok'));
      assert.equal((await ctx.request()).status, 200, 'CONCURRENT_RECOVERY_EXPECTED_200');
      return { streams: streams.length, acceptedBytesEach: body.length, before, during, after: await memory() };
    } finally {
      for (const stream of [...streams, slow]) stream.req.destroy();
    }
  });
}

async function runAzure() {
  const commit = await assertFrozenCheckout();
  const root = await realpath(RUNTIME_ROOT);
  assert.equal(root.replaceAll('\\', '/').toLowerCase(), RUNTIME_ROOT.toLowerCase());
  const dir = await mkdtemp(join(root, 'run-a3-'));
  const report = { phase: 'A3.2', evidenceLevel: 'E1_LINUX_TARGET_SYNTHETIC_INGRESS', commit, startedAtUtc: new Date().toISOString(),
    hostPort: HOST_PORT, checks: [], cleanup: [], modelOrBiometricPipelineRun: false };
  const markers = [];
  let failed = false;
  async function check(name, fn) {
    try {
      const metrics = await fn();
      report.checks.push({ name, status: 'PASS', ...(metrics ? { metrics } : {}) });
      console.log('[PASS] ' + name);
    } catch (error) {
      report.checks.push({ name, status: 'FAIL', kind: error.code ?? error.name });
      throw error;
    }
  }
  try {
    const ssh = await createSshHarness(REPO);
    const preflightId = randomBytes(8).toString('hex');
    await check('Approved Linux host and isolated resource baseline', async () => {
      report.host = await ssh.call('preflight', preflightId);
      assertResourceBudget({ availableMemoryBytes: report.host.memAvailableBytes, availableDiskBytes: report.host.diskAvailableBytes });
      assert.equal(report.host.swapEnabled, false);
    });
    const certs = await issueCertificates(dir);
    await check('Approved pinned images available', async () => {
      const images = await ssh.call('pull', preflightId);
      report.images = images.images;
    });
    const runPhase = async (name, options, fn) => {
      const id = randomBytes(8).toString('hex');
      const cleanup = { phase: name, runId: id, remote: false, localTunnel: false };
      report.cleanup.push(cleanup);
      let tunnel;
      let started = false;
      let originalFailure;
      try {
        await ssh.call('start', id, {
          hostPort: HOST_PORT, config: renderLinuxConfig(options), dual: Boolean(options.dual),
          primaryDown: options.upstream1?.endsWith(':18082') ?? false,
          certPem: certs[options.expired ? 'expired.crt' : 'server.crt'],
          keyPem: certs['server.key'],
        });
        started = true;
        tunnel = await ssh.openTunnel();
        cleanup.ownedTunnel = { port: tunnel.port, pid: tunnel.pid };
        await fn(scenarioClient(ssh, id, tunnel, certs['ca.crt']));
        await check(name + ' runtime, spill and log observations', async () => assertRuntime(await ssh.call('stop', id), options, markers));
      } catch (error) {
        originalFailure = error;
        report.checks.push({ name: name + ' phase completion', status: 'FAIL', kind: error.code ?? error.name });
      } finally {
        const cleanupErrors = [];
        try {
          if (tunnel) await tunnel.close();
          cleanup.localTunnel = true;
        } catch (error) { cleanupErrors.push(error); }
        try {
          const retired = await ssh.call('cleanup', id);
          assert.equal(retired.foreignUnchanged, true);
          assert.equal(retired.portReleased, true);
          assert(retired.stage !== 'absent' || (!started && originalFailure?.action === 'start'),
            'START_RESULT_AND_REMOTE_RETIREMENT_UNVERIFIED');
          cleanup.remote = true;
          cleanup.removed = retired.removed;
        } catch (error) { cleanupErrors.push(error); }
        if (cleanupErrors.length) {
          cleanup.failure = 'RUN_CLEANUP_UNVERIFIED';
          cleanup.failureCode = cleanupFailureCode(cleanupErrors[0]);
        }
      }
      if (originalFailure) throw originalFailure;
      if (cleanup.failure) throw new Error(cleanup.failure);
    };

    await runPhase('single', {}, (ctx) => sweepSingle(ctx, certs, check, markers));
    await runPhase('expired', { expired: true }, (ctx) => check('Expired certificate rejected', () =>
      assert.rejects(ctx.request(), { code: 'CERT_HAS_EXPIRED' })));
    // Generic multipart keeps A1 buffering, so its observations must never be merged with face no-spill evidence.
    await runPhase('generic-material', { materialOnly: true }, (ctx) => check('4 MiB material bytes on the generic route', async () => {
      const material = Buffer.alloc(4 * MIB, 0x4d);
      const data = buildMultipart([{ name: 'file', data: material, filename: 'material.bin', mime: 'application/octet-stream' }]);
      const result = await ctx.request({ path: '/api/applications/7/materials', method: 'POST', body: data.body,
        headers: { 'content-type': data.type } });
      assert.equal(result.status, 200); // Synthetic receiver; A1 proves the real application 201.
      const rec = (await ctx.assertDispatch(result, 1, 0, data.body)).primary[0];
      assert.equal(rec.headers.contentType, 'multipart/form-data');
      assert.equal(rec.headers.contentTypeSha256, sha256(data.type));
      return { materialBytes: material.length, materialBodyBytes: data.body.length };
    }));
    await runPhase('buffer-control', { control: true }, (ctx) => check('Buffered control observes temp events before dispatch', async () => {
      const body = Buffer.alloc(2 * MIB, 0x62);
      const probe = ctx.begin({ path: UPLOADS[2], method: 'POST', headers: { 'content-length': body.length } });
      try {
        probe.req.write(body.subarray(0, MIB));
        const observed = await waitUntil(async () => {
          const state = await ctx.snapshot();
          return state.sampler.fileEvents > 0 && state.sampler.peakBytes > state.sampler.baselineUsedBytes ? state : null;
        }, 20_000, 'BUFFERED_CONTROL_NOT_OBSERVED');
        assert.equal((await ctx.byCase(probe.id, observed)).primary.length, 0);
        probe.req.end(body.subarray(MIB));
        assert.equal((await probe.response).status, 200);
        await ctx.assertDispatch({ id: probe.id }, 1, 0, body);
        return { spillEventsBeforeEnd: observed.sampler.fileEvents, peakBytesBeforeEnd: observed.sampler.peakBytes, dispatchedBeforeEnd: 0 };
      } finally { probe.req.destroy(); }
    }));
    await runPhase('dual', { dual: true, workerProcesses: 2 }, (ctx) => sweepDual(ctx, check));
    await runPhase('dual-no-primary-listener', { dual: true, upstream1: 'r07a3-u1:18082' }, (ctx) => sweepDual(ctx, check, true));
  } catch (error) {
    failed = true;
    report.failure = { kind: error.code ?? error.name, messageClass: /^[A-Z0-9_]+$/u.test(error.message) ? error.message : undefined };
  } finally {
    try { await recycleRunChild(dir, 'certificate-work'); report.certificatesRecycled = true; }
    catch { report.certificatesRecycled = false; failed = true; }
    report.finishedAtUtc = new Date().toISOString();
    const summary = JSON.stringify(report, null, 2);
    assertReportSafe(summary, markers);
    await writeFile(join(dir, 'summary.json'), summary + '\n', { flag: 'wx' });
    console.log('A3.2 evidence: ' + join(dir, 'summary.json'));
  }
  if (failed) process.exitCode = 1;
}

async function main(args) {
  if (args.length === 0) console.log(JSON.stringify(offlinePlan()));
  else if (args.length === 1 && args[0] === '--run-azure-a3') await runAzure();
  else throw new Error('INVALID_A3_ARGUMENTS');
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('R07-A3 stopped: ' + (/^[A-Z0-9_]+$/u.test(error.message) ? error.message : (error.code ?? error.name)));
    process.exitCode = 1;
  });
}
