import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { rejectProxy } from '../p2-d2-guide-assets/run_p2_d2_verification.mjs';
import { startDiagnosticsBridge, validateLoopbackUpstream } from './diag-bridge-server.mjs';

const PYTHON_CWD = fileURLToPath(new URL('../../../services/face-auth/', import.meta.url));
const WINDOWS_VENV = 'D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe';
const GATES = ['quality', 'directionAndAction', 'continuity', 'passivePad', 'alignmentAndEmbedding'];

async function startFixture(token) {
  const python = process.env.FACE_DIAG_PYTHON ?? (existsSync(WINDOWS_VENV) ? WINDOWS_VENV : 'python');
  const child = spawn(python, ['-B', '-m', 'tools.p2_d4_diagnostics.diag_server', '--synthetic-fixture', '--port', '0'],
    { cwd: PYTHON_CWD, env: { ...process.env, FACE_DIAG_TOKEN: token, PYTHONUNBUFFERED: '1' }, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.resume(); // Never print subprocess exception text or environment data.
  let stopped = false;
  const exited = new Promise((resolve) => child.once('close', () => { stopped = true; resolve(); }));
  async function close() {
    if (!stopped) child.kill();
    let timer;
    try {
      await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
      if (!stopped) { child.kill('SIGKILL'); await exited; }
    } finally { clearTimeout(timer); }
  }
  try {
    const url = await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('D4_FIXTURE_START_TIMEOUT')), 15_000);
      child.on('error', () => { clearTimeout(timeout); reject(new Error('D4_FIXTURE_SPAWN_FAILED')); });
      child.once('close', () => { clearTimeout(timeout); reject(new Error('D4_FIXTURE_EXITED')); });
      child.stdout.on('data', (chunk) => {
        if (output.length > 2048) { clearTimeout(timeout); reject(new Error('D4_FIXTURE_START_BAD_OUTPUT')); return; }
        output += chunk.toString('utf8');
        const match = /(?:^|\r?\n)(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\r?\n/u.exec(output);
        if (match) { clearTimeout(timeout); child.stdout.removeAllListeners('data'); child.stdout.resume(); resolve(match[1]); }
      });
    });
    validateLoopbackUpstream(url);
    return { url, close };
  } catch (error) { await close(); throw error; }
}

/** @param {import('@playwright/test').Page} page */
async function waitState(page, expected) {
  const event = await page.waitForFunction((state) => {
    const actual = document.querySelector('#state')?.textContent;
    return (actual === state || ['ERROR', 'TIMEOUT'].includes(actual)) && { actual, hint: document.querySelector('#hint')?.dataset.code };
  }, expected, { timeout: 28_000 });
  const result = await event.jsonValue();
  assert.equal(result.actual, expected, `D4_STATE_${result.actual}_${result.hint}_INSTEAD_OF_${expected}`);
}

async function waitForListener(url) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try { return await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(500) }); }
    catch { await new Promise((resolve) => setTimeout(resolve, 75)); }
  }
  throw new Error('D4_FIXTURE_NOT_LISTENING');
}

function addBrowserAudit() {
  const camera = { calls: 0 };
  const audit = { camera, csp: [], decoded: [], inferred: [], closed: [] };
  globalThis.d4VerificationAudit = audit;
  addEventListener('securitypolicyviolation', (event) => audit.csp.push(event.effectiveDirective));
  if (navigator.mediaDevices) {
    navigator.mediaDevices.getUserMedia = () => {
      camera.calls++;
      return Promise.reject(new Error('D4_VERIFIER_FORBIDS_CAMERA'));
    };
  }

  // Associate the encoded JPEG bytes with the bitmap then follow the adapter's bitmap copy
  // into an actual Worker detect reply. Retain only temporary hashes of synthetic bytes.
  const decoded = new WeakMap();
  const bitmaps = new WeakMap();
  const bitmap = globalThis.createImageBitmap.bind(globalThis);
  globalThis.createImageBitmap = async (source, ...options) => {
    const result = await bitmap(source, ...options);
    if (source instanceof Blob && source.type === 'image/jpeg') {
      const bytes = await source.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, '0')).join('');
      const entry = { hash, bytes: bytes.byteLength, width: result.width, height: result.height };
      decoded.set(result, entry);
      bitmaps.set(result, entry);
      audit.decoded.push(entry);
    } else if (bitmaps.has(source)) bitmaps.set(result, bitmaps.get(source));
    return result;
  };
  const close = ImageBitmap.prototype.close;
  ImageBitmap.prototype.close = function () {
    const entry = decoded.get(this);
    if (entry) { decoded.delete(this); audit.closed.push(entry.hash); }
    return close.call(this);
  };
  const workerRequests = new WeakMap();
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    const entry = message?.command === 'detect' && bitmaps.get(message.payload?.image);
    if (entry) {
      if (!workerRequests.has(this)) {
        const pending = new Map();
        workerRequests.set(this, pending);
        this.addEventListener('message', ({ data }) => {
          if (pending.has(data?.id)) {
            const found = pending.get(data.id);
            pending.delete(data.id);
            if (!data.error && Number.isInteger(data.value?.faceCount)) audit.inferred.push({ ...found, faceCount: data.value.faceCount });
          }
        });
      }
      workerRequests.get(this).set(message.id, entry);
    }
    return post.call(this, message, ...rest);
  };
}

async function verifySubmission(page, action, expected, requests) {
  const before = await page.evaluate(() => ({ decoded: d4VerificationAudit.decoded.length, inferred: d4VerificationAudit.inferred.length,
    closed: d4VerificationAudit.closed.length }));
  const count = requests.length;
  await page.locator('#action').selectOption(action);
  await page.locator('#start').click();
  await waitState(page, 'CONFIRM');
  assert.match(await page.locator('#upstream').textContent(), /SYNTHETIC_FIXTURE/u);
  assert.equal(await page.locator('#progress').getAttribute('data-count'), '6');
  assert.match(await page.locator('#preview').getAttribute('src'), /^blob:/u);
  assert.equal(await page.locator('#state').getAttribute('data-capture-active'), 'false');
  assert.equal(requests.length, count, 'D4_UNCONFIRMED_UPLOAD');
  await page.locator('#confirm').click();
  await waitState(page, 'RESULT');
  assert.equal(requests.length, count + 1, 'D4_DUPLICATE_UPLOAD');
  const receipt = JSON.parse(await page.locator('#result').textContent());
  const summary = JSON.parse(await page.locator('#client-summary').textContent());
  assert.equal(receipt.overallStatus, expected);
  await expect(page.locator('#result-card .backend-outcome')).toHaveAttribute('data-gate-outcome', expected);
  await expect(page.locator('#result-card .result-versions')).toContainText('p2-d4-strict-same-frame-v1');
  await expect(page.locator('#result-card [data-axis="faceCount"]')).toContainText('必需一致');
  await expect(page.locator('#result-card [data-axis="stageClass"]')).toContainText('必需一致');
  await expect(page.locator('#result-card [data-axis="directionSign"]')).toContainText('必需一致');
  assert.deepEqual(Object.keys(receipt.gates).sort(), [...GATES].sort());
  assert.deepEqual(GATES.map((gate) => receipt.gates[gate].status), expected === 'PASS' ? Array(5).fill('PASS')
    : ['PASS', 'FAIL', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN']);
  if (expected === 'REJECT') assert.equal(receipt.publicErrorCode, 'LIVENESS_FAILED');
  assert(receipt.sameFrameComparison && typeof receipt.sameFrameComparison === 'object', 'D4_NO_SAME_FRAME_COMPARISON');
  assert.equal(summary.length, 6, 'D4_CLIENT_SUMMARY_SIZE');
  for (const [frameIndex, sample] of summary.entries()) {
    assert.equal(sample.frameIndex, frameIndex);
    assert.equal(sample.faceCount, 1);
    assert(sample.width <= 640 && sample.height <= 480);
    assert(sample.bytes <= 204800);
    assert.equal(sample.stageClass, frameIndex === 2 || frameIndex === 3 ? 'TARGET_TURN' : 'FRONTAL');
    if (frameIndex === 2 || frameIndex === 3) {
      assert.equal(Math.sign(sample.rawPose.yaw), action === 'TURN_LEFT' ? 1 : -1, 'D4_WRONG_IMAGE_AXIS_SIGN');
    }
  }

  const request = requests.at(-1);
  assert.equal(request.headers()['x-face-diag-token'], undefined);
  const bytes = request.postDataBuffer();
  assert(bytes, 'D4_MISSING_MULTIPART_BYTES');
  const submitted = await new Response(bytes, { headers: { 'content-type': request.headers()['content-type'] } }).formData();
  assert.equal(submitted.get('expectedAction'), action);
  assert.deepEqual(JSON.parse(submitted.get('clientSummary')), summary);
  const files = submitted.getAll('frames');
  assert.equal(files.length, 6);
  const hashes = await Promise.all(files.map(async (file, index) => {
    assert.equal(file.name, `frame-00${index}.jpg`);
    assert.equal(file.type, 'image/jpeg');
    assert.equal(file.size, summary[index].bytes);
    const data = new Uint8Array(await file.arrayBuffer());
    assert.deepEqual([...data.slice(0, 3)], [255, 216, 255]);
    return createHash('sha256').update(data).digest('hex');
  }));
  const audit = await page.evaluate(({ decoded, inferred, closed }) => ({
    decoded: d4VerificationAudit.decoded.slice(decoded), inferred: d4VerificationAudit.inferred.slice(inferred),
    closed: d4VerificationAudit.closed.slice(closed),
  }), before);
  assert.deepEqual(audit.decoded, hashes.map((hash, i) => ({ hash, bytes: summary[i].bytes, width: summary[i].width, height: summary[i].height })));
  assert.deepEqual(audit.inferred, audit.decoded.map((datum, index) => ({ ...datum, faceCount: summary[index].faceCount })));
  assert.deepEqual(audit.closed, hashes);
  await page.waitForFunction(() => !document.querySelector('#preview')?.hasAttribute('src'));
  await expect.poll(() => page.workers().length, { timeout: 1500, message: 'D4_WORKER_NOT_RELEASED' }).toBe(0);
  return { action, overallStatus: receipt.overallStatus, gateStatuses: GATES.map((gate) => receipt.gates[gate].status),
    jpegDecoded: hashes.length, jpegReinferred: audit.inferred.length, jpegReleased: audit.closed.length,
    exactSubmittedJpegs: true, compared: true };
}

async function verifyInterruptedStart(context, origin) {
  const page = await context.newPage();
  const open = { allowCamera: true, evidenceId: 'fixture.jsonl', calibration: { nextAction: 'TURN_LEFT' } };
  await page.route('**/bridge/config', route => route.fulfill({ json: open }));
  await page.route('**/bridge/calibration/page', route => route.fulfill({ json: open }));
  await page.route('**/bridge/diag/health', route => route.fulfill({ json: { status: 'UP', mode: 'ISOLATED_MODELS' } }));
  await page.route('**/bridge/calibration/stop', route => route.abort('failed'));
  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, options) => url === '/bridge/calibration/start' ? new Promise(resolve => {
      // Simulate a late acknowledgement even after the caller aborts the request.
      window.d4ReleaseStart = () => resolve(new Response(JSON.stringify({ allowCamera: true, evidenceId: 'fixture.jsonl',
        calibration: { nextAction: null, captureInProgress: true } })));
    }) : realFetch(url, options);
  });
  try {
    await page.goto(origin);
    await page.locator('#approval').check();
    await page.locator('#camera').click();
    await page.waitForFunction(() => typeof window.d4ReleaseStart === 'function');
    await page.locator('#stop-calibration').click();
    await page.evaluate(async () => { window.d4ReleaseStart(); await new Promise(requestAnimationFrame); });
    await page.locator('#approval').check();
    assert(await page.locator('#camera').isDisabled(), 'D4_STOPPED_PAGE_REARMED');
    assert.match(await page.locator('#evidence').textContent(), /OPERATOR_DIRECTION_MISMATCH/u);
    assert.equal(await page.evaluate(() => d4VerificationAudit.camera.calls), 0, 'D4_CAMERA_OPENED_AFTER_STOP');
    assert.equal(page.workers().length, 0, 'D4_WORKER_STARTED_AFTER_STOP');
    return { lostStopNotification: true, lateStartIgnored: true, cameraCalls: 0 };
  } finally { await page.close(); }
}

async function verify() {
  const token = randomBytes(32).toString('base64url');
  const invalid = ['http://192.0.2.1:8879', 'http://localhost:8879', 'http://127.1:8879', 'http://127.0.0.1:8879@192.0.2.1:80',
    'http://127.0.0.1:8879/anything', 'https://127.0.0.1:8879'];
  for (const upstream of invalid) await assert.rejects(startDiagnosticsBridge({ upstream, token }), /D4_UPSTREAM_MUST_BE_IPV4_LOOPBACK/u);

  const fixture = await startFixture(token);
  let bridge;
  let proxy;
  let browser;
  try {
    const direct = await waitForListener(`${fixture.url}/diag/v1/health`);
    assert.equal(direct.status, 401, 'D4_FIXTURE_AUTH_NOT_ENFORCED');
    const bridgeApp = bridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token });
    const health = await fetch(`${bridge.origin}/bridge/diag/health`, { redirect: 'error' });
    assert.equal(health.status, 200, 'D4_BRIDGE_DID_NOT_AUTHENTICATE');
    assert.equal((await health.json()).mode, 'SYNTHETIC_FIXTURE');
    proxy = await rejectProxy();
    const loopback = new URL(bridge.origin);
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
      `--proxy-server=${proxy.origin}`, `--proxy-bypass-list=<-loopback>;${loopback.host}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-quic',
    ] });
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    const external = [];
    const sensitiveHeaders = [];
    const requests = [];
    const captureAssets = new Set();
    let sameOrigin = 0;
    context.on('request', (req) => {
      const url = new URL(req.url());
      if (url.origin !== bridge.origin && !['blob:', 'data:'].includes(url.protocol)) external.push('NON_BRIDGE_REQUEST');
      if (url.origin !== bridge.origin) return;
      sameOrigin++;
      if (url.pathname.startsWith('/assets/mediapipe/')) captureAssets.add(url.pathname);
      if (req.headers()['x-face-diag-token'] || req.headers().authorization || req.url().includes(token)) sensitiveHeaders.push('TOKEN_HEADER');
      if (req.method() === 'POST' && url.pathname === '/bridge/diag/analyze') requests.push(req);
    });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === bridgeApp.origin
      ? route.continue() : route.abort('blockedbyclient'));
    await context.addInitScript(addBrowserAudit);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', () => pageErrors.push('UNHANDLED_PAGE_ERROR'));
    page.on('crash', () => pageErrors.push('PAGE_CRASH'));
    const entry = await page.goto(bridge.origin);
    assert.equal(entry.status(), 200);
    assert.match(entry.headers()['content-security-policy'], /script-src 'self' 'wasm-unsafe-eval'/u);
    assert.match(entry.headers()['content-security-policy'], /connect-src 'self'/u);
    assert.equal(entry.headers()['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert(await page.locator('#camera').isDisabled(), 'D4_CAMERA_BUTTON_AVAILABLE_WHEN_DISABLED');
    assert.equal(await page.locator('#canvas').evaluate(e => getComputedStyle(e).transform), 'none');
    assert.equal(await page.locator('#video').evaluate(e => getComputedStyle(e).transform), 'none');
    assert.match(await page.locator('#viewfinder').getAttribute('aria-label'), /^非镜像/u);

    await page.locator('.nav-tab[data-module="B_LIVENESS"]').click();
    await expect(page.locator('#module-placeholder-panel')).toBeVisible();
    await expect(page.locator('#module-placeholder-panel')).toContainText('EXPLORATORY');
    await expect(page.locator('#start')).toBeHidden();
    await page.locator('.nav-tab[data-module="C_ENROLL_VERIFY"]').click();
    await expect(page.locator('#module-placeholder-panel')).toBeVisible();
    await expect(page.locator('#module-placeholder-panel')).toContainText(/自由调试|EXPLORATORY/u);
    await expect(page.locator('#start')).toBeHidden();
    const strictIdentity = await page.evaluate(() => fetch('/bridge/diag/identity/template/status').then((r) => r.status));
    assert.equal(strictIdentity, 404);
    await page.locator('.nav-tab[data-module="A_POSE_CAPTURE"]').click();

    const cases = [await verifySubmission(page, 'TURN_LEFT', 'PASS', requests),
      await verifySubmission(page, 'TURN_RIGHT', 'REJECT', requests)];
    await expect(page.locator('#meta-diagnostic-rule')).toHaveText('p2-d4-strict-same-frame-v1');
    await expect(page.locator('#diagnostic-rule-status')).toBeHidden();
    await page.locator('#scenario').selectOption('track-break');
    await page.locator('#action').selectOption('TURN_LEFT');
    const beforeEpoch = Number(await page.locator('#state').getAttribute('data-epoch'));
    await page.locator('#start').click();
    await page.waitForFunction(() => Number(document.querySelector('#state')?.dataset.trackResets) > 0, null, { timeout: 15_000 });
    const reset = await page.locator('#state').evaluate((node) => ({ epoch: Number(node.dataset.epoch),
      previouslyRetained: Number(node.dataset.lastResetRetained), remaining: Number(node.dataset.lastResetFrames) }));
    assert(reset.epoch > beforeEpoch + 1 && reset.previouslyRetained > 0 && reset.remaining === 0, 'D4_TRACK_BREAK_DID_NOT_CLEAR');
    await page.locator('#cancel').click();
    await waitState(page, 'CANCELLED');
    await page.waitForFunction(() => document.querySelector('#state')?.dataset.captureActive === 'false');
    assert.equal(requests.length, 2, 'D4_TRACK_BREAK_UPLOADED');
    await expect.poll(() => page.workers().length, { timeout: 1500, message: 'D4_CANCELLED_WORKER_NOT_RELEASED' }).toBe(0);
    cases.push({ trackBreakCleared: true, previouslyRetained: reset.previouslyRetained, remaining: reset.remaining,
      noUpload: true, resourcesReleased: true });

    const storage = await page.evaluate(async () => ({
      localStorage: localStorage.length, sessionStorage: sessionStorage.length,
      indexedDB: (await indexedDB.databases()).length, cacheStorage: (await caches.keys()).length,
      cameraCalls: d4VerificationAudit.camera.calls, cspViolations: d4VerificationAudit.csp,
    }));
    assert.deepEqual(storage, { localStorage: 0, sessionStorage: 0, indexedDB: 0, cacheStorage: 0, cameraCalls: 0, cspViolations: [] });
    assert.deepEqual(await context.cookies(), []);
    assert(!((await page.content()).includes(token)), 'D4_TOKEN_IN_BROWSER');
    assert.deepEqual(sensitiveHeaders, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);
    assert(captureAssets.has('/assets/mediapipe/face_landmarker.task'));
    assert([...captureAssets].some((asset) => asset.endsWith('.wasm')));
    const interruptedStart = await verifyInterruptedStart(context, bridge.origin);
    const report = { status: 'PASS', browser: browser.version(), cases, storage, pageErrors: pageErrors.length,
      sameOriginRequests: sameOrigin, externalRequests: 0, externalForwarded: 0,
      browserBackgroundDenied: proxy.blocked.length, unsafeUpstreamsRejected: invalid.length,
      bridgeInjectedToken: true, browserTokenExposures: sensitiveHeaders.length, mediaPipeAssets: [...captureAssets], interruptedStart };
    await context.close();
    return report;
  } finally {
    try { await browser?.close(); } finally {
      try { await proxy?.close(); } finally {
        try { await bridge?.close(); } finally { await fixture.close(); }
      }
    }
  }
}

try { console.log(JSON.stringify(await verify(), null, 2)); }
catch (error) {
  // Only the test's fixed failure codes are printed, never browser contents, request bytes, or tokens.
  const detail = /^D4_[A-Z0-9_]+$/u.test(error?.message ?? '') ? error.message : 'D4_VERIFICATION_FAILED';
  const points = [...(error?.stack ?? '').matchAll(/verify_d4_diagnostics\.mjs:\d+:\d+/gu)].slice(0, 3).map(([point]) => point);
  console.error(`${detail}: ${error?.name ?? 'Error'}${points.length ? ` at ${points.join(' / ')}` : ''}`);
  process.exitCode = 1;
}
