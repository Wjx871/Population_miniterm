import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { CSP, safeStaticPath, selectEncoding, startServer } from './static_harness_server.mjs';
import { assertExternalRoot, safeRelativePath, validateManifest, verifyBytes } from './fetch_and_verify_assets.mjs';
import { evaluateBrowserEntry, evaluateReport, evaluateSoakResult, isPerformanceCandidate,
  PERFORMANCE_CANDIDATE_THRESHOLDS, rejectProxy } from './run_p2_d2_verification.mjs';

const root = new URL('.', import.meta.url);
const raw = await readFile(new URL('manifest.lock.json', root));
const manifest = JSON.parse(raw);
const policy = await readFile(new URL('.gitattributes', root), 'utf8');

test('lock is UTF-8 JSON with pinned LF and no binary payload', () => {
  assert.ok(raw.length < 65536 && !raw.includes(13) && !raw.includes(0));
  assert.equal(raw.at(-1), 10);
  assert.ok(policy.split(/\r?\n/).includes('manifest.lock.json text eol=lf'));
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.files.length >= 8);
  assert.equal(validateManifest(manifest), manifest);
});

test('the exact npm release and fixed official guide artifact have strong digests', () => {
  const { tarball, model } = manifest;
  const version = /tasks-vision-(\d+\.\d+\.\d+)\.tgz$/.exec(tarball.url)?.[1];
  assert.ok(version);
  assert.equal(tarball.url, 'https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-' + version + '.tgz');
  assert.equal(model.url, 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task');
  assert.match(tarball.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  for (const entry of [tarball, model, ...manifest.files]) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes > 0);
  }
});

test('browser asset mapping is unique, exact same-origin and excludes auth weights', () => {
  const entries = [manifest.model, ...manifest.files.filter(file => file.deployPath != null)];
  const names = new Set();
  for (const { deployPath } of entries) {
    assert.ok(safeStaticPath(deployPath));
    assert.match(deployPath, /^\/assets\/mediapipe\/(?:wasm\/)?(?:face_landmarker\.task|vision_[\w.]+\.(?:cjs|mjs|js|wasm))$/);
    assert.doesNotMatch(deployPath, /yunet|sface|minifasnet|\.onnx|\.pth/i);
    assert.ok(!names.has(deployPath));
    names.add(deployPath);
  }
  assert.ok(names.has('/assets/mediapipe/face_landmarker.task'));
  assert.ok([...names].some(name => name.endsWith('.wasm')));
  assert.ok([...names].some(name => name.endsWith('.mjs') || name.endsWith('.js')));
});

test('Classic and Module Workers use the locked ESM entry; Classic SIMD totals 15,371,250 B', async () => {
  const prefix = '/assets/mediapipe/';
  const minimum = ['vision_bundle.mjs', 'wasm/vision_wasm_internal.js',
    'wasm/vision_wasm_internal.wasm', 'face_landmarker.task'].map((name) => prefix + name);
  assert.deepEqual(manifest.runtimeSelection.classicSimdMinimum, minimum);
  const deployed = new Map([manifest.model, ...manifest.files].map((entry) => [entry.deployPath, entry]));
  assert.equal(minimum.reduce((total, entry) => total + deployed.get(entry).bytes, 0), 15371250);
  assert.equal(deployed.get(prefix + 'vision_bundle.cjs').role, 'commonjs-alternate');
  assert.equal(deployed.get(prefix + 'vision_bundle.mjs').role, 'esm-worker-entry');
  for (const file of ['worker-classic.js', 'worker-module.mjs']) {
    const source = await readFile(new URL('harness/' + file, root), 'utf8');
    assert.ok(source.includes(prefix + 'vision_bundle.mjs'), file);
    assert.doesNotMatch(source, /vision_bundle\.cjs/u, file);
  }
});

test('static paths reject ambiguous URL and Windows path escapes', () => {
  for (const path of [
    'https://example.net/model.task', '//example.net/a', '/assets/../raw', '/assets/%2e%2e/a',
    '/assets/mediapipe/../../.git/config', '/assets/a\\b', '/assets/CON.dat', '/assets/COM4',
    '/assets/name:alternate', '/assets/name.', '/assets/model.task?redirect=https://example.net',
    '/assets/model.task#x', '/assets//a'
  ]) assert.equal(safeStaticPath(path), false, path);
  assert.ok(safeStaticPath('/'));
  assert.ok(safeStaticPath('/assets/mediapipe/wasm/vision_wasm_internal.wasm'));
});

test('downloader refuses absolute, traversal, backend asset, and device paths', () => {
  for (const path of ['../a', 'site/a/../../a', '/assets/a', 'D:/asset/x', 'x\\..\\a',
    'x/y:stream', 'x/Con.json', 'x/model.onnx', 'x/YuNet.js', 'x/MiniFASNet_v2.js', 'x/SFace.js']) {
    assert.throws(() => safeRelativePath(path), /INVALID_ASSET_PATH/);
  }
  assert.equal(safeRelativePath('sources/stable-0.10.35/package/wasm/vision_wasm_internal.wasm'),
    'sources/stable-0.10.35/package/wasm/vision_wasm_internal.wasm');
});

test('downloader also refuses checkout descendants and ancestors as storage roots', () => {
  for (const path of ['D:/course/yixun', 'D:/course/yixun/frontend', 'D:/course', 'D:/']) {
    assert.throws(() => assertExternalRoot(path, 'D:/course/yixun'), /ASSET_ROOT_NOT_ISOLATED/);
  }
  assert.doesNotThrow(() => assertExternalRoot('D:/CodexTemp/p2-d2-guide-assets', 'D:/course/yixun'));
});

test('manifest validator rejects mutated sources, targets and archive inventory', () => {
  for (const mutate of [
    lock => { lock.tarball.url = 'https://example.net/assets.tgz'; },
    lock => { lock.model.url = lock.model.url.replace('/1/', '/latest/'); },
    lock => { lock.model.deployPath = '//example.net/face_landmarker.task'; },
    lock => { lock.siteDirectory = '../frontend'; },
    lock => { lock.files[0].archivePath = 'package/../outside'; },
    lock => { lock.files[0].deployPath = '/assets/mediapipe/yunet.onnx'; },
    lock => { lock.files[0].sha256 = '0000'; },
    lock => { lock.files[0] = lock.files[1]; },
    lock => { lock.model.zipMembers[0].name = '../geometry'; }
  ]) {
    const lock = structuredClone(manifest);
    mutate(lock);
    assert.throws(() => validateManifest(lock), /INVALID_/);
  }
});

test('manifest validator rejects legacy roles and incomplete or incorrect runtime selections', () => {
  for (const [mutate, expected] of [
    [lock => { lock.files.find((file) => file.archivePath.endsWith('/vision_bundle.cjs')).role = 'classic-worker-entry'; }, 'INVALID_ASSET_ROLE'],
    [lock => { delete lock.files.find((file) => file.archivePath.endsWith('/vision_bundle.mjs')).role; }, 'INVALID_ASSET_ROLE'],
    [lock => { lock.runtimeSelection.classicSimdMinimum[0] = '/assets/mediapipe/vision_bundle.cjs'; }, 'INVALID_RUNTIME_SELECTION'],
    [lock => { lock.runtimeSelection.classicScalarCompatibility.reverse(); }, 'INVALID_RUNTIME_SELECTION'],
    [lock => { lock.runtimeSelection.moduleSimdTest.pop(); }, 'INVALID_RUNTIME_SELECTION'],
    [lock => { lock.runtimeSelection.moduleScalarArtifactPublished = true; }, 'INVALID_RUNTIME_SELECTION'],
  ]) {
    const lock = structuredClone(manifest);
    mutate(lock);
    assert.throws(() => validateManifest(lock), { message: expected });
  }
});

function passingReport() {
  const summary = (n, layerB = true) => ({
    n, valid: n, label: layerB ? 'PROCEDURAL_3D_FACE_CASCADE' : 'NO_FACE_SMOKE_STAGE_2_NOT_EXERCISED',
    validHz: 6, resultAgeMs: { p95: 250 }, queuePeak: 1, candidate: layerB,
  });
  const clean = () => ({
    pageErrors: [],
    network: { appOutsideOriginAttemptCount: 0, forwardedOutsideOriginCount: 0 },
    policy: { page: [], worker: { count: 0, externalAttemptCount: 0, byDirective: {} } },
  });
  const close = { closed: true, terminated: true };
  const cleanup = { closed: false, terminated: false };
  const transfer = (n) => ({ ...clean(), layerA: summary(n, false), hotLayerA: summary(1, false) });
  const delegate = (delegateUsed, fallbackReason) => ({
    startup: { delegateUsed, fallbackReason }, noFace: summary(1, false), fullCascade: summary(3), close: { ...close },
  });
  const browser = {
    encodings: { identity: { ...transfer(12), layerBSingle: summary(30), layerBDual: summary(30) },
      gzip: transfer(1), br: transfer(1) },
    workersAndDelegates: { ...clean(),
      moduleWorker: { status: 'RUNNABLE', startup: { delegateUsed: 'CPU' }, observation: summary(1, false), close },
      moduleLegacyGlue: { rejected: 'WORKER_INIT_FAILED' },
      realGpuAttempt: delegate('GPU', null), deterministicFallback: delegate('CPU', 'GPU_UNAVAILABLE_INJECTED') },
    assetFaults: Object.fromEntries(['missing', 'corrupt', 'no-wasm-policy'].map((kind) =>
      [kind, { ...clean(), cleanup, fault: { kind, rejected: true, code: 'WORKER_INIT_FAILED', inferenceRefused: 'HARNESS_NOT_READY' } }])),
  };
  return {
    options: { browsers: ['chrome', 'msedge'], soakSec: 600 },
    browsers: { chrome: browser, msedge: structuredClone(browser) },
    thermalSoak: { ...clean(), warmup: summary(12), close,
      soak: { ...summary(3600), seconds: 600, attempted: 3600, errorCount: 0, invalidCount: 0,
        sections: { first: { valid: 1200 }, middle: { valid: 1200 }, last: { valid: 1200 } } } },
  };
}

test('browser and soak admission accepts a complete report at the exact candidate thresholds', () => {
  const input = passingReport();
  const report = evaluateReport(input);
  assert.equal(report.status, 'PASS');
  assert.deepEqual(report.admission, { functionalPassed: true, performanceCandidatePassed: true,
    overallPassed: true, thresholds: PERFORMANCE_CANDIDATE_THRESHOLDS, reasons: [] });
  assert.equal(report.browsers.chrome.status, 'PASS');
  assert.equal(report.thermalSoak.status, 'PASS');
  assert.equal(input.status, undefined);
  assert.equal(input.browsers.chrome.admission, undefined);
});

test('Layer A remains ineligible even at 120 Hz and 4 ms result age', () => {
  assert.equal(isPerformanceCandidate({ label: 'NO_FACE_SMOKE_STAGE_2_NOT_EXERCISED', n: 12,
    valid: 12, validHz: 120, resultAgeMs: { p95: 4 }, queuePeak: 1 }), false);
});

for (const [name, change, reason] of [
  ['single face frequency', raw => { raw.layerBSingle.validHz = 5.99; }, 'layerBSingle.validHz'],
  ['dual face result age', raw => { raw.layerBDual.resultAgeMs.p95 = 250.1; }, 'layerBDual.resultAgeMs.p95'],
  ['single face queue', raw => { raw.layerBSingle.queuePeak = 2; }, 'layerBSingle.queuePeak'],
  ['nonfinite result age', raw => { raw.layerBSingle.resultAgeMs.p95 = NaN; }, 'layerBSingle.resultAgeMs.p95'],
  ['nonfinite frequency', raw => { raw.layerBSingle.validHz = Infinity; }, 'layerBSingle.validHz'],
  ['unset candidate flag', raw => { raw.layerBSingle.candidate = false; }, 'layerBSingle.candidate'],
]) {
  test(`browser rejects performance candidate: ${name}`, () => {
    const input = passingReport();
    const chrome = input.browsers.chrome;
    change(chrome.encodings.identity);
    const browser = evaluateBrowserEntry(chrome);
    assert.equal(browser.status, 'PERFORMANCE_CANDIDATE_NOT_MET');
    assert.deepEqual(browser.admission, { functionalPassed: true, performanceCandidatePassed: false, reasons: [reason] });
    const report = evaluateReport(input);
    assert.equal(report.status, 'PERFORMANCE_CANDIDATE_NOT_MET');
    assert.equal(report.admission.overallPassed, false);
    assert.deepEqual(report.admission.reasons, [`chrome.${reason}`]);
  });
}

for (const [name, change] of [
  ['validHz', soak => { soak.validHz = 5.99; }],
  ['resultAgeMs.p95', soak => { soak.resultAgeMs.p95 = 250.1; }],
  ['queuePeak', soak => { soak.queuePeak = 2; }],
  ['candidate', soak => { soak.candidate = false; }],
]) {
  test(`soak rejects performance candidate: ${name}`, () => {
    const input = passingReport();
    change(input.thermalSoak.soak);
    const verdict = evaluateSoakResult(input.thermalSoak, { requestedSoakSec: 600 });
    assert.equal(verdict.status, 'PERFORMANCE_CANDIDATE_NOT_MET');
    assert.deepEqual(verdict.admission, { functionalPassed: true, performanceCandidatePassed: false, reasons: [`soak.${name}`] });
    const report = evaluateReport(input);
    assert.equal(report.status, 'PERFORMANCE_CANDIDATE_NOT_MET');
    assert.equal(report.thermalSoak.status, verdict.status);
    assert.ok(report.admission.reasons.includes(`thermalSoak.soak.${name}`));
  });
}

for (const [name, change, reason] of [
  ['no-face result invalid', fallback => { fallback.noFace.valid = 0; }, 'noFace'],
  ['full cascade missing', fallback => { delete fallback.fullCascade; }, 'fullCascade'],
  ['only two valid cascade frames', fallback => { fallback.fullCascade.valid = 2; }, 'fullCascade'],
  ['delegate was not CPU', fallback => { fallback.startup.delegateUsed = 'GPU'; }, 'delegateOrFallbackReason'],
  ['reason missing', fallback => { delete fallback.startup.fallbackReason; }, 'delegateOrFallbackReason'],
  ['worker was not terminated', fallback => { fallback.close.terminated = false; }, 'close'],
]) {
  test(`functional admission blocks invalid deterministic CPU fallback: ${name}`, () => {
    const input = passingReport();
    change(input.browsers.chrome.workersAndDelegates.deterministicFallback);
    const report = evaluateReport(input);
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.browsers.chrome.status, 'BLOCKED');
    assert.equal(report.admission.functionalPassed, false);
    assert.equal(report.admission.performanceCandidatePassed, true);
    assert.deepEqual(report.admission.reasons, [`chrome.deterministicFallback.${reason}`]);
  });
}

test('functional admission also requires clean network, valid Module Worker smoke, and a complete soak', () => {
  const input = passingReport();
  input.browsers.chrome.encodings.gzip.network.appOutsideOriginAttemptCount = 1;
  input.browsers.msedge.workersAndDelegates.moduleWorker.observation.valid = 0;
  input.thermalSoak.soak.seconds = 599.9;
  input.thermalSoak.soak.sections.middle.valid = 0;
  const report = evaluateReport(input);
  assert.equal(report.status, 'BLOCKED');
  assert.equal(report.thermalSoak.status, 'BLOCKED');
  assert.deepEqual(report.admission.reasons, [
    'chrome.gzip.uncleanCase', 'msedge.moduleWorker.observationOrCleanup', 'thermalSoak.soak.duration', 'thermalSoak.soak.sections',
  ]);
});

test('byte validation rejects both wrong length and same-length content changes', () => {
  const fingerprint = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
  assert.doesNotThrow(() => verifyBytes(Buffer.from('abc'), fingerprint, 'synthetic'));
  for (const payload of ['ab', 'abd']) {
    assert.throws(() => verifyBytes(Buffer.from(payload), fingerprint, 'synthetic'), /ASSET_MISMATCH/);
  }
});

test('server rejects the repository as asset source before opening it', async () => {
  await assert.rejects(startServer({ assetRoot: process.cwd() }), /ASSET_ROOT_OUTSIDE_CHECKOUT_REQUIRED/);
});

test('loopback rejection proxy survives raw CONNECT resets, counts denials and releases its port', async () => {
  const proxy = await rejectProxy();
  const { hostname: host, port } = new URL(proxy.origin);
  const sockets = [];
  const signal = AbortSignal.timeout(5000);
  let closing;
  const open = () => {
    const socket = createConnection({ host, port: Number(port) });
    sockets.push(socket);
    return socket;
  };
  try {
    const rejected = open();
    const rejectedClosed = once(rejected, 'close', { signal });
    let response = '';
    rejected.setEncoding('ascii');
    rejected.on('data', chunk => {
      response += chunk;
      if (response.includes('\r\n\r\n')) rejected.resetAndDestroy();
    });
    await once(rejected, 'connect', { signal });
    rejected.write('CONNECT rejected.invalid:443 HTTP/1.1\r\nHost: rejected.invalid:443\r\n\r\n');
    await rejectedClosed;
    assert.match(response, /^HTTP\/1\.1 403 Forbidden\r\n/);

    const partial = open();
    const partialClosed = once(partial, 'close', { signal });
    await once(partial, 'connect', { signal });
    await new Promise((resolve, reject) => {
      partial.write('CONNECT partial.invalid:443 HTTP/1.1\r\nHost:', error => error ? reject(error) : resolve());
    });
    partial.resetAndDestroy();
    await partialClosed;

    const surviving = open();
    const survivingClosed = once(surviving, 'close', { signal });
    let nextResponse = '';
    surviving.setEncoding('ascii');
    surviving.on('data', chunk => { nextResponse += chunk; });
    await once(surviving, 'connect', { signal });
    surviving.write('CONNECT next.invalid:443 HTTP/1.1\r\nHost: next.invalid:443\r\n\r\n');
    await survivingClosed;
    assert.match(nextResponse, /^HTTP\/1\.1 403 Forbidden\r\n/);
    assert.deepEqual(proxy.blocked, [
      { method: 'CONNECT', scheme: 'https:', host: 'rejected.invalid' },
      { method: 'CONNECT', scheme: 'https:', host: 'next.invalid' }
    ]);

    const idle = open();
    const idleClosed = once(idle, 'close', { signal });
    await once(idle, 'connect', { signal });
    closing = proxy.close();
    await Promise.all([idleClosed, closing]);
    await assert.rejects(once(open(), 'connect', { signal }), { code: 'ECONNREFUSED' });
  } finally {
    for (const socket of sockets) socket.destroy();
    await (closing ?? proxy.close());
  }
});

test('encoding honors supported encodings and explicit vetoes', () => {
  assert.equal(selectEncoding(undefined, 'auto'), 'identity');
  assert.equal(selectEncoding('gzip, br', 'auto'), 'br');
  assert.equal(selectEncoding('gzip, br', 'gzip'), 'gzip');
  assert.equal(selectEncoding('br;q=0, gzip;q=0', 'auto'), 'identity');
  assert.equal(selectEncoding('gzip;q=0, identity;q=0, br', 'gzip'), null);
  assert.equal(selectEncoding('identity;q=0, br;q=0.3, gzip;q=0.8', 'auto'), 'gzip');
});

test('CSP admits same-origin WASM but not external script, connect or worker sources', () => {
  assert.match(CSP, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(CSP, /connect-src 'self'/);
  assert.match(CSP, /worker-src 'self'/);
  assert.doesNotMatch(CSP, /https?:|unsafe-inline|'unsafe-eval'|\*/);
});

test('separate tool subtree remains ESM source without installed or packaged dependencies', async () => {
  for (const path of ['.', 'harness/']) {
    const members = await readdir(new URL(path, root), { withFileTypes: true });
    for (const member of members) {
      if (member.isDirectory()) assert.equal(member.name, 'harness');
      else assert.match(member.name, /^(?:\.gitattributes|[\w-]+(?:\.[\w-]+)*\.(?:mjs|js|json|html|css|md))$/);
    }
  }
  const pkg = JSON.parse(await readFile(new URL('../../package.json', root), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.ok(!pkg.dependencies?.['@mediapipe/tasks-vision'] && !pkg.devDependencies?.['@mediapipe/tasks-vision']);
});

test('isolated harness source has no camera, network destination or CommonJS dependency', async () => {
  const harness = new URL('harness/', root);
  for (const name of await readdir(harness)) {
    if (!/\.(?:html|mjs|js)$/.test(name)) continue;
    const source = await readFile(new URL(name, harness), 'utf8');
    assert.doesNotMatch(source, /getUserMedia|getDisplayMedia|https?:\/\/|\brequire\s*\(/, name);
  }
});
