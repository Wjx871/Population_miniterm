import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSET_ROOT, LOCK_URL, validateManifest, verifyBytes } from '../p2-d2-guide-assets/fetch_and_verify_assets.mjs';
import { ACTIONS, createLocalCalibrationEvidence } from './diag-evidence.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_UPSTREAM = 'http://127.0.0.1:8879';
const MAX_REQUEST = 3 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024;
const JSON_TYPE = 'application/json; charset=utf-8';
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', wasm: 'application/wasm', task: 'application/octet-stream',
};
const SOURCES = new Map([
  ['/', join(HERE, 'index.html')], ['/diag-app.mjs', join(HERE, 'diag-app.mjs')], ['/diag.css', join(HERE, 'diag.css')],
  ['/diag-direction.mjs', join(HERE, 'diag-direction.mjs')],
  ['/worker-mediapipe.mjs', resolve(HERE, '../p2-d3-adaptive-capture/worker-mediapipe.mjs')],
  ['/d2/render.mjs', resolve(HERE, '../p2-d2-guide-assets/harness/render.mjs')],
  ['/d2/render-yaw.mjs', resolve(HERE, '../p2-d3-adaptive-capture/render-yaw.mjs')],
  ...['candidate-config', 'pose-adapter', 'camera-frames', 'capture-machine', 'jpeg-budget', 'index'].map((name) => [
    `/core/${name}.js`, resolve(HERE, `../../src/modules/face-capture/${name}.js`),
  ]),
]);

/** Accept only the literal IPv4 loopback and a fixed port. No DNS, userinfo, path, scheme, or redirect expansion. */
export function validateLoopbackUpstream(value) {
  const port = typeof value === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/u.exec(value)?.[1];
  if (!port || Number(port) > 65535) throw new Error('D4_UPSTREAM_MUST_BE_IPV4_LOOPBACK');
  return Object.freeze({ hostname: '127.0.0.1', port: Number(port) });
}

/** Read only exact regular files, refusing symlinks/junction escapes before verified assets are loaded in RAM. */
async function readRegular(file) {
  const absolute = resolve(file);
  const stat = await lstat(absolute);
  const actual = await realpath(absolute);
  const canon = (s) => process.platform === 'win32' ? s.toLowerCase() : s;
  if (!stat.isFile() || stat.isSymbolicLink() || canon(absolute) !== canon(actual)) throw new Error('D4_UNSAFE_FILE_PATH');
  return readFile(absolute);
}

async function mountAssets() {
  const lock = validateManifest(JSON.parse(await readRegular(fileURLToPath(LOCK_URL))));
  const selected = new Set([...lock.runtimeSelection.classicSimdMinimum, ...lock.runtimeSelection.classicScalarCompatibility]);
  const mount = new Map();
  for (const item of [...lock.files, lock.model]) {
    if (!selected.has(item.deployPath)) continue;
    const bytes = await readRegular(join(ASSET_ROOT, lock.siteDirectory, item.deployPath.slice(1)));
    verifyBytes(bytes, item, item.deployPath);
    mount.set(item.deployPath, bytes);
  }
  if (mount.size !== selected.size) throw new Error('D4_ASSET_LOCK_INCOMPLETE');
  return mount;
}

class BridgeError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

function calibrationError({ code }) {
  return new BridgeError(code === 'INVALID_REQUEST' ? 400 : code === 'D4_EVIDENCE_WRITE_FAILED' ? 503 : 409, code);
}

async function collect(message, limit) {
  const length = message.headers['content-length'];
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > limit)) {
    throw new BridgeError(413, 'PAYLOAD_TOO_LARGE');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of message.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new BridgeError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function getCalibrationAction(body, contentType) {
  let parts;
  try { parts = await new Response(body, { headers: { 'Content-Type': contentType } }).formData(); }
  catch { throw new BridgeError(400, 'INVALID_REQUEST'); }
  const action = parts.get('expectedAction');
  const frames = parts.getAll('frames');
  if ([...parts.keys()].length !== 8 || parts.getAll('expectedAction').length !== 1 ||
    parts.getAll('clientSummary').length !== 1 || typeof parts.get('clientSummary') !== 'string' ||
    !ACTIONS.includes(action) || frames.length !== 6 || frames.some(f => typeof f === 'string' ||
      f.type !== 'image/jpeg' || f.size < 1 || f.size > 204800)) throw new BridgeError(400, 'INVALID_REQUEST');
  return action;
}

/** The diagnostic service only returns bounded summaries. Recheck at the browser boundary as well. */
function auditSummary(value, token, depth = 0) {
  if (depth > 12) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    return value.length <= 96 && !value.includes(token) && !/[\u0000-\u001f\u007f\\/]/u.test(value) &&
      !/base64|^data:/iu.test(value) && !/^[a-z0-9+=_-]{48,}$/iu.test(value);
  }
  if (Array.isArray(value)) return value.length <= 16 && value.every((item) => auditSummary(item, token, depth + 1));
  return !!value && typeof value === 'object' && Object.keys(value).length <= 24 && Object.entries(value).every(([key, item]) =>
    !key.includes(token) && /^[a-z][a-z0-9]{0,59}$/iu.test(key) &&
    !/^(token|authorization|image|images|rawFrame|frameBytes|embedding|embeddings|base64|exception|trace|stack|path)$/iu.test(key) &&
    auditSummary(item, token, depth + 1));
}

/** @param {{hostname:string, port:number}} upstream @param {string} route @param {string} token */
async function forward(upstream, route, token, body, contentType, signal) {
  const headers = { Accept: 'application/json', 'X-Face-Diag-Token': token };
  if (body) Object.assign(headers, { 'Content-Type': contentType, 'Content-Length': body.length });
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ ...upstream, path: route, method: body ? 'POST' : 'GET',
      headers, signal, agent: false, timeout: 15000 }, (upstreamResponse) => {
      // Raw node:http intentionally never follows HTTP redirects.
      const status = upstreamResponse.statusCode;
      if (![200, 400, 401, 413, 422, 429, 500, 503].includes(status) || upstreamResponse.headers['content-encoding'] ||
        !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(upstreamResponse.headers['content-type'] ?? '')) {
        upstreamResponse.destroy();
        reject(new Error('D4_UNEXPECTED_RESPONSE'));
        return;
      }
      void (async () => {
        try {
          const bytes = await collect(upstreamResponse, MAX_RESPONSE);
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          if (!value || Array.isArray(value) || typeof value !== 'object' || !auditSummary(value, token)) {
            throw new Error('D4_UNSAFE_SUMMARY');
          }
          resolve([status, value]);
        } catch (error) { upstreamResponse.destroy(); reject(error); }
      })();
    });
    outgoing.on('error', reject);
    outgoing.on('timeout', () => outgoing.destroy(new Error('D4_UPSTREAM_TIMEOUT')));
    outgoing.end(body);
  });
}

/**
 * Serve the isolated page and a two-route same-origin bridge. Browser headers never reach the upstream server.
 * @param {{port?:number, upstream?:string, allowCamera?:boolean, token?:string}} [options]
 */
export async function startDiagnosticsBridge({ port = 8766, upstream = DEFAULT_UPSTREAM,
  allowCamera = false, token = process.env.FACE_DIAG_TOKEN } = {}) {
  const target = validateLoopbackUpstream(upstream);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || typeof allowCamera !== 'boolean') throw new Error('D4_INVALID_OPTIONS');
  if (typeof token !== 'string' || !/^[\x21-\x7e]{32,256}$/u.test(token)) throw new Error('D4_TOKEN_REQUIRED');
  const assets = await mountAssets();
  const evidence = allowCamera ? await createLocalCalibrationEvidence() : null;
  const config = () => ({ allowCamera, ...(evidence ? { calibration: evidence.run.view(), evidenceId: evidence.evidenceId } : {}) });
  const headers = {
    'Content-Security-Policy': ["default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "connect-src 'self'",
      "img-src 'self' blob: data:", "worker-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
      "form-action 'none'"].join('; '),
    'Permissions-Policy': `camera=${allowCamera ? '(self)' : '()'}, microphone=(), geolocation=()`,
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  };
  let origin;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, keepAliveTimeout: 2000,
    connectionsCheckingInterval: 1000 }, async (req, res) => {
    const send = (status, value) => {
      const bytes = Buffer.from(JSON.stringify(value));
      res.writeHead(status, { ...headers, 'Content-Type': JSON_TYPE, 'Content-Length': bytes.length,
        ...(status >= 400 ? { Connection: 'close' } : {}) }).end(bytes);
    };
    try {
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) ||
        ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
      const path = req.url;
      if (req.method === 'GET' && path === '/bridge/config') return send(200, config());
      if (req.method === 'POST' && evidence && ['/bridge/calibration/page', '/bridge/calibration/start', '/bridge/calibration/stop'].includes(path)) {
        if (req.headers.origin !== origin || req.headers['x-face-diag-token']) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        const page = req.headers['x-d4-page'];
        if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u.test(page ?? '')) throw new BridgeError(400, 'INVALID_REQUEST');
        if ((await collect(req, 32)).length) throw new BridgeError(400, 'INVALID_REQUEST');
        try {
          if (path.endsWith('/page')) await evidence.run.attach(page);
          else if (path.endsWith('/start')) await evidence.run.startCapture(page, req.headers['x-d4-action']);
          else await evidence.run.stop(page, req.headers['x-d4-stop-reason'], req.headers['x-d4-stop-phase']);
        } catch (error) { throw calibrationError(error); }
        return send(200, config());
      }
      if (req.method === 'GET' && path === '/favicon.ico') return res.writeHead(204, headers).end();
      const route = path === '/bridge/diag/analyze' && req.method === 'POST' ? '/diag/v1/analyze'
        : path === '/bridge/diag/health' && req.method === 'GET' ? '/diag/v1/health' : null;
      if (route) {
        let body;
        let action;
        let capture;
        const page = req.headers['x-d4-page'];
        const contentType = req.headers['content-type'];
        if (req.method === 'POST') {
          if (req.headers.origin !== origin || req.headers['x-face-diag-token']) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
          if (req.headers['content-encoding'] ||
            !/^multipart\/form-data;\s*boundary=(?:"[\w-]{12,70}"|[\w-]{12,70})$/iu.test(contentType ?? '')) {
            throw new BridgeError(400, 'INVALID_REQUEST');
          }
          let reservationError;
          if (evidence) {
            try { capture = evidence.run.pendingCapture(page); }
            catch (error) { reservationError = calibrationError(error); }
          }
          try { body = await collect(req, MAX_REQUEST); }
          catch (error) {
            if (capture && !req.complete) await evidence.run.interruptCapture(capture);
            throw error;
          }
          if (reservationError) throw reservationError;
          if (evidence) action = await getCalibrationAction(body, contentType);
        }
        const cancel = new AbortController();
        const abortIfClosed = () => {
          if (!res.writableEnded) {
            if (capture) void evidence.run.interruptCapture(capture).catch(() => {});
            cancel.abort();
          }
        };
        if (res.destroyed) { abortIfClosed(); return; }
        res.once('close', abortIfClosed);
        const timer = setTimeout(() => cancel.abort(), 20_000);
        let attempt;
        const t0 = performance.now();
        try {
          if (action) {
            try { attempt = await evidence.run.begin(page, capture, action); }
            catch (error) { throw calibrationError(error); }
            if (cancel.signal.aborted) {
              await evidence.run.complete(attempt, null, null, performance.now() - t0);
              return;
            }
          }
          let result;
          try { result = await forward(target, route, token, body, contentType, cancel.signal); }
          catch {
            if (attempt) await evidence.run.complete(attempt, 502, { publicErrorCode: 'D4_DIAGNOSTIC_UNAVAILABLE' }, performance.now() - t0);
            throw new BridgeError(502, 'D4_DIAGNOSTIC_UNAVAILABLE');
          }
          if (attempt) {
            const sanitized = await evidence.run.complete(attempt, ...result, performance.now() - t0);
            result[1].calibrationOutcome = sanitized.outcome;
          }
          if (!res.destroyed) send(...result);
          return;
        } finally { clearTimeout(timer); res.off('close', abortIfClosed); }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new BridgeError(404, 'NOT_FOUND');
      const asset = assets.get(path);
      const file = SOURCES.get(path);
      if (!asset && !file) throw new BridgeError(404, 'NOT_FOUND');
      const bytes = asset ?? await readRegular(file);
      const extension = path === '/' ? 'html' : path.split('.').at(-1);
      res.writeHead(200, { ...headers, 'Content-Type': CONTENT_TYPES[extension], 'Content-Length': bytes.length })
        .end(req.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (res.destroyed) return;
      req.resume();
      const status = error instanceof BridgeError ? error.status : 502;
      send(status, { overallStatus: 'REJECT', publicErrorCode: error instanceof BridgeError ? error.message : 'D4_DIAGNOSTIC_UNAVAILABLE' });
    }
  });
  const destroy = (socket) => { if (!socket.destroyed) socket.destroy(); };
  server.on('clientError', (_error, socket) => destroy(socket));
  server.on('connection', (socket) => socket.on('error', () => destroy(socket)));
  try { await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  }); } catch (error) { await evidence?.close(); throw error; }
  origin = `http://127.0.0.1:${server.address().port}`;
  let closing;
  return { origin, close: () => closing ??= new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }).finally(() => evidence?.close()) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const options = {};
    const seen = new Set();
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (seen.has(arg)) throw new Error('D4_INVALID_OPTIONS');
      seen.add(arg);
      if (arg === '--allow-camera') options.allowCamera = true;
      else if (arg === '--port' && /^\d{1,5}$/u.test(args[i + 1] ?? '')) options.port = Number(args[++i]);
      else if (arg === '--upstream' && args[i + 1]) options.upstream = args[++i];
      else throw new Error('D4_INVALID_OPTIONS');
    }
    const bridge = await startDiagnosticsBridge(options);
    console.log(bridge.origin);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void bridge.close());
  } catch (error) {
    const safe = ['D4_UPSTREAM_MUST_BE_IPV4_LOOPBACK', 'D4_TOKEN_REQUIRED', 'D4_INVALID_OPTIONS'];
    console.error(safe.includes(error?.message) ? error.message : 'D4_BRIDGE_START_FAILED');
    process.exitCode = 1;
  }
}
