import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { promisify } from 'node:util';

const here = fileURLToPath(new URL('.', import.meta.url));
const checkout = resolve(here, '../../..');
export const DEFAULT_ASSET_ROOT = 'D:/CodexTemp/p2-d2-guide-assets';
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'"
].join('; ');
const HEADERS = {
  'Content-Security-Policy': CSP,
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};
const TYPES = {
  html: 'text/html; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  wasm: 'application/wasm',
  task: 'application/octet-stream',
  css: 'text/css; charset=utf-8'
};
const gz = promisify(gzip);
const br = promisify(brotliCompress);

/** @param {string} root @param {string} target */
function contained(root, target) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/** Refuse path aliases, encoded separators, traversal, Windows DOS devices and alternate data streams.
 * @param {string} pathname */
export function safeStaticPath(pathname) {
  return typeof pathname === 'string' && /^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*)?$/.test(pathname) &&
    !pathname.split('/').some(part => part.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

/** @param {string} root @param {string} name */
async function ordinaryFile(root, name) {
  const parts = name.split('/');
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = join(file, part);
    const info = await lstat(file);
    if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())) {
      throw new Error('STATIC_ASSET_NOT_ORDINARY');
    }
  }
  if (!contained(root, await realpath(file))) throw new Error('STATIC_ASSET_OUTSIDE_ROOT');
  return readFile(file);
}

/** @param {string|undefined} header @param {'auto'|'identity'|'gzip'|'br'} mode */
export function selectEncoding(header, mode) {
  const prefs = new Map(String(header ?? '').toLowerCase().split(',').flatMap(item => {
    const match = /^\s*([\w*-]+)\s*(?:;\s*q=(0(?:\.\d{1,3})?|1(?:\.0{1,3})?)\s*)?$/.exec(item);
    return match ? [[match[1], Number(match[2] ?? '1')]] : [];
  }));
  const accepted = name => prefs.get(name) ?? (name === 'identity' ? (prefs.get('*') === 0 ? 0 : 1) : (prefs.get('*') ?? 0));
  const choices = (mode === 'auto' ? ['br', 'gzip', 'identity'] : [mode, 'identity'])
    .filter(name => accepted(name) > 0);
  if (mode !== 'auto' && choices.includes(mode)) return mode;
  return choices.sort((a, b) => accepted(b) - accepted(a))[0] ?? null;
}

/** @param {Buffer} body */
function sha(body) {
  return createHash('sha256').update(body).digest('hex');
}

/** @param {Buffer} raw @param {string} encoding */
async function representation(raw, encoding) {
  if (encoding === 'gzip') return gz(raw, { level: 6 });
  if (encoding === 'br') return br(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
  return raw;
}

/** Serve an exact locked set without exposing the general checkout or the asset directory.
 * @param {{assetRoot?: string, encoding?: 'auto'|'identity'|'gzip'|'br', fault?: 'missing'|'corrupt'|'no-wasm-policy'}} options
 */
export async function startServer({ assetRoot = DEFAULT_ASSET_ROOT, encoding = 'auto', fault } = {}) {
  if (!['auto', 'identity', 'gzip', 'br'].includes(encoding) || ![undefined, 'missing', 'corrupt', 'no-wasm-policy'].includes(fault)) {
    throw new Error('STATIC_OPTIONS_INVALID');
  }
  const configured = resolve(assetRoot);
  if (contained(checkout, configured) || (await lstat(configured)).isSymbolicLink()) {
    throw new Error('ASSET_ROOT_OUTSIDE_CHECKOUT_REQUIRED');
  }
  const root = await realpath(configured);
  if (contained(await realpath(checkout), root)) throw new Error('ASSET_ROOT_OUTSIDE_CHECKOUT_REQUIRED');
  const manifest = JSON.parse(await readFile(join(here, 'manifest.lock.json'), 'utf8'));
  if (!/^site-\d+\.\d+\.\d+$/.test(manifest.siteDirectory)) throw new Error('STATIC_SITE_DIRECTORY_INVALID');
  const files = new Map();
  const assetPrefix = '/assets/mediapipe/';
  const servedAssets = [manifest.model, ...manifest.files.filter(file => file.deployPath != null)];
  for (const asset of servedAssets) {
    const { deployPath, bytes, sha256 } = asset;
    if (!deployPath.startsWith(assetPrefix) || !safeStaticPath(deployPath) || files.has(deployPath) ||
        !TYPES[deployPath.split('.').at(-1)]) {
      throw new Error('STATIC_ASSET_PATH_INVALID');
    }
    const raw = await ordinaryFile(root, manifest.siteDirectory + deployPath);
    if (raw.length !== bytes || sha(raw) !== sha256) throw new Error('STATIC_ASSET_LOCK_MISMATCH');
    if (deployPath === assetPrefix + 'face_landmarker.task' && fault === 'missing') continue;
    // Fault payload is ephemeral and never replaces a locked file on disk.
    const body = deployPath === assetPrefix + 'face_landmarker.task' && fault === 'corrupt' ?
      Buffer.from('INVALID_TEST_ASSET') : raw;
    files.set(deployPath, { body, immutableInput: true, encodings: new Map() });
  }
  const harnessRoot = join(here, 'harness');
  for (const name of await readdir(harnessRoot)) {
    const pathname = '/harness/' + name;
    if (!safeStaticPath(pathname) || !/\.(?:html|mjs|js|css)$/.test(name)) continue;
    files.set(pathname, { body: await ordinaryFile(harnessRoot, name), immutableInput: false, encodings: new Map() });
  }
  if (!files.has('/harness/index.html')) throw new Error('HARNESS_INDEX_MISSING');
  files.set('/', files.get('/harness/index.html'));

  // Prepare server-side compressed representations before the browser measurements.
  // The recorded body bytes do not depend on on-the-fly compression latency.
  const encodings = encoding === 'auto' ? ['identity', 'gzip', 'br'] : [...new Set(['identity', encoding])];
  for (const entry of new Set(files.values())) {
    for (const variant of encodings) {
      const body = await representation(entry.body, variant);
      entry.encodings.set(variant, { body, etag: '"' + sha(body) + '-' + variant + '"' });
    }
  }
  /** @type {{method: string, path: string, status: number, encoding: string, bodyBytes: number, rawBytes: number, ifNoneMatch: boolean, etag: string|null}[]} */
  const requests = [];
  const securityHeaders = fault === 'no-wasm-policy' ?
    { ...HEADERS, 'Content-Security-Policy': CSP.replace(" 'wasm-unsafe-eval'", '') } : HEADERS;
  let origin = '';
  const server = createServer((req, res) => {
    const method = req.method ?? '';
    const pathname = req.url ?? '';
    const acceptedPath = safeStaticPath(pathname);
    const ifNoneMatch = req.headers['if-none-match'] != null;
    const record = (status, variant = 'identity', bodyBytes = 0, rawBytes = 0, etag = null) =>
      requests.push({ method, path: files.has(pathname) || (acceptedPath && pathname === assetPrefix + 'face_landmarker.task') ? pathname :
        (pathname === '/favicon.ico' ? pathname : '[unmapped]'), status, encoding: variant, bodyBytes, rawBytes, ifNoneMatch, etag });
    const reject = (code, headers = {}) => {
      record(code);
      res.writeHead(code, { ...securityHeaders, 'Cache-Control': 'no-store', ...headers }).end();
    };
    if (req.headers.host !== origin.slice('http://'.length)) return reject(421);
    if (method !== 'GET' && method !== 'HEAD') return reject(405, { Allow: 'GET, HEAD' });
    if (pathname === '/favicon.ico') return reject(204);
    const entry = acceptedPath ? files.get(pathname) : undefined;
    if (!entry) return reject(404);
    const variant = selectEncoding(req.headers['accept-encoding'], encoding);
    if (!variant) return reject(406, { Vary: 'Accept-Encoding' });
    const { body, etag } = entry.encodings.get(variant);
    const etags = (req.headers['if-none-match'] ?? '').split(',').map(value => value.trim().replace(/^W\//, ''));
    const conditional = entry.immutableInput && (etags.includes(etag) || etags.includes('*'));
    const status = conditional ? 304 : 200;
    const contentType = TYPES[(pathname === '/' ? '.html' : pathname).split('.').at(-1)];
    const headers = {
      ...securityHeaders,
      'Content-Type': contentType,
      'Cache-Control': entry.immutableInput ? 'public, max-age=0, must-revalidate' : 'no-store',
      ETag: etag,
      Vary: 'Accept-Encoding',
      ...(variant === 'identity' ? {} : { 'Content-Encoding': variant }),
      ...(conditional ? {} : { 'Content-Length': body.length })
    };
    record(status, variant, conditional || method === 'HEAD' ? 0 : body.length, entry.body.length, etag);
    res.writeHead(status, headers).end(conditional || method === 'HEAD' ? undefined : body);
  });
  /** @param {import('node:net').Socket} socket */
  const destroySocket = (socket) => { if (!socket.destroyed) socket.destroy(); };
  server.on('connection', (socket) => socket.on('error', () => destroySocket(socket)));
  server.on('clientError', (_error, socket) => destroySocket(socket));
  await new Promise((success, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', fail);
      success();
    });
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, requests, close: () => new Promise((success, fail) => {
    server.close(error => error ? fail(error) : success());
    server.closeAllConnections();
  }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const app = await startServer();
  console.log(app.origin);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
}
