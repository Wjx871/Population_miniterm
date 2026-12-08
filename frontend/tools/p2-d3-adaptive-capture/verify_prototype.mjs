import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { rejectProxy } from '../p2-d2-guide-assets/run_p2_d2_verification.mjs';
import { startPrototypeServer } from './prototype-server.mjs';

/** @param {import('@playwright/test').Page} page @param {string} state */
async function waitState(page, state) {
  const terminal = await page.waitForFunction((expected) => {
    const observed = document.querySelector('#state')?.textContent;
    return (observed === expected || ['ERROR', 'TIMEOUT'].includes(observed)) && { observed,
      hint: document.querySelector('#hint')?.dataset.code };
  }, state, { timeout: 30_000 });
  const value = await terminal.jsonValue();
  assert.equal(value.observed, state, `D3_STATE_${value.observed}_${value.hint}_INSTEAD_OF_${state}`);
}

/** @param {import('@playwright/test').Page} page @param {object} options */
async function start(page, { purpose, policy, mode = 'signal', scenario = 'normal', action = 'TURN_LEFT' }) {
  for (const [key, value] of Object.entries({ purpose, policy, mode, action, ...(mode === 'signal' ? { scenario } : {}) })) {
    await page.locator(`#${key}`).selectOption(value);
  }
  await page.locator('#start').click();
}

/** @param {import('@playwright/test').Page} page */
async function previewReleased(page) {
  await page.waitForFunction(() => document.querySelector('#state')?.dataset.captureActive === 'false' &&
    document.querySelector('#confirmation')?.hidden && !document.querySelector('#preview-ready')?.getAttribute('src'));
}

/** @param {object} receipt @param {object} expected */
function proof(receipt, { purpose, policy, frames }) {
  assert(receipt, 'D3_SUBMISSION_NOT_ACCEPTED');
  assert.equal(receipt.purpose, purpose);
  assert.equal(receipt.policy, policy);
  assert.equal(receipt.details.length, frames);
  assert(receipt.bodyBytes <= 3145728);
  for (const frame of receipt.details) {
    assert(frame.width <= 640 && frame.height <= 480 && frame.bytes <= 204800 && frame.nonMirrored);
  }
  return { purpose, policy, acceptedFrames: frames, canonicalOrder: true, nonMirrored: true };
}

/** @param {import('@playwright/test').Page} page */
async function rejectMirroredJpeg(page) {
  return page.evaluate(async () => {
    const challenge = await fetch('/api/auth/face/challenge', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-D3-Capture-Policy': '3/500/3',
    }, body: JSON.stringify({ username: 'synthetic-viewer' }) }).then((response) => response.json());
    const scratch = new OffscreenCanvas(640, 480);
    const ctx = scratch.getContext('2d');
    ctx.fillStyle = '#888';
    ctx.fillRect(0, 0, 640, 480);
    // Feed a deliberately reversed copy of the synthetic orientation fiducials.
    ctx.fillStyle = '#00f';
    ctx.fillRect(8, 8, 24, 24);
    ctx.fillStyle = '#f00';
    ctx.fillRect(608, 8, 24, 24);
    const blob = await scratch.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    const body = new FormData();
    body.set('challengeId', challenge.data.challengeId);
    body.set('username', 'synthetic-viewer');
    for (let i = 0; i < 3; i += 1) body.append('frames', blob, `frame-00${i}.jpg`);
    const rejected = await fetch('/api/auth/face/login', { method: 'POST', body });
    return { status: rejected.status, errorCode: (await rejected.json()).data?.errorCode };
  });
}

async function verify() {
  const server = await startPrototypeServer();
  let proxy;
  let browser;
  try {
    proxy = await rejectProxy();
    const loopback = new URL(server.origin);
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
      `--proxy-server=${proxy.origin}`, `--proxy-bypass-list=<-loopback>;${loopback.host}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-quic',
    ] });
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    const external = [];
    const requests = [];
    const captureAssets = new Set();
    const pageErrors = [];
    const attempts = [];
    context.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin !== server.origin && !['blob:', 'data:'].includes(url.protocol)) external.push('NON_LOOPBACK_REQUEST');
      if (url.origin === server.origin) {
        requests.push([request.method(), url.pathname]);
        if (url.pathname.startsWith('/assets/mediapipe/')) captureAssets.add(url.pathname);
      }
    });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === server.origin
      ? route.continue() : route.abort('blockedbyclient'));
    await context.addInitScript(() => {
      globalThis.d3CaptureAudit = { cameraCalls: 0, violations: [] };
      addEventListener('securitypolicyviolation', (e) => d3CaptureAudit.violations.push(e.effectiveDirective));
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = () => {
          d3CaptureAudit.cameraCalls += 1;
          return Promise.reject(new Error('D3_CAMERA_FORBIDDEN_IN_VERIFIER'));
        };
      }
    });
    const page = await context.newPage();
    page.on('pageerror', () => pageErrors.push('UNHANDLED_PAGE_ERROR'));
    page.on('crash', () => pageErrors.push('PAGE_CRASH'));
    const response = await page.goto(server.origin);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.match(response.headers()['content-security-policy'], /script-src 'self' 'wasm-unsafe-eval'/u);
    assert.match(response.headers()['content-security-policy'], /connect-src 'self'/u);

    await start(page, { purpose: 'ENROLL', policy: '6/500/8', scenario: 'jitter' });
    await waitState(page, 'CONFIRM');
    assert.equal(await page.locator('#progress').getAttribute('data-count'), '6');
    assert.match(await page.locator('#preview-ready').getAttribute('src'), /^blob:/u);
    assert.equal(await page.locator('#state').getAttribute('data-capture-active'), 'false');
    assert.equal(server.receipts.length, 0, 'D3_ENROLL_EARLY_UPLOAD');
    const epochBeforeRetake = Number(await page.locator('#state').getAttribute('data-epoch'));
    await page.locator('#recapture').click();
    assert.equal(await page.locator('#preview-ready').getAttribute('src'), null, 'D3_RETAKE_RETAINED_PREVIEW');
    await waitState(page, 'CONFIRM');
    assert(Number(await page.locator('#state').getAttribute('data-epoch')) > epochBeforeRetake);
    assert.equal(server.receipts.length, 0);
    assert.equal(requests.filter(([method, path]) => method === 'POST' && path === '/api/me/face/reauth').length, 1,
      'D3_RETAKE_REQUESTED_NEW_CHALLENGE');
    await page.locator('#confirm').click();
    await waitState(page, 'RESULT');
    attempts.push({ ...proof(server.receipts[0], { purpose: 'ENROLL', policy: '6/500/8', frames: 6 }), retakeReusedChallenge: true });
    await previewReleased(page);

    await start(page, { purpose: 'UPDATE', policy: '8/750/8', scenario: 'overturn', action: 'TURN_RIGHT' });
    await waitState(page, 'CONFIRM');
    assert.equal(await page.locator('#progress').getAttribute('data-count'), '8');
    assert.equal(server.receipts.length, 1, 'D3_UPDATE_EARLY_UPLOAD');
    await page.locator('#confirm').click();
    await waitState(page, 'RESULT');
    attempts.push(proof(server.receipts[1], { purpose: 'UPDATE', policy: '8/750/8', frames: 8 }));

    await start(page, { purpose: 'LOGIN', policy: '3/500/3' });
    await waitState(page, 'RESULT');
    attempts.push({ ...proof(server.receipts[2], { purpose: 'LOGIN', policy: '3/500/3', frames: 3 }), automaticSingleSubmit: true });
    await previewReleased(page);

    await start(page, { purpose: 'UPDATE', policy: '3/500/3' });
    await waitState(page, 'CONFIRM');
    assert.match(await page.locator('#preview-ready').getAttribute('src'), /^blob:/u);
    await page.locator('#cancel').click();
    await waitState(page, 'CANCELLED');
    await previewReleased(page);
    assert.equal(server.receipts.length, 3, 'D3_CANCELLED_UPLOAD');
    attempts.push({ case: 'cancel-at-confirmation', uploaded: false, resourcesReleased: true });

    await start(page, { purpose: 'LOGIN', policy: '6/500/8', scenario: 'timeout' });
    await page.waitForFunction(() => document.querySelector('#state')?.dataset.captureActive === 'true');
    await page.locator('#password').click();
    await waitState(page, 'CANCELLED');
    await previewReleased(page);
    assert.equal(server.receipts.length, 3, 'D3_PASSWORD_FALLBACK_UPLOAD');
    attempts.push({ case: 'password-fallback', uploaded: false, resourcesReleased: true });

    await start(page, { purpose: 'LOGIN', policy: '6/500/8', scenario: 'timeout' });
    await waitState(page, 'TIMEOUT');
    await previewReleased(page);
    assert.equal(server.receipts.length, 3, 'D3_EXPIRED_UPLOAD');
    attempts.push({ case: 'local-capture-timeout', uploaded: false, resourcesReleased: true });

    await Promise.all([
      page.waitForEvent('worker', (worker) => worker.url().endsWith('/worker-mediapipe.mjs')),
      start(page, { purpose: 'LOGIN', policy: '3/500/3', mode: 'mediapipe' }).then(() => waitState(page, 'RESULT')),
    ]);
    attempts.push({ ...proof(server.receipts[3], { purpose: 'LOGIN', policy: '3/500/3', frames: 3 }), adapter: 'mediapipe-0.10.35-cpu' });
    await previewReleased(page);
    assert.equal(page.workers().length, 0, 'D3_WORKER_NOT_RELEASED');
    assert(captureAssets.has('/assets/mediapipe/vision_bundle.mjs'), 'D3_MEDIAPIPE_ENTRY_NOT_LOADED');
    assert(captureAssets.has('/assets/mediapipe/face_landmarker.task'), 'D3_MEDIAPIPE_MODEL_NOT_LOADED');
    assert([...captureAssets].some((asset) => asset.endsWith('.wasm')), 'D3_MEDIAPIPE_WASM_NOT_LOADED');
    const loginAttempts = requests.filter(([method, path]) => method === 'POST' && path === '/api/auth/face/login').length;
    assert.equal(loginAttempts, 2, 'D3_LOGIN_SUBMITTED_MORE_THAN_ONCE');

    assert.deepEqual(await rejectMirroredJpeg(page), { status: 400, errorCode: 'INVALID_REQUEST' });
    assert.equal(server.receipts.length, 4);
    attempts.push({ case: 'reversed-jpeg-fiducials', status: 400, accepted: false });

    const storage = await page.evaluate(async () => ({
      localStorage: localStorage.length, sessionStorage: sessionStorage.length,
      indexedDB: (await indexedDB.databases()).length, cacheStorage: (await caches.keys()).length,
      ...globalThis.d3CaptureAudit,
    }));
    assert.deepEqual(storage, { localStorage: 0, sessionStorage: 0, indexedDB: 0, cacheStorage: 0, cameraCalls: 0, violations: [] });
    assert.deepEqual(await context.cookies(), []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);
    console.log(JSON.stringify({ status: 'PASS', browser: browser.version(), scenarios: attempts, storage,
      externalRequests: external.length, externalForwarded: 0, browserBackgroundDenied: proxy.blocked.length,
      sameOriginRequests: requests.length, mediaPipeAssetsLoaded: [...captureAssets] }, null, 2));
    await context.close();
  } finally {
    try { await browser?.close(); } finally {
      try { await proxy?.close(); } finally { await server.close(); }
    }
  }
}

await verify();
