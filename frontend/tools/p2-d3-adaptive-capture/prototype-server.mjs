import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSET_SITE = 'D:/CodexTemp/p2-d2-guide-assets/site-0.10.35';
const JSON_TYPE = 'application/json; charset=utf-8';
const INPUT_LIMITS = Object.freeze({ maxWidth: 640, maxHeight: 480, maxFrameBytes: 204800, maxRequestBytes: 3145728 });
const POLICIES = new Set(['6/500/8', '8/750/8', '3/500/3']);
const CONSENT = Object.freeze({ version: 'face-consent-v1', text: '本机合成数据原型，不采集真人。' });
const MOCK_SESSION = 'Bearer d3-synthetic-session';
const MOCK_USERNAME = 'synthetic-viewer';
const REAUTH = '/api/me/face/reauth';
const LOGIN_CHALLENGE = '/api/auth/face/challenge';
const SUBMIT = new Map([
  ['/api/me/face/enroll', 'ENROLL'], ['/api/me/face/template/update', 'UPDATE'], ['/api/auth/face/login', 'LOGIN'],
]);
const HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "connect-src 'self'", "img-src 'self' blob: data:",
    "worker-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
  ].join('; '),
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8', mjs: 'text/javascript; charset=utf-8', js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', wasm: 'application/wasm', task: 'application/octet-stream',
};
const SOURCES = new Map([
  ['/', join(HERE, 'index.html')], ['/prototype-app.mjs', join(HERE, 'prototype-app.mjs')],
  ['/prototype.css', join(HERE, 'prototype.css')], ['/worker-mediapipe.mjs', join(HERE, 'worker-mediapipe.mjs')],
  ['/render-yaw.mjs', join(HERE, 'render-yaw.mjs')],
  ['/d2/render.mjs', resolve(HERE, '../p2-d2-guide-assets/harness/render.mjs')],
  ...['candidate-config', 'pose-adapter', 'camera-frames', 'capture-machine', 'jpeg-budget', 'index'].map((name) => [
    `/core/${name}.js`, resolve(HERE, `../../src/modules/face-capture/${name}.js`),
  ]),
]);

/** @param {string} file @returns {Promise<Buffer>} */
async function readRegular(file) {
  const absolute = resolve(file);
  const stat = await lstat(absolute);
  const actual = await realpath(absolute);
  const normalize = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (!stat.isFile() || stat.isSymbolicLink() || normalize(absolute) !== normalize(actual)) {
    throw new Error('D3_FILE_PATH_NOT_REGULAR');
  }
  return readFile(absolute);
}

async function mountMediaPipe() {
  const lock = JSON.parse(await readRegular(resolve(HERE, '../p2-d2-guide-assets/manifest.lock.json')));
  if (lock.packageVersion !== '0.10.35' || lock.siteDirectory !== 'site-0.10.35') throw new Error('D3_ASSET_LOCK_MISMATCH');
  const mounted = new Map();
  for (const asset of [...lock.files, lock.model]) {
    if (!asset.deployPath || asset.role === 'commonjs-alternate') continue;
    if (!/^\/assets\/mediapipe\/(?:wasm\/)?[\w.-]+\.(?:mjs|js|wasm|task)$/u.test(asset.deployPath)) {
      throw new Error('D3_ASSET_PATH_INVALID');
    }
    const bytes = await readRegular(join(ASSET_SITE, asset.deployPath.slice(1)));
    if (bytes.length !== asset.bytes || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) {
      throw new Error('D3_ASSET_BYTES_MISMATCH');
    }
    mounted.set(asset.deployPath, bytes);
  }
  return mounted;
}

class MockError extends Error {
  /** @param {number} status @param {string} code */
  constructor(status, code) { super(code); this.status = status; }
}

function invalid() { return new MockError(400, 'INVALID_REQUEST'); }
function oversized() { return new MockError(413, 'PAYLOAD_TOO_LARGE'); }

/** @param {import('node:http').IncomingMessage} request @param {number} limit */
async function readBody(request, limit) {
  if (request.headers['content-encoding']) throw invalid();
  const length = request.headers['content-length'];
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > limit)) throw oversized();
  const parts = [];
  let size = 0;
  // Do not destroy the socket on early iterator return: the handler still sends the 413.
  for await (const bytes of request.iterator({ destroyOnReturn: false })) {
    size += bytes.length;
    if (size > limit) throw oversized();
    parts.push(bytes);
  }
  return Buffer.concat(parts, size);
}

/** @param {import('node:http').IncomingMessage} request @param {string[]} keys */
async function readJson(request, keys) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(request.headers['content-type'] ?? '')) throw invalid();
  const bytes = await readBody(request, 4096);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || Array.isArray(value) || typeof value !== 'object' ||
      JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) throw invalid();
    return value;
  } catch { throw invalid(); }
}

/**
 * The browser creates the boundary; parse the bounded body as bytes so JPEG data
 * is never interpreted as text. Only this prototype's canonical FormData is accepted.
 * @param {Buffer} body @param {string | undefined} contentType @param {boolean} login
 */
function parseMultipart(body, contentType, login) {
  const boundary = /^multipart\/form-data;\s*boundary=(?:"([\w-]{12,70})"|([\w-]{12,70}))$/iu.exec(contentType ?? '');
  if (!boundary) throw invalid();
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  const separator = Buffer.from(`\r\n${delimiter}`);
  const fields = new Map();
  const frames = [];
  let cursor = 0;
  while (true) {
    if (!body.subarray(cursor, cursor + delimiter.length).equals(delimiter)) throw invalid();
    cursor += delimiter.length;
    if (body[cursor] === 45 && body[cursor + 1] === 45) {
      if (cursor + 2 !== body.length && !body.subarray(cursor + 2).equals(Buffer.from('\r\n'))) throw invalid();
      break;
    }
    if (body[cursor] !== 13 || body[cursor + 1] !== 10) throw invalid();
    cursor += 2;
    const endHeaders = body.indexOf('\r\n\r\n', cursor);
    if (endHeaders < cursor || endHeaders - cursor > 256) throw invalid();
    const headers = body.toString('latin1', cursor, endHeaders).split('\r\n');
    const endPart = body.indexOf(separator, endHeaders + 4);
    if (endPart < 0) throw invalid();
    const value = body.subarray(endHeaders + 4, endPart);
    cursor = endPart + 2;
    if (fields.size < (login ? 2 : 1)) {
      const field = fields.size === 0 ? 'challengeId' : 'username';
      if (headers.length !== 1 || headers[0] !== `Content-Disposition: form-data; name="${field}"` ||
        value.length === 0 || value.length > 128) throw invalid();
      fields.set(field, value.toString('utf8'));
      continue;
    }
    const filename = `frame-${String(frames.length).padStart(3, '0')}.jpg`;
    if (headers.length !== 2 || headers[0] !== `Content-Disposition: form-data; name="frames"; filename="${filename}"` ||
      headers[1] !== 'Content-Type: image/jpeg' || frames.length >= 8) throw invalid();
    frames.push(value);
  }
  if (fields.size !== (login ? 2 : 1) || frames.length < 3) throw invalid();
  return { fields, frames };
}

/** @param {number[]} sizes @param {Buffer} symbols */
function huffmanTable(sizes, symbols) {
  const table = new Map();
  let code = 0;
  let symbol = 0;
  for (let length = 1; length <= 16; length += 1) {
    const size = sizes[length - 1];
    if (code + size > 2 ** length) throw invalid();
    for (let n = 0; n < size; n += 1) table.set((2 ** length) + code++, symbols[symbol++]);
    code *= 2;
  }
  return table;
}

/**
 * Check the canonical Chrome baseline JPEG and the synthetic orientation fiducials.
 * Only chroma block averages at the two markers are retained; the mock never
 * decodes a portrait or infers orientation from a human. Progressive scans and
 * custom camera encoders are intentionally outside this local test protocol.
 * @param {Buffer} bytes @param {{maxWidth:number,maxHeight:number,maxFrameBytes:number}} policy
 */
function verifySyntheticJpeg(bytes, policy) {
  if (bytes.length > policy.maxFrameBytes) throw oversized();
  if (bytes.length < 32 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
    throw invalid();
  }
  let width;
  let height;
  let scan;
  let cursor = 2;
  const components = new Map();
  const quantization = new Map();
  const tables = new Map();
  while (cursor < bytes.length - 2 && !scan) {
    if (bytes[cursor++] !== 255) throw invalid();
    const kind = bytes[cursor++];
    if (cursor + 2 >= bytes.length) throw invalid();
    const length = bytes.readUInt16BE(cursor);
    const end = cursor + length;
    if (length < 2 || end > bytes.length - 2) throw invalid();
    cursor += 2;
    if (kind === 0xc0) {
      if (components.size || length !== 17 || bytes[cursor] !== 8 || bytes[cursor + 5] !== 3) throw invalid();
      height = bytes.readUInt16BE(cursor + 1);
      width = bytes.readUInt16BE(cursor + 3);
      if (width < 64 || width > policy.maxWidth || height < 40 || height > policy.maxHeight) throw invalid();
      for (let p = cursor + 6; p < end; p += 3) {
        const id = bytes[p];
        const h = bytes[p + 1] >> 4;
        const v = bytes[p + 1] & 15;
        if (id < 1 || id > 3 || components.has(id) || ![1, 2].includes(h) || ![1, 2].includes(v)) throw invalid();
        components.set(id, { h, v, q: bytes[p + 2], dc: 0 });
      }
    } else if (kind === 0xdb) {
      for (let p = cursor; p < end; p += 65) {
        const selector = bytes[p];
        if (p + 65 > end || selector > 3 || bytes[p + 1] === 0 || quantization.has(selector)) throw invalid();
        quantization.set(selector, bytes[p + 1]);
      }
    } else if (kind === 0xc4) {
      for (let p = cursor; p < end;) {
        if (p + 17 > end) throw invalid();
        const selector = bytes[p++];
        const counts = [...bytes.subarray(p, p + 16)];
        p += 16;
        const count = counts.reduce((sum, n) => sum + n, 0);
        if (p + count > end || count === 0 || count > 256 || tables.has(selector)) throw invalid();
        tables.set(selector, huffmanTable(counts, bytes.subarray(p, p + count)));
        p += count;
      }
    } else if (kind === 0xda) {
      if (length !== 12 || components.size !== 3 || bytes[cursor] !== 3 ||
        bytes[cursor + 7] !== 0 || bytes[cursor + 8] !== 63 || bytes[cursor + 9] !== 0) throw invalid();
      scan = [];
      const seen = new Set();
      for (let p = cursor + 1; p < cursor + 7; p += 2) {
        const id = bytes[p];
        const component = components.get(id);
        const dcTable = tables.get(bytes[p + 1] >> 4);
        const acTable = tables.get(16 + (bytes[p + 1] & 15));
        if (seen.has(id) || !dcTable || !acTable || !component || !quantization.has(component.q)) throw invalid();
        seen.add(id);
        scan.push({ id, component, dcTable, acTable });
      }
    } else if (kind === 0xe1 || (!(kind >= 0xe0 && kind <= 0xef) && kind !== 0xfe)) {
      // The browser's baseline encoder uses no restart intervals or extra scans.
      throw invalid();
    }
    cursor = end;
  }
  if (!scan) throw invalid();
  const maxH = Math.max(...scan.map(({ component }) => component.h));
  const maxV = Math.max(...scan.map(({ component }) => component.v));
  let bits = 0;
  let octet = 0;
  function bit() {
    if (!bits) {
      if (cursor >= bytes.length - 2) throw invalid();
      octet = bytes[cursor++];
      if (octet === 255 && bytes[cursor++] !== 0) throw invalid();
      bits = 8;
    }
    return (octet >> --bits) & 1;
  }
  function amplitude(length) {
    let value = 0;
    for (let i = 0; i < length; i += 1) value = value * 2 + bit();
    return length && value < (2 ** (length - 1)) ? value - (2 ** length) + 1 : value;
  }
  function symbol(table) {
    let code = 1;
    for (let i = 0; i < 16; i += 1) {
      code = code * 2 + bit();
      if (table.has(code)) return table.get(code);
    }
    throw invalid();
  }
  const chroma = [[], []];
  for (let y = 0; y < height; y += 8 * maxV) {
    for (let x = 0; x < width; x += 8 * maxH) {
      for (const { id, component, dcTable, acTable } of scan) {
        const { h, v, q } = component;
        for (let row = 0; row < v; row += 1) {
          for (let column = 0; column < h; column += 1) {
            const dcSize = symbol(dcTable);
            if (dcSize > 11) throw invalid();
            component.dc += amplitude(dcSize);
            for (let offset = 1; offset < 64;) {
              const ac = symbol(acTable);
              if (ac === 0) break;
              const size = ac & 15;
              offset += (ac >> 4) + 1;
              if (offset > 64 || size > 10 || (size === 0 && ac !== 0xf0)) throw invalid();
              amplitude(size);
            }
            const stepX = 8 * maxH / h;
            const stepY = 8 * maxV / v;
            const x0 = x + column * stepX;
            const y0 = y + row * stepY;
            // Probe fully covered 8/16 px blocks at x=24 and x=width-24, y=24.
            if (id > 1 && y0 <= 24 && y0 + stepY > 24) {
              [24, width - 24].forEach((point, side) => {
                if (x0 <= point && x0 + stepX > point) chroma[side][id - 2] = component.dc * quantization.get(q) / 8;
              });
            }
          }
        }
      }
    }
  }
  if (cursor !== bytes.length - 2) throw invalid();
  const [[leftCb, leftCr], [rightCb, rightCr]] = chroma;
  if (!(leftCb < -20 && leftCr > 45 && rightCb > 45 && rightCr < -10)) throw invalid();
  return { width, height, bytes: bytes.length, nonMirrored: true };
}

function faceStatus(enrolledAt, updatedAt, templateVersion) {
  const active = enrolledAt !== null;
  return { status: active ? 'ACTIVE' : 'NOT_ENROLLED', enrolledAt, updatedAt, revokedAt: null,
    templateVersion, roleRestricted: false, faceServiceAvailable: true,
    canEnroll: !active, canUpdate: active, canRevoke: active, consent: CONSENT };
}

/**
 * @param {{port?:number, challengeTtlMs?:number}} [options]
 * @returns {Promise<{origin:string,receipts:Array<object>,close:()=>Promise<void>}>}
 */
export async function startPrototypeServer({ port = 0, challengeTtlMs = 120000 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(challengeTtlMs) ||
    challengeTtlMs < 1000 || challengeTtlMs > 120000) throw new Error('D3_SERVER_OPTIONS_INVALID');
  const assets = await mountMediaPipe();
  const receipts = [];
  const challenges = new Map();
  let enrolledAt = null;
  let updatedAt = null;
  let templateVersion = null;
  let serial = 0;
  let origin;
  function issue(request, purpose) {
    const profile = request.headers['x-d3-capture-policy'] ?? '6/500/8';
    const action = request.headers['x-d3-action'] ?? 'TURN_LEFT';
    if (!POLICIES.has(profile) || !['TURN_LEFT', 'TURN_RIGHT'].includes(action)) throw invalid();
    const [targetFrames, captureIntervalMs, maxFrames] = profile.split('/').map(Number);
    const now = Date.now();
    for (const [id, challenge] of challenges) if (now > challenge.expiresAt + 120000) challenges.delete(id);
    if (challenges.size >= 128) throw new MockError(429, 'RATE_LIMITED');
    const data = { challengeId: randomUUID(), purpose, action, expiresAt: now + challengeTtlMs,
      expiresIn: challengeTtlMs / 1000, capturePolicy: { targetFrames, captureIntervalMs, maxFrames, ...INPUT_LIMITS } };
    challenges.set(data.challengeId, { ...data, serial: ++serial, profile, expectedVersion: templateVersion });
    return data;
  }
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 2000 }, async (request, response) => {
    const send = (code, data, message = 'ok') => {
      const body = JSON.stringify({ code, message, data, timestamp: Date.now() });
      response.writeHead(code, { ...HEADERS, 'Content-Type': JSON_TYPE, 'Content-Length': Buffer.byteLength(body),
        ...(code >= 400 ? { Connection: 'close' } : {}), ...(code === 429 ? { 'Retry-After': '5' } : {}) }).end(body);
    };
    try {
      if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) {
        throw new MockError(421, 'WRONG_ORIGIN');
      }
      const path = request.url;
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (path === '/favicon.ico') return response.writeHead(204, HEADERS).end();
        const source = SOURCES.get(path);
        const asset = assets.get(path);
        if (!source && !asset) throw new MockError(404, 'NOT_FOUND');
        const bytes = asset ?? await readRegular(source);
        const type = CONTENT_TYPES[(path === '/' ? 'index.html' : path).split('.').at(-1)];
        return response.writeHead(200, { ...HEADERS, 'Content-Type': type, 'Content-Length': bytes.length })
          .end(request.method === 'HEAD' ? undefined : bytes);
      }
      if (request.method !== 'POST' || ((!SUBMIT.has(path)) && ![REAUTH, LOGIN_CHALLENGE].includes(path))) {
        throw new MockError(404, 'NOT_FOUND');
      }
      if (path.startsWith('/api/me/') && request.headers.authorization !== MOCK_SESSION) throw new MockError(401, 'AUTH_REQUIRED');
      if (path === REAUTH) {
        const value = await readJson(request, ['purpose', 'currentPassword', 'consentAccepted', 'consentVersion']);
        if (!['ENROLL', 'UPDATE'].includes(value.purpose) || typeof value.currentPassword !== 'string' ||
          typeof value.consentVersion !== 'string') throw invalid();
        if (value.consentAccepted !== true) throw new MockError(422, 'CONSENT_REQUIRED');
        if (value.currentPassword !== 'synthetic-only') throw new MockError(422, 'REAUTH_FAILED');
        if (value.consentVersion !== CONSENT.version) throw new MockError(409, 'CONSENT_CHANGED');
        if (value.purpose === 'UPDATE' && enrolledAt === null) throw new MockError(409, 'TEMPLATE_CONFLICT');
        if (value.purpose === 'ENROLL' && enrolledAt !== null) throw new MockError(409, 'TEMPLATE_CONFLICT');
        return send(200, issue(request, value.purpose));
      }
      if (path === LOGIN_CHALLENGE) {
        const value = await readJson(request, ['username']);
        if (typeof value.username !== 'string' || value.username.trim() !== MOCK_USERNAME) throw invalid();
        return send(200, issue(request, 'LOGIN'));
      }
      const purpose = SUBMIT.get(path);
      const body = await readBody(request, INPUT_LIMITS.maxRequestBytes);
      const { fields, frames } = parseMultipart(body, request.headers['content-type'], purpose === 'LOGIN');
      const id = fields.get('challengeId');
      const challenge = challenges.get(id);
      if (!challenge || challenge.purpose !== purpose ||
        (purpose === 'LOGIN' && fields.get('username').trim() !== MOCK_USERNAME)) throw new MockError(409, 'CHALLENGE_INVALID');
      if (Date.now() >= challenge.expiresAt) throw new MockError(410, 'CHALLENGE_EXPIRED');
      const { capturePolicy } = challenge;
      if (frames.length !== capturePolicy.targetFrames || frames.length > capturePolicy.maxFrames) throw invalid();
      const details = frames.map((jpeg) => verifySyntheticJpeg(jpeg, capturePolicy));
      challenges.delete(id);
      if (purpose === 'LOGIN') {
        receipts.push({ purpose, challengeSerial: challenge.serial, policy: challenge.profile, details, bodyBytes: body.length });
        return send(200, { token: 'd3-synthetic-result', tokenType: 'Bearer', expiresIn: 120,
          user: { userId: 1, username: MOCK_USERNAME, realName: 'Synthetic viewer', roleCode: 'VIEWER', roleName: 'Synthetic viewer',
            roleLevel: 'L1', dataScope: 'SELF', departmentId: null, departmentName: null, regionCode: null, permissions: [] } });
      }
      if (challenge.expectedVersion !== templateVersion) throw new MockError(409, 'TEMPLATE_CONFLICT');
      updatedAt = Date.now();
      enrolledAt ??= updatedAt;
      templateVersion = randomUUID();
      receipts.push({ purpose, challengeSerial: challenge.serial, policy: challenge.profile, details, bodyBytes: body.length });
      return send(200, faceStatus(enrolledAt, updatedAt, templateVersion));
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof MockError) {
        request.resume();
        return send(error.status, { errorCode: error.message, ...(error.status === 429 ? { retryAfterSeconds: 5 } : {}) }, error.message);
      }
      return send(503, { errorCode: 'FACE_SERVICE_UNAVAILABLE' }, 'FACE_SERVICE_UNAVAILABLE');
    }
  });
  const destroySocket = (socket) => { if (!socket.destroyed) socket.destroy(); };
  server.on('connection', (socket) => socket.on('error', () => destroySocket(socket)));
  server.on('clientError', (_error, socket) => destroySocket(socket));
  const listening = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await listening;
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, receipts, close: () => new Promise((done, fail) => {
    server.close((error) => error ? fail(error) : done());
    server.closeAllConnections();
  }) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--port' || !/^\d{1,5}$/u.test(args[1]))) {
    throw new Error('Usage: node prototype-server.mjs [--port PORT]');
  }
  const app = await startPrototypeServer({ port: Number(args[1] ?? 0) });
  console.log(app.origin);
  process.once('SIGINT', () => void app.close());
  process.once('SIGTERM', () => void app.close());
}
