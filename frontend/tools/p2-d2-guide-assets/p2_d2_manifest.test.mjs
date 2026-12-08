import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { CSP, safeStaticPath, selectEncoding, startServer } from './static_harness_server.mjs';
import { assertExternalRoot, safeRelativePath, validateManifest, verifyBytes } from './fetch_and_verify_assets.mjs';
import { rejectProxy } from './run_p2_d2_verification.mjs';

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
