import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const MIB = 1024 * 1024;
const writePaths = [
  '/api/me/face/reauth', '/api/me/face/enroll', '/api/me/face/template/update',
  '/api/me/face/revoke', '/api/auth/face/challenge', '/api/auth/face/login',
];

function digest(data) { return createHash('sha256').update(data).digest('hex'); }

async function mock(ctx, name, behavior) {
  const state = { name, requests: [], sockets: new Set() };
  const server = createServer((req, res) => {
    const record = { method: req.method, url: req.url, headers: req.headers, bytes: 0, chunks: 0, hash: createHash('sha256'), ended: false, aborted: false };
    state.requests.push(record);
    req.on('data', (chunk) => {
      record.bytes += chunk.length; record.chunks++; record.hash.update(chunk);
    });
    req.on('aborted', () => { record.aborted = true; });
    req.on('end', () => {
      record.ended = true; record.sha256 = record.hash.digest('hex');
      if (req.headers['x-mock-hold'] === '1') {
        record.release = () => answer(res, 200, Buffer.from(JSON.stringify({ held: true, bytes: record.bytes })));
        return;
      }
      Promise.resolve(behavior ? behavior(req, res, record, state) : undefined).catch(() => { if (!res.destroyed) res.destroy(); });
    });
  });
  server.on('connection', (socket) => { state.sockets.add(socket); socket.on('close', () => state.sockets.delete(socket)); });
  const port = await ctx.loopbackPort();
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); });
  ctx.cleanup(async () => {
    for (const socket of state.sockets) socket.destroy();
    await new Promise((ok) => server.close(() => ok()));
  });
  state.port = port;
  return state;
}

function answer(res, status = 200, body = Buffer.from('{"ok":true}'), headers = {}) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, ...headers });
  res.end(body);
}

function bodyFrom(parts) { return Buffer.concat(parts); }
async function waitNew(ctx, state, before, ms = 5000) {
  await ctx.waitUntil(() => state.requests.length > before, ms, 'MOCK_REQUEST_NOT_OBSERVED');
}
async function waitBytes(ctx, record, bytes, ms = 5000) {
  await ctx.waitUntil(() => record.bytes >= bytes, ms, 'UPSTREAM_BYTES_NOT_OBSERVED');
}
export async function runEdgeMatrix(ctx) {
  const primary = await mock(ctx, 'primary', (_req, res, record) => {
    const fault = _req.headers['x-mock-fault'];
    if (fault === 'disconnect') { res.socket.destroy(); return; }
    if (fault === '502') return answer(res, 502, Buffer.from('<html>bad gateway</html>'), { 'content-type': 'text/html' });
    if (fault === '503') return answer(res, 503, Buffer.from('<html>unavailable</html>'), { 'content-type': 'text/html' });
    if (fault === 'timeout') return;
    if (record.url.startsWith('/api/redirect/')) {
      const status = Number(record.url.split('/')[3]);
      // This origin matches the proxy_pass upstream, so the assertion below detects rewriting.
      return answer(res, status, Buffer.from('redirect'), { location: `http://face_backend/api/target/${status}` });
    }
    answer(res, 200, Buffer.from(JSON.stringify({ ok: true, url: record.url, bytes: record.bytes })));
  });
  const second = await mock(ctx, 'backup', (_req, res, record) => answer(res, 200, Buffer.from(JSON.stringify({ backup: true, url: record.url }))));
  const single = await ctx.nginxFor({ upstream1: primary.port, name: 'edge-single' });
  const dirs = [single.dir + '/temp/client', single.dir + '/temp/proxy'].map((dir) => ctx.watchDir(dir));
  for (const watcher of dirs) ctx.cleanup(async () => { watcher.stop(); });

  await ctx.check('TLS 1.2 and 1.3 plus exact certificate rejection codes', async () => {
    const p12 = await ctx.request({ port: single.port, path: '/api/health', tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } });
    const p13 = await ctx.request({ port: single.port, path: '/api/health', tls: { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' } });
    assert.equal(p12.status, 200); assert.equal(p12.tlsProtocol, 'TLSv1.2');
    assert.equal(p13.status, 200); assert.equal(p13.tlsProtocol, 'TLSv1.3');
    const rejected = async (options, code) => {
      let caught;
      try { await ctx.request(options); } catch (error) { caught = error; }
      assert(caught, 'TLS_FAILURE_EXPECTED'); assert.equal(caught.code, code);
    };
    await rejected({ port: single.port, tls: { servername: 'wrong.invalid' } }, 'ERR_TLS_CERT_ALTNAME_INVALID');
    await rejected({ port: single.port, tls: { ca: ctx.untrustedCA } }, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    const expired = await ctx.nginxFor({ upstream1: primary.port, name: 'tls-expired', certificate: 'expired.crt' });
    await rejected({ port: expired.port }, 'CERT_HAS_EXPIRED');
    return { protocols: [p12.tlsProtocol, p13.tlsProtocol], rejected: ['ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED'] };
  });

  await ctx.check('Ingress overwrites forwarding headers, emits trace ID and preserves upload bytes', async () => {
    const sentinel = `R07_SECRET_${randomBytes(18).toString('hex')}`; ctx.secret(sentinel);
    const payload = Buffer.from(`raw-bytes:${sentinel}:\u0000tail`);
    const result = await ctx.request({ port: single.port, path: `/api/auth/face/login?${sentinel}=1`, method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': payload.length,
        'x-forwarded-for': `198.51.100.88, ${sentinel}`, forwarded: `for=198.51.100.88;token=${sentinel}`,
        'x-forwarded-proto': 'http', 'x-trace-id': sentinel, 'x-real-ip': sentinel }, body: payload });
    assert.equal(result.status, 200);
    const rec = primary.requests.at(-1);
    assert.equal(rec.url, `/api/auth/face/login?${sentinel}=1`); assert.equal(rec.bytes, payload.length); assert.equal(rec.sha256, digest(payload));
    assert.equal(rec.headers['x-forwarded-for'], '127.0.0.1');
    assert.equal(rec.headers.forwarded, undefined); assert.equal(rec.headers['x-real-ip'], '127.0.0.1');
    assert.equal(rec.headers['x-forwarded-proto'], 'https'); assert.equal(rec.headers['content-type'], 'application/octet-stream');
    assert.notEqual(rec.headers['x-trace-id'], sentinel); assert.match(rec.headers['x-trace-id'], /^[0-9a-f]{32}$/iu);
    assert.equal(result.headers['x-trace-id'], rec.headers['x-trace-id']);
    assert.equal(result.headers['cache-control'], 'no-store');
    return { bytes: rec.bytes, sha256: rec.sha256, forwardedOverwritten: true, clientTraceReplaced: true };
  });

  await ctx.check('Canonical percent, duplicate slash and dot paths reach exact canonical endpoint', async () => {
    const spellings = ['/%61pi/auth/face/login', '/api/auth/face/%6cogin', '//api//auth//face//login', '/api/auth/face/./login'];
    const observed = [];
    for (const path of spellings) {
      const body = Buffer.from(`canonical-${observed.length}`);
      const response = await ctx.request({ port: single.port, path, method: 'POST', headers: { 'content-length': body.length }, body });
      assert.equal(response.status, 200);
      const record = primary.requests.at(-1); assert.equal(record.url, '/api/auth/face/login');
      assert.equal(record.sha256, digest(body)); observed.push(record.url);
    }
    return { spellings: spellings.length, upstreamCanonicalPath: '/api/auth/face/login' };
  });

  await ctx.check('Exact-case, trailing slash and slash-child variants plus internal/diag are blocked', async () => {
    const before = primary.requests.length;
    const paths = ['/API/auth/face/login', '/api/auth/face/login/', '/api/auth/face/login/child',
      '/api/internal', '/api/internal/', '/internal/', '/diag/', '/api/diag/', '/diagnostics/'];
    const statuses = [];
    for (const path of paths) statuses.push((await ctx.request({ port: single.port, path, method: 'POST', body: 'x' })).status);
    assert(statuses.every((status) => status === 404), 'VARIANT_MUST_BE_EXACT_404');
    assert.equal(primary.requests.length, before, 'BLOCKED_PATH_DISPATCHED_UPSTREAM');
    return { denied: paths.length, status: 404, upstreamDispatches: 0 };
  });

  await ctx.check('Percent, duplicate-slash and dot-path canonical uploads over limit stay 413 without dispatch', async () => {
    const before = primary.requests.length;
    const paths = ['/api/auth/face/%6cogin', '//api//auth//face//login', '/api/auth/face/./login'];
    const payload = Buffer.alloc(3 * MIB + 1, 0x62);
    const statuses = [];
    for (const path of paths) statuses.push((await ctx.request({ port: single.port, path, method: 'POST',
      headers: { 'content-length': payload.length }, body: payload })).status);
    assert(statuses.every((status) => status === 413), 'OVERSIZE_VARIANT_MUST_BE_413');
    assert.equal(primary.requests.length, before, 'OVERSIZE_VARIANT_DISPATCHED_UPSTREAM');
    return { variants: paths.length, status: 413, upstreamDispatches: 0 };
  });

  await ctx.check('Write routes reject non-POST methods with 405 and exact Allow header', async () => {
    const before = primary.requests.length;
    const observed = [];
    for (const path of writePaths) {
      const response = await ctx.request({ port: single.port, path, method: 'GET' });
      assert.equal(response.status, 405); assert.equal(response.headers.allow, 'POST'); observed.push(response.status);
    }
    assert.equal(primary.requests.length, before, 'NON_POST_DISPATCHED_UPSTREAM');
    return { routes: observed.length, status: 405, upstreamDispatches: 0 };
  });

  await ctx.check('3 MiB exact accepted; one byte over rejected without dispatch and non-JSON proxy body', async () => {
    const body = Buffer.alloc(3 * MIB, 0x61); const before = primary.requests.length;
    const accepted = await ctx.request({ port: single.port, path: '/api/auth/face/login', method: 'POST', headers: { 'content-length': body.length }, body });
    assert.equal(accepted.status, 200); const record = primary.requests.at(-1);
    assert.equal(record.bytes, body.length); assert.equal(record.sha256, digest(body));
    const oversize = Buffer.alloc(3 * MIB + 1, 0x62);
    const denied = await ctx.request({ port: single.port, path: '/api/auth/face/login', method: 'POST', headers: { 'content-length': oversize.length }, body: oversize });
    assert.equal(denied.status, 413); assert(!/application\/json/iu.test(denied.headers['content-type'] ?? ''));
    assert.equal(primary.requests.length, before + 1, 'OVERSIZE_DISPATCHED_UPSTREAM');
    return { acceptedBytes: body.length, rejectedBytes: oversize.length, rejectedStatus: denied.status, rejectedContentType: denied.headers['content-type'] ?? 'none' };
  });

  await ctx.check('Known-length, chunked and slow streams arrive before completion with exact bytes', async () => {
    const fixedParts = [Buffer.alloc(40 * 1024, 0x0a), Buffer.alloc(24 * 1024, 0x0b)];
    const fixedBefore = primary.requests.length;
    const fixed = ctx.beginRequest({ port: single.port, path: '/api/auth/face/login', method: 'POST',
      headers: { 'content-length': fixedParts[0].length + fixedParts[1].length } });
    fixed.req.write(fixedParts[0]); await waitNew(ctx, primary, fixedBefore);
    const fixedRecord = primary.requests.at(-1); await waitBytes(ctx, fixedRecord, fixedParts[0].length);
    assert.equal(fixedRecord.ended, false); fixed.req.write(fixedParts[1]);
    await waitBytes(ctx, fixedRecord, fixedParts[0].length + fixedParts[1].length); fixed.req.end();
    assert.equal((await fixed.response).status, 200); assert.equal(fixedRecord.sha256, digest(bodyFrom(fixedParts)));

    const chunkedParts = [Buffer.alloc(64 * 1024, 0x11), Buffer.alloc(32 * 1024, 0x22)];
    const chunkedBefore = primary.requests.length;
    const chunked = ctx.beginRequest({ port: single.port, path: '/api/auth/face/login', method: 'POST', headers: { 'transfer-encoding': 'chunked' } });
    chunked.req.write(chunkedParts[0]); await waitNew(ctx, primary, chunkedBefore);
    const chunkedRecord = primary.requests.at(-1); await waitBytes(ctx, chunkedRecord, chunkedParts[0].length);
    assert.equal(chunkedRecord.ended, false); chunked.req.write(chunkedParts[1]);
    await waitBytes(ctx, chunkedRecord, 96 * 1024); chunked.req.end(); assert.equal((await chunked.response).status, 200);
    assert.equal(chunkedRecord.sha256, digest(bodyFrom(chunkedParts)));
    const slowParts = [Buffer.alloc(96 * 1024, 0x33), Buffer.alloc(48 * 1024, 0x44)];
    const slowBefore = primary.requests.length;
    const slow = ctx.beginRequest({ port: single.port, path: '/api/auth/face/login', method: 'POST', headers: { 'transfer-encoding': 'chunked' } });
    slow.req.write(slowParts[0]); await waitNew(ctx, primary, slowBefore);
    const rec = primary.requests.at(-1); await waitBytes(ctx, rec, slowParts[0].length);
    assert.equal(rec.ended, false, 'UPSTREAM_WAITED_FOR_END_OF_REQUEST');
    slow.req.write(slowParts[1]); await waitBytes(ctx, rec, slowParts[0].length + slowParts[1].length); slow.req.end();
    assert.equal((await slow.response).status, 200); assert.equal(rec.sha256, digest(bodyFrom(slowParts)));
    return { chunkedBytes: 96 * 1024, slowBytes: rec.bytes, forwardedBeforeEnd: true, tempFilesSeen: dirs.map((w) => w.sample()) };
  });

  await ctx.check('Client cancellation forwards partial body then aborts without temp files', async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x55);
    const before = primary.requests.length;
    const { req, response } = ctx.beginRequest({ port: single.port, path: '/api/auth/face/login', method: 'POST', headers: { 'content-length': payload.length } });
    void response.catch(() => {}); req.write(payload.subarray(0, 128 * 1024));
    await ctx.waitUntil(() => primary.requests.length > before, 5000, 'CANCEL_REQUEST_NOT_SEEN');
    const rec = primary.requests.at(-1); await waitBytes(ctx, rec, 32 * 1024); req.destroy();
    await ctx.waitUntil(() => rec.aborted || rec.ended, 5000, 'UPSTREAM_CANCEL_NOT_PROPAGATED');
    assert(rec.aborted, 'UPSTREAM_REQUEST_WAS_NOT_ABORTED');
    const counts = dirs.map((w) => w.sample()); assert(counts.every((count) => count === 0), 'INGRESS_TEMP_FILE_OBSERVED');
    return { upstreamBytesBeforeCancel: rec.bytes, upstreamAborted: rec.aborted, tempFilesSeen: counts };
  });

  await ctx.check('Dual upstream: six mutation routes do not replay on 502/503/disconnect/timeout; GET backup works', async () => {
    const dual = await ctx.nginxFor({ upstream1: primary.port, upstream2: second.port, name: 'edge-dual' });
    const dualTemp = [dual.dir + '/temp/client', dual.dir + '/temp/proxy'].map((dir) => ctx.watchDir(dir));
    for (const watcher of dualTemp) ctx.cleanup(async () => { watcher.stop(); });
    const faultCycle = ['disconnect', '502', '503', 'timeout', 'disconnect', '502'];
    const dispatches = [];
    for (let i = 0; i < writePaths.length; i++) {
      const fault = faultCycle[i];
      const primaryBefore = primary.requests.length;
      const secondCountBefore = second.requests.length;
      const payload = Buffer.from('ok');
      const response = await ctx.request({ port: dual.port, path: writePaths[i], method: 'POST',
        headers: { 'content-length': payload.length, 'x-mock-fault': fault }, body: payload, timeout: 16_000 });
      assert.equal(response.status, fault === 'disconnect' ? 502 : fault === 'timeout' ? 504 : Number(fault));
      assert.match(response.headers['cache-control'], /\bno-store\b/u);
      if (fault === 'disconnect' || fault === 'timeout') {
        assert.match(response.headers['content-type'], /^text\/html\b/iu);
        assert.equal(response.json, null);
      }
      assert.equal(primary.requests.length, primaryBefore + 1, 'MUTATION_PRIMARY_DISPATCH_COUNT');
      assert.equal(primary.requests.at(-1).ended, true, 'MUTATION_PRIMARY_BODY_INCOMPLETE');
      assert.equal(primary.requests.at(-1).bytes, payload.length, 'MUTATION_PRIMARY_BODY_BYTES');
      assert.equal(second.requests.length, secondCountBefore, 'MUTATION_RETRIED_ON_BACKUP');
      dispatches.push({ path: writePaths[i], httpStatus: response.status, primary: 1, backup: 0 });
    }
    for (const status of [301, 302, 307]) {
      const prior = second.requests.length;
      const primaryPrior = primary.requests.length;
      const response = await ctx.request({ port: dual.port, path: `/api/redirect/${status}`, method: 'POST', headers: { 'content-length': 2 }, body: 'ok' });
      assert.equal(response.status, status); assert.equal(response.headers.location, `http://face_backend/api/target/${status}`);
      assert.equal(primary.requests.length, primaryPrior + 1);
      assert.equal(primary.requests.at(-1).method, 'POST');
      assert.equal(primary.requests.at(-1).sha256, digest('ok'));
      assert.equal(second.requests.length, prior, 'REDIRECT_FOLLOWED_OR_RETRIED');
    }
    const get = await ctx.request({ port: dual.port, path: '/api/health', headers: { 'x-mock-fault': '503' } });
    assert.equal(get.status, 200); assert.equal(get.json?.backup, true);
    const headBefore = second.requests.length;
    const head = await ctx.request({ port: dual.port, path: '/api/health', method: 'HEAD', headers: { 'x-mock-fault': '503' } });
    assert.equal(head.status, 200); assert.equal(second.requests.length, headBefore + 1, 'HEAD_DID_NOT_USE_BACKUP');
    const beforePost502 = second.requests.length;
    const post502 = await ctx.request({ port: dual.port, path: '/api/ordinary-write', method: 'POST',
      headers: { 'content-length': 2, 'x-mock-fault': '502' }, body: 'ok' });
    assert.equal(post502.status, 502); assert.equal(second.requests.length, beforePost502, 'POST_502_RETRIED');
    assert(dualTemp.every((watcher) => watcher.sample() === 0), 'DUAL_TEMP_FILE_OBSERVED');
    const closedPort = await ctx.loopbackPort();
    const down = await ctx.nginxFor({ upstream1: closedPort, name: 'edge-primary-down' });
    const downPost = await ctx.request({ port: down.port, path: '/api/auth/face/login', method: 'POST',
      headers: { 'content-length': 2 }, body: 'ok' });
    // Windows can report a closed port after connect timeout rather than immediate refusal.
    assert([502, 504].includes(downPost.status), 'CLOSED_PRIMARY_POST_STATUS');
    assert.match(downPost.headers['content-type'], /^text\/html\b/iu);
    const downDual = await ctx.nginxFor({ upstream1: closedPort, upstream2: second.port, name: 'edge-primary-down-dual' });
    const downGet = await ctx.request({ port: downDual.port, path: '/api/health' });
    const downHead = await ctx.request({ port: downDual.port, path: '/api/health', method: 'HEAD' });
    assert.equal(downGet.status, 200); assert.equal(downGet.json?.backup, true);
    assert.equal(downHead.status, 200);
    const beforeDownWrite = second.requests.length;
    const downWrite = await ctx.request({ port: downDual.port, path: '/api/auth/face/login', method: 'POST',
      headers: { 'content-length': 2 }, body: 'ok' });
    assert([502, 504].includes(downWrite.status), 'DOWN_PRIMARY_WRITE_STATUS');
    assert.match(downWrite.headers['content-type'], /^text\/html\b/iu);
    assert.equal(second.requests.length, beforeDownWrite, 'DOWN_PRIMARY_WRITE_REPLAYED_TO_BACKUP');
    return { mutationRoutes: writePaths.length, mutationFaults: faultCycle, dispatches, backupGet: get.status,
      backupHead: head.status, redirects: [301, 302, 307], ordinaryWrite502: post502.status,
      noListenerPost: downPost.status, closedPrimaryGet: downGet.status, closedPrimaryHead: downHead.status, closedPrimaryPost: downWrite.status,
      secondMutationRequests: 0, dualTempFilesSeen: 0 };
  });

  await ctx.check('Buffering control observes temp-file creation on the same target', async () => {
    const control = await ctx.nginxFor({ upstream1: primary.port, name: 'buffer-control', control: true });
    const watchers = [control.dir + '/temp/client', control.dir + '/temp/proxy'].map((dir) => ctx.watchDir(dir));
    for (const watcher of watchers) ctx.cleanup(async () => { watcher.stop(); });
    const body = Buffer.alloc(2 * MIB, 0x66);
    const starts = primary.requests.length;
    const { req, response } = ctx.beginRequest({ port: control.port, path: '/api/auth/face/login',
      method: 'POST', headers: { 'content-length': body.length } });
    try {
      req.write(body.subarray(0, MIB));
      await ctx.waitUntil(() => watchers[0].sample() > 0, 4000, 'BUFFER_CONTROL_DID_NOT_CREATE_TEMP_FILE');
      assert.equal(primary.requests.length, starts, 'BUFFERED_CONTROL_DISPATCHED_BEFORE_END');
      req.end(body.subarray(MIB));
      assert.equal((await response).status, 200);
      assert.equal(primary.requests.at(-1).sha256, digest(body));
      const counts = watchers.map((w) => w.sample());
      assert(counts[0] > 0 && counts[1] === 0);
      return { bodyBytes: body.length, clientTempEntries: counts[0], proxyTempEntries: counts[1], upstreamBeforeEnd: 0 };
    } finally { if (!req.writableEnded) req.destroy(); }
  });

  await ctx.check('Concurrent near-limit streams, cancellation and timeout stay bounded and clean up', async () => {
    const before = await ctx.resourceSample();
    const count = 6; const body = Buffer.alloc(3 * MIB - 1, 0x77);
    const baseCount = primary.requests.length;
    const requests = Array.from({ length: count }, () => ctx.request({ port: single.port, path: '/api/auth/face/login', method: 'POST',
      headers: { 'content-length': body.length, 'x-mock-hold': '1' }, body }));
    for (const promise of requests) void promise.catch(() => {});
    await ctx.waitUntil(() => primary.requests.length >= baseCount + count
      && primary.requests.slice(baseCount, baseCount + count).every((r) => r.ended && typeof r.release === 'function'), 8000, 'CONCURRENT_NEAR_LIMITS_NOT_HELD');
    const held = primary.requests.slice(baseCount, baseCount + count);

    const timeoutReq = ctx.beginRequest({ port: single.port, path: '/api/auth/face/login', method: 'POST', timeout: 16_000,
      headers: { 'content-length': 64 * 1024, 'x-mock-fault': 'timeout' } });
    timeoutReq.req.end(Buffer.alloc(64 * 1024, 0x78));
    await ctx.waitUntil(() => primary.requests.some((r) => r.url === '/api/auth/face/login' && r.ended && r.headers['x-mock-fault'] === 'timeout'), 5000, 'UPSTREAM_TIMEOUT_NOT_STARTED');

    const cancelBefore = primary.requests.length;
    const cancelReq = ctx.beginRequest({ port: single.port, path: '/api/auth/face/login', method: 'POST',
      headers: { 'content-length': MIB } });
    cancelReq.req.write(Buffer.alloc(128 * 1024, 0x79));
    await waitNew(ctx, primary, cancelBefore);
    const cancelRecord = primary.requests.at(-1); await waitBytes(ctx, cancelRecord, 32 * 1024); cancelReq.req.destroy();
    await ctx.waitUntil(() => cancelRecord.aborted, 5000, 'CONCURRENT_CANCEL_NOT_PROPAGATED');
    if (ctx.javaHealth) assert.equal(await ctx.javaHealth(), 200, 'JAVA_HEALTH_DURING_EDGE_PRESSURE');
    const during = await ctx.resourceSample();
    assert(held.every((r) => !r.releaseCalled), 'HELD_REQUEST_RELEASED_TOO_EARLY');
    for (const record of held) { record.releaseCalled = true; record.release(); }
    const timeoutResponse = await timeoutReq.response;
    assert.equal(timeoutResponse.status, 504, 'UPSTREAM_TIMEOUT_NOT_504');
    const responses = await Promise.all(requests); assert(responses.every((r) => r.status === 200));
    assert(during.length >= 2 && during.every((row) => row.workingSetBytes < 1024 * MIB && row.privateBytes < 1024 * MIB), 'RESOURCE_BOUND_EXCEEDED');
    const counts = dirs.map((w) => w.sample()); assert(counts.every((n) => n === 0), 'CONCURRENT_TEMP_FILES_OBSERVED');
    const recovered = await ctx.request({ port: single.port, path: '/api/health' }); assert.equal(recovered.status, 200, 'INGRESS_DID_NOT_RECOVER');
    return { concurrentNearLimit: count, bytesEach: body.length, concurrentCancellation: cancelRecord.aborted,
      upstreamTimeoutStatus: timeoutResponse.status, javaHealth: ctx.javaHealth ? 200 : null,
      resourceBefore: before, resourceDuring: during, resourceAfter: await ctx.resourceSample(), tempFilesSeen: counts, recovered: recovered.status };
  });
}
