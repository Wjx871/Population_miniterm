import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { startServer } from './static_harness_server.mjs';

const ASSET_ROOT = 'D:/CodexTemp/p2-d2-guide-assets';
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOAK_SAMPLE_SEC = 5;
const LEAN_COUNT = 12;
const FULL_COUNT = 30;

/** @param {string[]} argv */
export function parseArgs(argv) {
  const options = { browsers: ['chrome', 'msedge'], soakSec: 600 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--quick') options.soakSec = 10;
    else if (argv[i] === '--soak-sec') {
      const value = argv[++i];
      assert.match(value ?? '', /^[1-9]\d{0,3}$/u, 'Invalid --soak-sec value');
      options.soakSec = Number(value);
      assert(options.soakSec <= 1800, 'Maximum --soak-sec is 1800');
    } else if (argv[i] === '--browser') {
      const value = argv[++i];
      assert(['chrome', 'msedge', 'both'].includes(value), 'Invalid browser channel');
      options.browsers = value === 'both' ? ['chrome', 'msedge'] : [value];
    } else throw new Error('Usage: [--browser chrome|msedge|both] [--soak-sec N|--quick]');
  }
  return options;
}

/** @param {number[]} numbers */
export function stats(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.50) - 1] ?? null,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
    max: sorted.at(-1) ?? null,
  };
}

/** @param {URL} url */
function authority(url) {
  return { scheme: url.protocol, host: url.host };
}

/**
 * The browser has one explicit direct origin. The loopback guard has no forwarding
 * code: its listener records and rejects everything else, including CONNECT.
 * No Playwright HTTP routing is used because routing disables the browser cache.
 */
export async function rejectProxy() {
  const blocked = [];
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  /** @param {import('node:net').Socket} socket */
  const destroySocket = (socket) => { if (!socket.destroyed) socket.destroy(); };
  function record(method, target) {
    try {
      blocked.push({ method, ...authority(new URL(method === 'CONNECT' ? `https://${target}` : target)) });
    } catch {
      blocked.push({ method, scheme: 'invalid', host: 'unparseable' });
    }
  }
  const server = createServer((request, response) => {
    record(request.method, request.url);
    response.writeHead(403, { 'Content-Length': '0', Connection: 'close' });
    response.end();
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => destroySocket(socket));
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('clientError', (_error, socket) => destroySocket(socket));
  server.on('connect', (request, socket) => {
    record('CONNECT', request.url);
    if (socket.destroyed || !socket.writable || socket.writableEnded) return destroySocket(socket);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  server.on('upgrade', (request, socket) => {
    record('UPGRADE', request.url);
    destroySocket(socket);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    blocked,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
      // Node's HTTP connection list excludes detached CONNECT/UPGRADE sockets.
      for (const socket of sockets) destroySocket(socket);
    }),
  };
}

/** @param {import('playwright').BrowserContext} context @param {string} origin */
function observeNetwork(context, origin) {
  const seen = [];
  const denied = [];
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || url.protocol !== 'http:') {
      if (!['blob:', 'data:'].includes(url.protocol)) denied.push(authority(url));
      return;
    }
    seen.push({ method: request.method(), path: url.pathname, resourceType: request.resourceType() });
  });
  return { seen, denied };
}

/** @param {import('playwright').CDPSession} session @param {string} origin */
function pageCacheProbe(session, origin) {
  const records = [];
  const pending = new Map();
  session.on('Network.requestWillBeSent', ({ requestId, request, initiator }) => {
    const url = new URL(request.url);
    if (url.origin !== origin) return;
    const record = { path: url.pathname, initiator: initiator.type };
    records.push(record);
    pending.set(requestId, record);
  });
  session.on('Network.requestServedFromCache', ({ requestId }) => {
    const record = pending.get(requestId);
    if (record) record.servedFromCache = true;
  });
  session.on('Network.responseReceived', ({ requestId, response }) => {
    const record = pending.get(requestId);
    if (record) Object.assign(record, {
      status: response.status,
      fromDiskCache: !!response.fromDiskCache,
      fromServiceWorker: !!response.fromServiceWorker,
    });
  });
  session.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
    const record = pending.get(requestId);
    if (record) record.wireStatus = statusCode;
  });
  session.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
    const record = pending.get(requestId);
    if (record) record.encodedDataLength = encodedDataLength;
  });
  return records;
}

/** @param {Promise<unknown>} promise @param {number} ms @param {string} code */
async function deadline(promise, ms, code) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} channel @param {'identity'|'gzip'|'br'} encoding
 * @param {{fault?:'missing'|'corrupt'|'no-wasm-policy'}} options @param {Function} run
 */
async function inBrowser(channel, encoding, options, run) {
  const site = await startServer({ assetRoot: ASSET_ROOT, encoding, fault: options.fault });
  let proxy;
  let browser;
  try {
    proxy = await rejectProxy();
    browser = await chromium.launch({
      channel, headless: true, timeout: 25_000,
      args: [
        `--proxy-server=${proxy.origin}`,
        `--proxy-bypass-list=<-loopback>;${new URL(site.origin).host}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-features=WebGPUService,OptimizationHints,MediaRouter,Translate,msForceBrowserSignIn',
        '--disable-quic',
        '--disable-sync',
        '--disable-domain-reliability',
        '--disable-background-networking',
      ],
    });
    const version = browser.version();
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    const network = observeNetwork(context, site.origin);
    await context.addInitScript(() => {
      const instrumentation = { longTaskCount: 0, longestLongTaskMs: 0, longTasks: [], cspViolations: [] };
      globalThis.p2D2Instrumentation = instrumentation;
      if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
        new PerformanceObserver((list) => {
          const entries = list.getEntries();
          instrumentation.longTaskCount += entries.length;
          for (const entry of entries) {
            instrumentation.longestLongTaskMs = Math.max(instrumentation.longestLongTaskMs, entry.duration);
            instrumentation.longTasks.push({ startMs: entry.startTime, durationMs: entry.duration });
          }
        }).observe({ type: 'longtask', buffered: true });
        instrumentation.longTaskSupported = true;
      } else instrumentation.longTaskSupported = false;
      addEventListener('securitypolicyviolation', (event) => {
        instrumentation.cspViolations.push(event.effectiveDirective);
      });
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const cache = pageCacheProbe(cdp, site.origin);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    const pageErrors = [];
    page.on('pageerror', () => pageErrors.push('UNHANDLED_PAGE_ERROR'));
    page.on('crash', () => pageErrors.push('PAGE_CRASH'));
    const result = { version, origin: site.origin };
    try {
      await run({ site, browser, page, cdp, cache, result, pageErrors });
    } catch (error) {
      result.error = concise(error);
    } finally {
      if (!page.isClosed()) {
        try {
          result.policy = await deadline(readPolicy(page), 2_000, 'D2_POLICY_QUERY_TIMEOUT');
        } catch (error) {
          result.error ??= concise(error);
        }
      }
      await context.close();
      await browser.close();
      browser = null;
    }
    result.network = {
      guard: 'BROWSER_HTTP_PROXY_REJECT_ALL_BUT_EXACT_HTTP_ORIGIN; DNS_FAIL_CLOSED; NO_BROWSER_ROUTING',
      browserContextRequests: network.seen,
      cdpPageRequests: cache,
      appOutsideOriginAttempts: network.denied,
      proxyBlockedAttempts: proxy.blocked,
      serverRequests: site.requests,
      contextWorkerAssetRequestCount: network.seen.filter(({ path }) => path.startsWith('/assets/mediapipe/')).length,
      // The proxy also sees transport attempts from the browser shell, not only the app.
      appOutsideOriginAttemptCount: network.denied.length,
      proxyBlockedAttemptCount: proxy.blocked.length,
      forwardedOutsideOriginCount: 0,
    };
    result.pageErrors = pageErrors;
    return result;
  } finally {
    try { await browser?.close(); }
    finally {
      try { await proxy?.close(); }
      finally { await site.close(); }
    }
  }
}

/** @param {import('playwright').Page} page */
function readPolicy(page) {
  return page.evaluate(() => ({
    page: globalThis.p2D2Instrumentation.cspViolations,
    worker: globalThis.guideHarness?.workerPolicySummary?.() ?? null,
  }));
}

/** @param {unknown} error */
function concise(error) {
  const message = String(error?.message ?? error);
  const coded = message.match(/\b(?:WORKER|D2|HARNESS|RENDER|FACE|GPU|SOAK)_[A-Z0-9_]+\b/u);
  if (coded) return coded[0];
  if (/Executable doesn't exist|chromium distribution .*not found|channel .*not found/u.test(message)) {
    return 'BROWSER_CHANNEL_UNAVAILABLE';
  }
  // Keep errors recognizable without retaining source paths, URLs, browser logs or stack traces.
  if (error?.name === 'AssertionError') return (/^[A-Za-z0-9 _>:=()-]{1,110}$/u).test(message) ? message : 'ASSERTION_FAILED';
  return error?.name === 'TimeoutError' ? 'BROWSER_TIMEOUT' : 'OPERATION_FAILED';
}

/** @param {import('playwright').Page} page @param {string} origin @param {boolean} reload @param {boolean} [allowWasm] */
async function loadHarness(page, origin, reload, allowWasm = true) {
  const response = reload
    ? await page.reload({ waitUntil: 'load', timeout: 20_000 })
    : await page.goto(origin, { waitUntil: 'load', timeout: 20_000 });
  assert(response?.ok(), 'D2_PAGE_LOAD_FAILED');
  const headers = await response.allHeaders();
  const csp = headers['content-security-policy'] ?? '';
  assert(csp.includes("'wasm-unsafe-eval'") === allowWasm && csp.includes("'self'"), 'D2_CSP_INCOMPLETE');
  assert(!/https?:|unsafe-inline|(?:^|\s)\*(?:\s|;|$)/iu.test(csp), 'D2_CSP_OVERBROAD');
  assert.match(headers['permissions-policy'] ?? '', /(?:^|[,\s])camera=\(\)(?:$|[,\s])/u, 'D2_CAMERA_NOT_DENIED');
  assert.equal(headers['x-content-type-options'], 'nosniff', 'D2_MIME_NOSNIFF_REQUIRED');
  assert(!('cross-origin-embedder-policy' in headers) && !('cross-origin-opener-policy' in headers), 'D2_MUST_RUN_WITHOUT_COOP_COEP');
  await page.waitForFunction(() => typeof globalThis.guideHarness?.init === 'function', null, { timeout: 15_000 });
  const capabilities = await page.evaluate(async () => ({
    ...(typeof globalThis.guideHarness.capabilities === 'function'
      ? await globalThis.guideHarness.capabilities() : globalThis.guideHarness.capabilities),
    crossOriginIsolated: globalThis.crossOriginIsolated,
    sharedArrayBufferAvailable: typeof globalThis.SharedArrayBuffer === 'function',
    webGpuAdapterAvailable: !!(await navigator.gpu?.requestAdapter()),
    cameraAllowed: (document.permissionsPolicy ?? document.featurePolicy)?.allowsFeature?.('camera') ?? null,
  }));
  assert.equal(capabilities.crossOriginIsolated, false, 'D2_MUST_RUN_UNISOLATED');
  assert.equal(capabilities.sharedArrayBufferAvailable, false, 'D2_MUST_RUN_WITHOUT_SHARED_ARRAY_BUFFER');
  assert.equal(capabilities.webGpuAdapterAvailable, false, 'D2_MUST_RUN_WITHOUT_WEBGPU_DEVICE');
  assert.notEqual(capabilities.cameraAllowed, true, 'D2_CAMERA_ALLOWED');
  return {
    capabilities,
    headers: {
      csp,
      permissionsPolicy: headers['permissions-policy'],
      nosniff: headers['x-content-type-options'],
      cacheControl: headers['cache-control'] ?? null,
    },
  };
}

/** @param {import('playwright').Page} page @param {object} options */
function init(page, options = {}) {
  return deadline(page.evaluate((value) => globalThis.guideHarness.init(value),
    { delegate: 'CPU', workerType: 'classic', numFaces: 2, fallbackToCpu: false, ...options }),
  25_000, 'WORKER_INIT_TIMEOUT');
}

/** @param {import('playwright').Page} page */
async function dispose(page) {
  const closed = await deadline(page.evaluate(() => globalThis.guideHarness.destroy()), 8_000, 'WORKER_CLOSE_TIMEOUT');
  assert(closed?.closed === true && closed?.terminated === true, 'WORKER_NOT_CLOSED_AND_TERMINATED');
  return closed;
}

/** @param {Record<string, unknown>} result @param {number} faceCount */
function correctResult(result, faceCount) {
  return result.faceCount === faceCount && result.stage2Triggered === (faceCount > 0)
    && Array.isArray(result.pointCounts) && result.pointCounts.length === faceCount
    && result.pointCounts.every((count) => count === 478)
    && Array.isArray(result.matrixShapes) && result.matrixShapes.length === faceCount
    && result.matrixShapes.every((matrix) => matrix.rows === 4 && matrix.columns === 4
      && matrix.length === 16 && matrix.finite === true)
    && Number.isFinite(result.detectionMs) && result.detectionMs >= 0
    && Number.isFinite(result.resultAgeMs) && result.resultAgeMs >= 0
    && Number.isInteger(result.queuePeak) && result.queuePeak <= 1;
}

/** @param {import('playwright').Page} page @param {'A'|'B'} layer @param {number} faces @param {number} n */
async function layerRun(page, layer, faces, n) {
  const run = await deadline(page.evaluate(async ({ layer, faces, n }) => {
    // The entire harness is serial: the next inference is requested only after the current reply.
    const samples = [];
    const started = performance.now();
    for (let i = 0; i < n; i++) samples.push(await globalThis.guideHarness.sample({ layer, faces, variant: 0 }));
    const seconds = (performance.now() - started) / 1000;
    return { samples, seconds };
  }, { layer, faces, n }), 60_000, 'D2_LAYER_TIMEOUT');
  const valid = run.samples.filter((sample) => correctResult(sample, faces));
  const candidates = run.samples.every((sample) => Number.isFinite(sample.resultAgeMs) && Number.isInteger(sample.queuePeak));
  const summary = {
    label: layer === 'A' ? 'NO_FACE_SMOKE_STAGE_2_NOT_EXERCISED' : 'PROCEDURAL_3D_FACE_CASCADE',
    expectedFaceCount: faces, n, valid: valid.length, seconds: run.seconds,
    detectionMs: stats(valid.map((sample) => sample.detectionMs)),
    resultAgeMs: stats(valid.map((sample) => sample.resultAgeMs)),
    validHz: valid.length / run.seconds,
    queuePeak: candidates ? Math.max(...run.samples.map((sample) => sample.queuePeak)) : null,
    observedFaceCounts: [...new Set(run.samples.map((sample) => sample.faceCount))],
    firstValidResult: valid[0] ?? null,
  };
  summary.candidate = layer === 'B' && valid.length === n
    && summary.validHz >= 6 && summary.resultAgeMs.p95 <= 250 && summary.queuePeak <= 1;
  return summary;
}

/** @param {object[]} requests @param {object[]} cache */
function loads(requests, cache) {
  const rows = requests.filter((request) => request.path.startsWith('/assets/mediapipe/'));
  const cached = cache.filter((request) => request.path.startsWith('/assets/mediapipe/'));
  const understoodSizes = rows.every((row) => Number.isInteger(row.bodyBytes) && Number.isInteger(row.rawBytes));
  assert(understoodSizes, 'D2_UNKNOWN_SERVER_BYTE_COUNTS');
  return {
    networkResponses: rows.length,
    encodings: [...new Set(rows.filter((row) => row.status === 200).map((row) => row.encoding))],
    rawBytesFor200: rows.filter((row) => row.status === 200).reduce((n, row) => n + row.rawBytes, 0),
    transmittedBodyBytes: rows.reduce((n, row) => n + row.bodyBytes, 0),
    conditionalRequests: rows.filter((row) => row.ifNoneMatch).length,
    notModified: rows.filter((row) => row.status === 304).length,
    cdpServedFromCache: cached.filter((row) => row.servedFromCache || row.fromDiskCache).length,
    details: rows.map(({ path, status, encoding, bodyBytes, rawBytes, ifNoneMatch, etag }) =>
      ({ path, status, encoding, bodyBytes, rawBytes, ifNoneMatch, etag })),
  };
}

/** @param {unknown[]} requests @param {unknown[]} cache */
function transferCheckpoint(requests, cache) {
  return { requests: requests.length, cache: cache.length };
}

/** @param {string} channel @param {'identity'|'gzip'|'br'} encoding */
function transfers(channel, encoding) {
  return inBrowser(channel, encoding, {}, async ({ site, page, cdp, cache, result }) => {
    const cold = transferCheckpoint(site.requests, cache);
    result.harness = await loadHarness(page, site.origin, false);
    result.coldInit = await init(page);
    assert.equal(result.coldInit.delegateUsed, 'CPU', 'D2_CPU_BASELINE_REQUIRED');
    result.layerA = await layerRun(page, 'A', 0, encoding === 'identity' ? LEAN_COUNT : 1);
    result.coldClose = await dispose(page);
    result.coldPolicy = await readPolicy(page);
    result.cold = loads(site.requests.slice(cold.requests), cache.slice(cold.cache));
    assert(result.cold.transmittedBodyBytes > 0 && result.cold.encodings.includes(encoding), 'D2_COLD_TRANSFER_ENCODING_NOT_OBSERVED');

    const hot = transferCheckpoint(site.requests, cache);
    result.hotHarness = await loadHarness(page, site.origin, true);
    result.hotInit = await init(page);
    result.hotLayerA = await layerRun(page, 'A', 0, 1);
    result.hotClose = await dispose(page);
    result.hot = loads(site.requests.slice(hot.requests), cache.slice(hot.cache));
    result.hot.reuseObserved = result.hot.notModified > 0 || result.hot.cdpServedFromCache > 0;
    assert(result.hot.reuseObserved, 'D2_NO_HOT_CACHE_EVIDENCE');

    if (encoding === 'identity') {
      result.cascadeInit = await init(page);
      result.layerBSingle = await layerRun(page, 'B', 1, FULL_COUNT);
      result.layerBDual = await layerRun(page, 'B', 2, FULL_COUNT);
      result.cascadeClose = await dispose(page);
      result.mainThread = await page.evaluate(() => globalThis.p2D2Instrumentation);
      const heap = await cdp.send('Runtime.getHeapUsage');
      result.pageHeap = { usedSize: heap.usedSize, totalSize: heap.totalSize };
    }
  });
}

/** @param {string} channel */
function workersAndDelegates(channel) {
  return inBrowser(channel, 'identity', {}, async ({ site, browser, page, result }) => {
    await loadHarness(page, site.origin, false);
    const browserSession = await browser.newBrowserCDPSession();
    try {
      const info = await browserSession.send('SystemInfo.getInfo');
      const renderer = info.gpu.auxAttributes?.glRenderer ?? '';
      result.browserGraphics = {
        glRenderer: /^[A-Za-z0-9,.() _/+:-]{1,220}$/u.test(renderer) ? renderer : null,
        webgl: info.gpu.featureStatus?.webgl ?? null,
        webgl2: info.gpu.featureStatus?.webgl2 ?? null,
        hardwareAccelerationProven: false,
      };
    } finally {
      await browserSession.detach();
    }
    try {
      const startup = await init(page, { workerType: 'module' });
      const observation = await layerRun(page, 'A', 0, 1);
      result.moduleWorker = { status: 'RUNNABLE', startup, observation, close: await dispose(page) };
    } catch (error) {
      result.moduleWorker = {
        status: 'INCOMPATIBLE_IN_TESTED_CONFIGURATION',
        code: concise(error),
        cleanup: await page.evaluate(() => globalThis.guideHarness.destroy()),
      };
    }
    let legacyModuleRejected;
    try {
      await init(page, { workerType: 'module', legacyWasmForModule: true });
      await dispose(page);
    } catch (error) {
      legacyModuleRejected = concise(error);
    }
    result.moduleLegacyGlue = { rejected: legacyModuleRejected ?? null };
    assert.equal(legacyModuleRejected, 'WORKER_INIT_FAILED', 'D2_LEGACY_GLUE_MODULE_NEGATIVE_NOT_CONFIRMED');
    const startup = await init(page, { delegate: 'GPU', fallbackToCpu: true });
    const noFace = await layerRun(page, 'A', 0, 1);
    const fullCascade = await layerRun(page, 'B', 1, 3);
    result.realGpuAttempt = { startup, noFace, fullCascade, close: await dispose(page) };
    assert(['GPU', 'CPU'].includes(startup.delegateUsed), 'D2_GPU_RESULT_MISSING');
    if (startup.delegateUsed === 'CPU') assert(startup.fallbackReason, 'D2_GPU_FALLBACK_MISSING_REASON');
    assert.equal(noFace.valid, 1, 'D2_GPU_OR_FALLBACK_SMOKE_FAILED');
    assert.equal(fullCascade.valid, 3, 'D2_GPU_OR_FALLBACK_FULL_CASCADE_FAILED');
    const fallback = await init(page, { delegate: 'GPU', fallbackToCpu: true, simulateGpuUnavailable: true });
    assert.equal(fallback.delegateUsed, 'CPU', 'D2_GPU_FALLBACK_MUST_USE_CPU');
    assert.equal(fallback.fallbackReason, 'GPU_UNAVAILABLE_INJECTED', 'D2_EXPECTED_GPU_FAILURE_NOT_EXERCISED');
    result.deterministicFallback = {
      startup: fallback,
      noFace: await layerRun(page, 'A', 0, 1),
      close: await dispose(page),
    };
    result.mainThread = await page.evaluate(() => globalThis.p2D2Instrumentation);
  });
}

/** @param {string} channel @param {'missing'|'corrupt'|'no-wasm-policy'} fault */
function assetFault(channel, fault) {
  return inBrowser(channel, 'identity', { fault }, async ({ site, page, result }) => {
    result.harness = await loadHarness(page, site.origin, false, fault !== 'no-wasm-policy');
    const startup = await deadline(page.evaluate(async () => {
      try {
        await globalThis.guideHarness.init({ delegate: 'CPU', workerType: 'classic', numFaces: 2 });
        return { rejected: false };
      } catch (error) {
        return { rejected: true, code: error.message };
      }
    }), 35_000, 'WORKER_FAULT_CHECK_TIMEOUT');
    result.cleanup = await page.evaluate(() => globalThis.guideHarness.destroy());
    let refused;
    try { await layerRun(page, 'A', 0, 1); } catch (error) { refused = concise(error); }
    result.fault = { kind: fault, ...startup, inferenceRefused: refused ?? null };
    assert(startup.rejected && ['WORKER_INIT_FAILED', 'WORKER_LOAD_FAILED'].includes(startup.code)
      && refused === 'HARNESS_NOT_READY', 'D2_ASSET_FAULT_DID_NOT_FAIL_CLOSED');
    const modelRows = site.requests.filter(({ path }) => path === '/assets/mediapipe/face_landmarker.task');
    if (fault === 'missing') assert(modelRows.some(({ status }) => status === 404), 'D2_MISSING_FAULT_NOT_EXERCISED');
    if (fault === 'corrupt') assert(modelRows.some(({ status, bodyBytes }) => status === 200 && bodyBytes === 18), 'D2_CORRUPT_FAULT_NOT_EXERCISED');
    result.mainThread = await page.evaluate(() => globalThis.p2D2Instrumentation);
  });
}

/** @param {string} channel @param {number} soakSec */
function thermalSoak(channel, soakSec) {
  return inBrowser(channel, 'identity', {}, async ({ site, page, cdp, result, pageErrors }) => {
    await loadHarness(page, site.origin, false);
    result.init = await init(page);
    // Warm up before recording; never count a no-face response as a full-cascade sample.
    result.warmup = await layerRun(page, 'B', 1, LEAN_COUNT);
    assert.equal(result.warmup.valid, LEAN_COUNT, 'SOAK_FULL_CASCADE_WARMUP_NOT_MET');
    const heapSamples = [];
    const sampleHeap = async (seconds) => {
      const heap = await cdp.send('Runtime.getHeapUsage');
      heapSamples.push({ seconds, pageUsedBytes: heap.usedSize, pageAllocatedBytes: heap.totalSize });
    };
    await sampleHeap(0);
    const started = performance.now();
    let polling = Promise.resolve();
    const timer = setInterval(() => {
      polling = polling.then(() => sampleHeap((performance.now() - started) / 1000))
        .catch(() => pageErrors.push('SOAK_CDP_HEAP_SAMPLE_ERROR'));
    }, SOAK_SAMPLE_SEC * 1000);
    let run;
    try {
      run = await deadline(page.evaluate(async ({ soakSec }) => {
        const buckets = [[], [], []];
        const started = performance.now();
        let errorCount = 0;
        let invalidCount = 0;
        let queuePeak = 0;
        let stackError = null;
        let attempted = 0;
        while (performance.now() - started < soakSec * 1000) {
          const bucket = Math.min(2, Math.floor((performance.now() - started) / (soakSec * 1000 / 3)));
          attempted++;
          let sample;
          try {
            sample = await globalThis.guideHarness.sample({ layer: 'B', faces: 1, variant: 0 });
          } catch (error) {
            errorCount++;
            stackError = String(error?.message ?? '').match(/^[A-Z][A-Z0-9_]{1,60}$/u)?.[0] ?? 'SOAK_SAMPLE_ERROR';
            break;
          }
          if (Number.isInteger(sample.queuePeak)) queuePeak = Math.max(queuePeak, sample.queuePeak);
          const matrix = sample.matrixShapes?.[0];
          if (sample.stage2Triggered !== true || sample.faceCount !== 1
              || sample.pointCounts?.length !== 1 || sample.pointCounts[0] !== 478
              || sample.matrixShapes?.length !== 1 || matrix.rows !== 4 || matrix.columns !== 4
              || matrix.length !== 16 || matrix.finite !== true
              || !Number.isFinite(sample.detectionMs) || sample.detectionMs < 0
              || !Number.isFinite(sample.resultAgeMs) || sample.resultAgeMs < 0
              || !Number.isInteger(sample.queuePeak) || sample.queuePeak > 1) {
            invalidCount++;
            continue;
          }
          buckets[bucket].push({ detectionMs: sample.detectionMs, resultAgeMs: sample.resultAgeMs });
        }
        const finished = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const after = globalThis.p2D2Instrumentation;
        const longTasks = after.longTasks.filter(({ startMs }) => startMs >= started && startMs < finished);
        return {
          buckets, attempted, errorCount, invalidCount, queuePeak, stackError,
          elapsedMs: finished - started,
          mainLongTasks: {
            supported: after.longTaskSupported,
            countWithinWindow: longTasks.length,
            longestWithinWindowMs: Math.max(0, ...longTasks.map(({ durationMs }) => durationMs)),
          },
          cspViolations: after.cspViolations,
        };
      }, { soakSec }), (soakSec + 35) * 1000, 'SOAK_WINDOW_TIMEOUT');
    } finally {
      clearInterval(timer);
      await polling;
    }
    await sampleHeap((performance.now() - started) / 1000);
    const all = run.buckets.flat();
    const sections = ['first', 'middle', 'last'];
    /** @param {object[]} samples @param {number} seconds */
    const bucketStats = (samples, seconds) => ({
      valid: samples.length,
      seconds,
      detectionMs: stats(samples.map((sample) => sample.detectionMs)),
      resultAgeMs: stats(samples.map((sample) => sample.resultAgeMs)),
      validHz: samples.length / seconds,
    });
    const pageBytes = heapSamples.map((measurement) => measurement.pageUsedBytes);
    result.soak = {
      requestedSeconds: soakSec,
      ...bucketStats(all, run.elapsedMs / 1000),
      attempted: run.attempted, invalidCount: run.invalidCount, errorCount: run.errorCount,
      errorCode: run.stackError,
      queuePeak: run.queuePeak, mainLongTasks: run.mainLongTasks, cspViolations: run.cspViolations,
      sections: Object.fromEntries(run.buckets.map((rows, index) => [
        sections[index], bucketStats(rows, soakSec / 3),
      ])),
      heap: {
        limit: 'CDP Runtime.getHeapUsage page target; not WASM memory, worker RSS, or a leak proof',
        samplePeriodSec: SOAK_SAMPLE_SEC,
        startUsedBytes: pageBytes[0],
        peakUsedBytes: Math.max(...pageBytes),
        endUsedBytes: pageBytes.at(-1),
        deltaUsedBytes: pageBytes.at(-1) - pageBytes[0],
        samples: heapSamples,
      },
    };
    result.close = await dispose(page);
    result.soak.candidate = result.soak.validHz >= 6 && result.soak.resultAgeMs.p95 <= 250 && run.queuePeak <= 1;
    assert(run.elapsedMs >= soakSec * 1000 && run.errorCount === 0 && run.invalidCount === 0
      && all.length === run.attempted && run.buckets.every((section) => section.length > 0),
    'SOAK_DID_NOT_COMPLETE_WITH_VALID_CASCADE');
  });
}

/** @param {Function} run */
async function recorded(run) {
  try { return await run(); }
  catch (error) { return { error: concise(error) }; }
}

/** @param {object} result */
function cleanNetwork(result) {
  const policies = [result.policy, result.coldPolicy].filter(Boolean);
  const expectedFault = result.fault?.kind === 'no-wasm-policy';
  return result.network?.appOutsideOriginAttemptCount === 0
    && result.network?.forwardedOutsideOriginCount === 0
    && policies.length > 0
    && policies.every((row) => row.worker?.externalAttemptCount === 0
      && (expectedFault
        ? row.page.every((directive) => directive === 'script-src')
          && Object.keys(row.worker.byDirective).every((directive) => directive === 'script-src')
        : row.page.length === 0 && row.worker.count === 0));
}

/** @param {string[]} argv */
export async function main(argv) {
  const options = parseArgs(argv);
  assert.equal(platform(), 'win32', 'D2_REQUIRES_WINDOWS_FOR_REQUESTED_CHANNELS');
  const assetRoot = await realpath(ASSET_ROOT);
  const repo = await realpath(REPO_ROOT);
  const relative = path.relative(repo, assetRoot);
  assert(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), 'D2_ASSETS_MUST_BE_OUTSIDE_REPO');
  const directory = path.join(assetRoot, 'reports');
  await mkdir(directory, { recursive: true });
  const canonicalReports = await realpath(directory);
  assert.equal(canonicalReports.toLowerCase(), directory.toLowerCase(), 'D2_REPORT_DIRECTORY_MUST_NOT_BE_A_LINK');
  const filename = path.join(directory, `verification-${new Date().toISOString().replaceAll(/[:.]/gu, '-')}-${process.pid}.json`);
  const report = {
    round: 'P2-D.2',
    runtime: { os: platform(), build: release(), architecture: arch(), cpu: cpus()[0].model, logicalCpus: cpus().length, memoryBytes: totalmem(), node: process.version },
    options,
    input: 'procedural-only; no camera, images from datasets, network image inputs or authentication models',
    methodology: {
      cache: 'same browser context reload; asset payload sums exclude response headers; same-origin request journal with real 304; CDP page cache visibility is supplemental',
      network: 'browser context (including dedicated-worker model/WASM requests), page CDP and loopback origin journal; reject-all non-origin browser transport proxy; browser-shell proxy denials shown separately; host system processes not assessed',
      latency: 'nearest rank; detectionMs from worker; resultAgeMs from the harness; throughput counts valid frames over elapsed wall time with one pending request',
      soak: 'continuous fixed single-face input, warmup aside; 3 chronological equal-duration sections; heap collected every 5 s; absence of observed growth is not a general leak guarantee',
    },
    browsers: {},
  };
  let anyFailed = false;
  for (const channel of options.browsers) {
    const entry = report.browsers[channel] = { encodings: {} };
    process.stdout.write(`${channel}: raw cold/hot and Layer A/B\n`);
    entry.encodings.identity = await recorded(() => transfers(channel, 'identity'));
    if (entry.encodings.identity.error === 'BROWSER_CHANNEL_UNAVAILABLE') {
      entry.status = 'NOT_RUN_CHANNEL_UNAVAILABLE';
      anyFailed = true;
      continue;
    }
    for (const encoding of ['gzip', 'br']) {
      process.stdout.write(`${channel}: ${encoding} cold/hot\n`);
      entry.encodings[encoding] = await recorded(() => transfers(channel, encoding));
    }
    entry.workersAndDelegates = await recorded(() => workersAndDelegates(channel));
    entry.assetFaults = {};
    for (const fault of ['missing', 'corrupt', 'no-wasm-policy']) entry.assetFaults[fault] = await recorded(() => assetFault(channel, fault));
    const cases = [...Object.values(entry.encodings), entry.workersAndDelegates, ...Object.values(entry.assetFaults)];
    const raw = entry.encodings.identity;
    const functional = cases.every((item) => !item.error && !item.pageErrors?.length && cleanNetwork(item))
      && Object.values(entry.encodings).every((item) => item.layerA?.valid === item.layerA?.n && item.hotLayerA?.valid === 1)
      && raw.layerBSingle?.valid === FULL_COUNT && raw.layerBDual?.valid === FULL_COUNT;
    entry.status = functional ? 'PASS' : 'BLOCKED';
    if (!functional) anyFailed = true;
  }
  const eligible = options.browsers.find((channel) =>
    report.browsers[channel].encodings.identity.layerBSingle?.valid === FULL_COUNT);
  if (eligible) {
    process.stdout.write(`${eligible}: ${options.soakSec}s continuous valid Layer B soak\n`);
    report.thermalSoak = { channel: eligible, ...await recorded(() => thermalSoak(eligible, options.soakSec)) };
    if (report.thermalSoak.error || !cleanNetwork(report.thermalSoak) || report.thermalSoak.pageErrors?.length) anyFailed = true;
  } else {
    report.thermalSoak = { status: 'BLOCKED_NO_VALID_LAYER_B' };
    anyFailed = true;
  }
  report.status = anyFailed ? 'BLOCKED' : 'PASS';
  await writeFile(filename, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  process.stdout.write(`${report.status}; report: ${filename}\n`);
  return anyFailed ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`P2-D.2 verification: ${concise(error)}\n`);
    process.exitCode = 1;
  });
}
