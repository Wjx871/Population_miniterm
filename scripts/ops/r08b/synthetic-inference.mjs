import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { noFaceFrame } from '../r08a/r08-stage-b.mjs';
import { VERSIONS } from '../r08a/r08-config.mjs';
import { requireB2 } from './rate-windows.mjs';

// Match the frozen Java client. The task's /internal/v1/analyze shorthand is not an alias.
export const ANALYZE = '/internal/v1/face/analyze';
const FRAME_MAX = 200 * 1024;
const BODY_MAX = 8 * FRAME_MAX + 8192;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const tokenFormat = /^[!-~]{32,512}$/u;
const boundaryFormat = /^multipart\/form-data; boundary=(face-[a-f0-9-]{36})$/u;
const fields = ['requestId', 'purpose', 'expectedAction', ...Object.keys(VERSIONS)];
const textHeader = /^Content-Disposition: form-data; name="([A-Za-z]+)"\r\nContent-Type: text\/plain; charset=UTF-8$/u;
const imageHeader = 'Content-Disposition: form-data; name="frames"; filename="frame.jpg"\r\nContent-Type: image/jpeg';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const frames = new Map(Array.from({ length: 8 }, (_, i) => [digest(noFaceFrame(i)), i < 4 ? 'A' : 'B']));

export function syntheticJpeg(identity, index) {
  requireB2(['A', 'B'].includes(identity) && Number.isInteger(index) && index >= 0 && index < 8, 'R08B2_SYNTHETIC_FRAME');
  return noFaceFrame((identity === 'A' ? 0 : 4) + index % 4);
}

function parseBody(body, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const separator = Buffer.from(`\r\n--${boundary}`);
  const newline = Buffer.from('\r\n');
  const terminal = Buffer.from('--\r\n');
  const headerEnd = Buffer.from('\r\n\r\n');
  const info = new Map();
  const ids = [];
  const match = (offset, bytes) => body.subarray(offset, offset + bytes.length).equals(bytes);
  for (let at = 0;;) {
    if (!match(at, delim)) return null;
    at += delim.length;
    if (match(at, terminal)) {
      if (at + terminal.length !== body.length) return null;
      break;
    }
    if (!match(at, newline)) return null;
    at += newline.length;
    const head = body.indexOf(headerEnd, at);
    if (head < 0 || head - at > 196) return null;
    const header = body.subarray(at, head).toString('latin1');
    const dataAt = head + headerEnd.length;
    const end = body.indexOf(separator, dataAt);
    if (end < 0) return null;
    const data = body.subarray(dataAt, end);
    const key = textHeader.exec(header)?.[1];
    if (key) {
      if (!fields.includes(key) || info.has(key) || data.length > 96) return null;
      info.set(key, data.toString('latin1'));
    } else {
      if (header !== imageHeader || ids.length === 8 || data.length < 4 || data.length > FRAME_MAX
        || !data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return null;
      const id = frames.get(digest(data));
      if (!id) return null; // Only the program-generated JPEG fixtures, not arbitrary images.
      ids.push(id);
    }
    at = end + newline.length;
  }
  if (info.size !== fields.length || ids.length < 3 || !ids.every((id) => id === ids[0])
      || !uuid.test(info.get('requestId') ?? '') || !['ENROLL', 'UPDATE', 'LOGIN'].includes(info.get('purpose'))
      || !['TURN_LEFT', 'TURN_RIGHT'].includes(info.get('expectedAction'))
      || !Object.entries(VERSIONS).every(([name, value]) => info.get(name) === value)) return null;
  return { requestId: info.get('requestId'), purpose: info.get('purpose'), frameCount: ids.length, identity: ids[0] };
}

export async function createSyntheticInference({ token, host = '127.0.0.1', port = 0,
  delayMs = () => 0, onAnalyzeAccepted = () => {} } = {}) {
  requireB2(host === '127.0.0.1' && port === 0 && typeof token === 'string' && tokenFormat.test(token)
    && typeof onAnalyzeAccepted === 'function', 'R08B2_SYNTHETIC_BINDING');
  const key = Buffer.from(token);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000, maxHeaderSize: 8192 });
  const shutdown = new AbortController();
  const inFlight = new Set();
  let count = 0;
  let closed;
  const reply = (res, status, value) => {
    if (res.destroyed || res.writableEnded) return;
    res.setHeader('cache-control', 'no-store');
    res.writeHead(status, value === undefined ? {} : { 'content-type': 'application/json' });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  async function handle(req, res) {
    const authorized = req.headers['x-face-internal-token'];
    const valid = typeof authorized === 'string' && Buffer.byteLength(authorized) === key.length
      && timingSafeEqual(Buffer.from(authorized), key);
    const path = req.url;
    if (!['/internal/v1/health', '/internal/v1/ready', ANALYZE].includes(path)) return reply(res, 404);
    if (req.headers.authorization !== undefined || req.headers['content-encoding'] !== undefined
      || req.headers['x-client-summary'] !== undefined) return reply(res, 400);
    if (!valid) return reply(res, 401);
    if (path !== ANALYZE) return req.method === 'GET'
      ? reply(res, 200, { status: path.endsWith('/health') ? 'UP' : 'READY' }) : reply(res, 405);
    if (req.method !== 'POST') return reply(res, 405);
    const boundary = boundaryFormat.exec(req.headers['content-type'])?.[1];
    const size = Number(req.headers['content-length']);
    if (!boundary || !Number.isSafeInteger(size) || size <= 0 || size > BODY_MAX) return reply(res, 400);
    const body = Buffer.alloc(size);
    let input;
    try {
      let cursor = 0;
      for await (const part of req) {
        if (part.length > size - cursor) return reply(res, 400);
        part.copy(body, cursor);
        cursor += part.length;
      }
      if (cursor !== size || !(input = parseBody(body, boundary))) return reply(res, 400);
    } finally { body.fill(0); }
    const { identity, purpose, frameCount, requestId } = input;
    const observation = Object.freeze({ number: ++count, identity, purpose, frameCount });
    const ms = typeof delayMs === 'function' ? delayMs(observation) : delayMs;
    requireB2(Number.isSafeInteger(ms) && ms >= 0 && ms <= 10_000, 'R08B2_SYNTHETIC_DELAY');
    onAnalyzeAccepted(observation);
    if (ms > 0) await delay(ms, undefined, { signal: shutdown.signal });
    const embedding = Array(128).fill(0);
    embedding[identity === 'A' ? 0 : 1] = 1;
    try {
      reply(res, 200, { status: 'PASS', requestId, modelVersion: VERSIONS.modelBundleVersion,
        preprocessVersion: VERSIONS.preprocessVersion, policyVersion: VERSIONS.policyVersion, selectedFrameIndex: 0,
        embedding, qualitySummary: { singleFace: true, qualityGatePassed: true },
        livenessSummary: { activePassed: true, passivePassed: true, continuityPassed: true }, elapsedMs: ms });
    } finally { embedding.fill(0); }
  }
  const reject = (req, res) => {
    req.resume();
    reply(res, 417);
  };
  server.on('checkContinue', reject);
  server.on('request', (req, res) => {
    const task = handle(req, res).catch(() => reply(res, 503)).finally(() => inFlight.delete(task));
    inFlight.add(task);
  });
  try {
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, host, done); });
    requireB2(server.address().port !== 18870, 'R08B2_SYNTHETIC_RESERVED_PORT');
  } catch (error) {
    if (server.listening) await new Promise((done) => server.close(done));
    throw error;
  }
  return Object.freeze({ port: server.address().port, sampleCount: () => count,
    close: () => closed ??= (async () => {
      shutdown.abort();
      const stopped = new Promise((done) => server.close(done));
      server.closeAllConnections();
      await stopped;
      await Promise.all(inFlight);
      key.fill(0);
    })() });
}
