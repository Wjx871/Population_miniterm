import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSET_ROOT, LOCK_URL, validateManifest, verifyBytes } from '../p2-d2-guide-assets/fetch_and_verify_assets.mjs';
import { GUIDE_CONFIG_VERSION } from '../../src/modules/face-capture/candidate-config.js';
import {
  ACTIONS,
  CALIBRATION_SPEC,
  CONSOLE_MODULES,
  EVIDENCE_SCHEMA_VERSION,
  EXPLORATORY_SPEC,
  RUN_MODES,
  createLocalCalibrationEvidence,
  createLocalExploratoryEvidence,
  normalizeRunMode,
  summarizeExploratoryTrial,
} from './diag-evidence.mjs';
import { TEST_TYPES, computeWorkbenchStats, expectedFramesForTestType, formatSanitizedExport, projectSanitizedTrial } from './diag-stats.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_UPSTREAM = 'http://127.0.0.1:8879';
const MAX_REQUEST = 3 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024;
const JSON_TYPE = 'application/json; charset=utf-8';
const CSV_TYPE = 'text/csv; charset=utf-8';
const UUID_RE = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', wasm: 'application/wasm', task: 'application/octet-stream',
};
const SOURCES = new Map([
  ['/', join(HERE, 'index.html')],
  ['/diag-app.mjs', join(HERE, 'diag-app.mjs')],
  ['/diag-ui.mjs', join(HERE, 'diag-ui.mjs')],
  ['/diag-stats.mjs', join(HERE, 'diag-stats.mjs')],
  ['/pad-capture-machine.mjs', join(HERE, 'pad-capture-machine.mjs')],
  ['/diag.css', join(HERE, 'diag.css')],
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
  const canon = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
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

function runError({ code }) {
  if (code === 'INVALID_REQUEST') return new BridgeError(400, code);
  if (code === 'D4_EVIDENCE_WRITE_FAILED') return new BridgeError(503, code);
  return new BridgeError(409, code ?? 'D4_CALIBRATION_STOPPED');
}

function parseDurationHeader(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^\d{1,6}$/u.test(raw)) return null;
  const num = Number(raw);
  return num >= 0 && num <= 600_000 ? num : null;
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

function isProtocolForwardError(error) {
  return error?.message === 'D4_UNEXPECTED_RESPONSE' || error?.message === 'D4_UNSAFE_SUMMARY';
}

async function parseValidatedUpload(body, contentType, liveness = false) {
  let parts;
  try { parts = await new Response(body, { headers: { 'Content-Type': contentType } }).formData(); }
  catch { throw new BridgeError(400, 'INVALID_REQUEST'); }
  const action = parts.get('expectedAction');
  const clientSummaryRaw = parts.get('clientSummary');
  const frames = parts.getAll('frames');
  const testType = liveness ? parts.get('testType') : 'A_POSE_CAPTURE';
  const expectedFrames = expectedFramesForTestType(testType);
  const actionValid = testType === 'B2_PASSIVE_PAD_ONLY' ? action === 'NONE' : ACTIONS.includes(action);
  if ((liveness && (parts.getAll('testType').length !== 1 || testType === 'A_POSE_CAPTURE' || !TEST_TYPES.includes(testType))) ||
    [...parts.keys()].length !== expectedFrames + (liveness ? 3 : 2) || parts.getAll('expectedAction').length !== 1 ||
    parts.getAll('clientSummary').length !== 1 || typeof clientSummaryRaw !== 'string' ||
    !actionValid || frames.length !== expectedFrames || frames.some((f) => typeof f === 'string' ||
      f.type !== 'image/jpeg' || f.size < 1 || f.size > 204800)) throw new BridgeError(400, 'INVALID_REQUEST');
  let multiFaceDetected = false;
  let hasValidSummary = !liveness;
  try {
    const rows = JSON.parse(clientSummaryRaw);
    if (Array.isArray(rows) && rows.some((row) => typeof row?.faceCount === 'number' && row.faceCount > 1)) {
      multiFaceDetected = true;
    }
    if (liveness) {
      hasValidSummary = Buffer.byteLength(clientSummaryRaw, 'utf8') <= 8192 && Array.isArray(rows)
        && rows.length === expectedFrames && rows.every((row, index) => row?.frameIndex === index);
    }
  } catch { /* Legacy A leaves detailed summary schema validation to the diagnostic server. */ }
  return { action, testType, multiFaceDetected, hasValidSummary };
}

/** The diagnostic service only returns bounded summaries. Recheck at the browser boundary as well. */
function auditSummary(value, token, depth = 0, discreteOnly = false) {
  if (depth > 12) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    return value.length <= 96 && !value.includes(token) && !/[\u0000-\u001f\u007f\\/]/u.test(value) &&
      !/base64|^data:/iu.test(value) && !/^[a-z0-9+=_-]{48,}$/iu.test(value);
  }
  if (Array.isArray(value)) return value.length <= 16 && value.every((item) => auditSummary(item, token, depth + 1, discreteOnly));
  return !!value && typeof value === 'object' && Object.keys(value).length <= 24 && Object.entries(value).every(([key, item]) =>
    !key.includes(token) && /^[a-z][a-z0-9]{0,59}$/iu.test(key) &&
    !/^(token|authorization|image|images|rawFrame|frameBytes|embedding|embeddings|base64|exception|trace|stack|path)$/iu.test(key) &&
    (!discreteOnly || !/score|probabilit|logit|vector/iu.test(key)) &&
    auditSummary(item, token, depth + 1, discreteOnly));
}

/** @param {{hostname:string, port:number}} upstream @param {string} route @param {string} token */
async function forward(upstream, route, token, body, contentType, signal) {
  const headers = { Accept: 'application/json', 'X-Face-Diag-Token': token };
  if (body) Object.assign(headers, { 'Content-Type': contentType, 'Content-Length': body.length });
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      ...upstream, path: route, method: body ? 'POST' : 'GET',
      headers, signal, agent: false, timeout: 15000,
    }, (upstreamResponse) => {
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
          if (!value || Array.isArray(value) || typeof value !== 'object' ||
            !auditSummary(value, token, 0, route === '/diag/v1/liveness/analyze')) {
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
 * Serve the isolated Face Auth Development Test Console and same-origin loopback bridge.
 * Supports PREREGISTERED (strict v3-capture-lock, default) and EXPLORATORY (multi-trial dev mode).
 * Browser headers never reach the upstream inference diagnostic server.
 * @param {{port?:number, upstream?:string, allowCamera?:boolean, token?:string, mode?:string, sessionTtlMs?:number, maxTrials?:number}} [options]
 */
export async function startDiagnosticsBridge({
  port = 8766,
  upstream = DEFAULT_UPSTREAM,
  allowCamera = false,
  token = process.env.FACE_DIAG_TOKEN,
  mode = RUN_MODES.PREREGISTERED,
  sessionTtlMs = 4 * 60 * 60 * 1000,
  maxTrials = 200,
} = {}) {
  const target = validateLoopbackUpstream(upstream);
  const runMode = normalizeRunMode(mode);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || typeof allowCamera !== 'boolean') {
    throw new Error('D4_INVALID_OPTIONS');
  }
  if (!Number.isFinite(sessionTtlMs) || sessionTtlMs < 1000 || !Number.isInteger(maxTrials) || maxTrials < 1 || maxTrials > 500) {
    throw new Error('D4_INVALID_OPTIONS');
  }
  if (typeof token !== 'string' || !/^[\x21-\x7e]{32,256}$/u.test(token)) throw new Error('D4_TOKEN_REQUIRED');

  const assets = await mountAssets();
  const isExploratory = runMode === RUN_MODES.EXPLORATORY;
  const calibrationEvidence = !isExploratory && allowCamera ? await createLocalCalibrationEvidence() : null;
  const exploratoryEvidence = isExploratory
    ? await createLocalExploratoryEvidence({ allowCamera, sessionTtlMs, maxTrials })
    : null;

  // In-memory sanitized history for PREREGISTERED mode UI display (strict mode still writes its own v3 JSONL when allowCamera=true).
  const preregTrials = [];
  const preregMeta = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    spec: CALIBRATION_SPEC,
    mode: RUN_MODES.PREREGISTERED,
    module: CONSOLE_MODULES.POSE_CAPTURE,
    sessionId: null,
    openedAtUtc: new Date().toISOString(),
    inputSource: allowCamera ? 'CAMERA' : 'SYNTHETIC',
    mediaPipeVersion: '0.10.35',
    faceLandmarker: 'float16/1',
    guideConfigVersion: GUIDE_CONFIG_VERSION,
    modelBundleVersion: 'r02-bundle-v1',
    policyVersion: 'r02-policy-v1',
    preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
  };

  // Decoupled upstream occupancy & post-interruption recovery gate (R02).
  // Trial locks may release on disconnect/abort/reload, but Bridge never forwards another
  // analyze call while an old upstream request is still in flight or unrecovered.
  const upstreamState = {
    inFlight: 0,
    recoveryRequired: false,
    lastFaultCode: null,
  };
  const upstreamGateView = () => ({
    inFlight: upstreamState.inFlight,
    busy: upstreamState.inFlight > 0,
    recoveryRequired: upstreamState.recoveryRequired,
    lastFaultCode: upstreamState.lastFaultCode,
  });

  const config = () => ({
    mode: runMode,
    spec: isExploratory ? EXPLORATORY_SPEC : CALIBRATION_SPEC,
    allowCamera,
    clientAssets: {
      mediaPipeVersion: '0.10.35',
      faceLandmarker: 'float16/1',
      guideConfigVersion: GUIDE_CONFIG_VERSION,
    },
    serverModels: {
      modelBundleVersion: 'r02-bundle-v1',
      policyVersion: 'r02-policy-v1',
      preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
    },
    coordinateConvention: {
      previewMirrored: false,
      payloadMirrored: false,
      clientYawConvention: 'IMAGE_RIGHT_POSITIVE',
    },
    evidenceDirHint: isExploratory ? '%LOCALAPPDATA%\\yixun\\p2-d4-evidence\\exploratory' : '%LOCALAPPDATA%\\yixun\\p2-d4-evidence',
    upstreamGate: upstreamGateView(),
    ...(calibrationEvidence ? { calibration: calibrationEvidence.run.view(), evidenceId: calibrationEvidence.evidenceId } : {}),
    ...(exploratoryEvidence ? { workbench: exploratoryEvidence.run.view(), evidenceId: exploratoryEvidence.evidenceId } : {}),
    ...(!isExploratory ? {
      history: {
        stats: computeWorkbenchStats(preregTrials),
        trials: preregTrials.map((row) => ({ ...row })),
      },
    } : {}),
  });

  const headers = {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "connect-src 'self'",
      "img-src 'self' blob: data:",
      "worker-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'none'",
    ].join('; '),
    'Permissions-Policy': `camera=${allowCamera ? '(self)' : '()'}, microphone=(), geolocation=()`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };

  let origin;
  const server = createServer({
    requestTimeout: 10_000, headersTimeout: 5000, keepAliveTimeout: 2000, connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    const send = (status, value) => {
      const bytes = Buffer.from(JSON.stringify(value));
      res.writeHead(status, {
        ...headers, 'Content-Type': JSON_TYPE, 'Content-Length': bytes.length,
        ...(status >= 400 ? { Connection: 'close' } : {}),
      }).end(bytes);
    };
    try {
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) ||
        ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) throw new BridgeError(403, 'D4_WRONG_ORIGIN');

      const parsedUrl = new URL(req.url ?? '/', origin);
      const path = parsedUrl.pathname;

      if (req.method === 'GET' && path === '/bridge/config') {
        if (exploratoryEvidence) await exploratoryEvidence.run.ensureExpiryRecorded();
        return send(200, config());
      }
      if (req.method === 'GET' && path === '/favicon.ico') return res.writeHead(204, headers).end();

      // Sanitized history & export routes (read-only allowlisted summary).
      if (req.method === 'GET' && path === '/bridge/workbench/history') {
        if (exploratoryEvidence) await exploratoryEvidence.run.ensureExpiryRecorded();
        const view = exploratoryEvidence
          ? { stats: exploratoryEvidence.run.view().stats, trials: exploratoryEvidence.run.view().trials }
          : { stats: computeWorkbenchStats(preregTrials), trials: preregTrials.map((r) => ({ ...r })) };
        return send(200, { mode: runMode, spec: isExploratory ? EXPLORATORY_SPEC : CALIBRATION_SPEC, ...view });
      }
      if (req.method === 'GET' && path === '/bridge/workbench/export') {
        const format = parsedUrl.searchParams.get('format');
        if (format !== 'json' && format !== 'csv') throw new BridgeError(400, 'INVALID_REQUEST');
        const text = exploratoryEvidence
          ? exploratoryEvidence.run.exportSummary(format)
          : formatSanitizedExport(preregMeta, preregTrials, format);
        const bytes = Buffer.from(text, 'utf8');
        const ext = format === 'csv' ? 'csv' : 'json';
        res.writeHead(200, {
          ...headers,
          'Content-Type': format === 'csv' ? CSV_TYPE : JSON_TYPE,
          'Content-Disposition': `attachment; filename="yixun-face-console-${runMode.toLowerCase()}-summary.${ext}"`,
          'Content-Length': bytes.length,
        }).end(bytes);
        return;
      }

      // PREREGISTERED v3-capture-lock control routes (preserved verbatim).
      if (req.method === 'POST' && calibrationEvidence &&
        ['/bridge/calibration/page', '/bridge/calibration/start', '/bridge/calibration/stop'].includes(path)) {
        if (req.headers.origin !== origin || req.headers['x-face-diag-token']) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        const page = req.headers['x-d4-page'];
        if (!UUID_RE.test(page ?? '')) throw new BridgeError(400, 'INVALID_REQUEST');
        if ((await collect(req, 32)).length) throw new BridgeError(400, 'INVALID_REQUEST');
        try {
          if (path.endsWith('/page')) await calibrationEvidence.run.attach(page);
          else if (path.endsWith('/start')) await calibrationEvidence.run.startCapture(page, req.headers['x-d4-action']);
          else await calibrationEvidence.run.stop(page, req.headers['x-d4-stop-reason'], req.headers['x-d4-stop-phase']);
        } catch (error) { throw runError(error); }
        return send(200, config());
      }

      // EXPLORATORY workbench control routes.
      if (req.method === 'POST' && exploratoryEvidence && [
        '/bridge/workbench/page',
        '/bridge/workbench/trial/start',
        '/bridge/workbench/trial/abort',
        '/bridge/workbench/session/close',
      ].includes(path)) {
        if (req.headers.origin !== origin || req.headers['x-face-diag-token']) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        const page = req.headers['x-d4-page'];
        if (!UUID_RE.test(page ?? '')) throw new BridgeError(400, 'INVALID_REQUEST');
        if ((await collect(req, 32)).length) throw new BridgeError(400, 'INVALID_REQUEST');
        let startedTrial = null;
        let clientDisconnected = false;
        const onStartClose = () => {
          if (!res.writableEnded) {
            clientDisconnected = true;
            if (startedTrial) {
              void exploratoryEvidence.run.interruptTrial(startedTrial, {
                reason: 'BRIDGE_INTERRUPTED',
                phase: 'STARTING',
              }).catch(() => {});
            }
          }
        };
        if (path === '/bridge/workbench/trial/start') res.once('close', onStartClose);
        try {
          if (path === '/bridge/workbench/page') {
            await exploratoryEvidence.run.attach(page);
          } else if (path === '/bridge/workbench/trial/start') {
            await exploratoryEvidence.run.ensureExpiryRecorded();
            if (upstreamState.inFlight > 0) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
            if (upstreamState.recoveryRequired) throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
            const action = req.headers['x-d4-action'];
            const mod = req.headers['x-d4-module'] ?? CONSOLE_MODULES.POSE_CAPTURE;
            startedTrial = await exploratoryEvidence.run.startTrial(
              page, action, mod, req.headers['x-d4-test-type'], req.headers['x-d4-sample-category'],
            );
            if (clientDisconnected || res.destroyed) {
              await exploratoryEvidence.run.interruptTrial(startedTrial, {
                reason: 'BRIDGE_INTERRUPTED',
                phase: 'STARTING',
              }).catch(() => {});
              return;
            }
          } else if (path === '/bridge/workbench/trial/abort') {
            const trialIdHeader = req.headers['x-d4-trial-id'];
            if (trialIdHeader !== undefined && !UUID_RE.test(trialIdHeader)) throw new BridgeError(400, 'INVALID_REQUEST');
            await exploratoryEvidence.run.abortTrial(
              page,
              trialIdHeader ?? null,
              req.headers['x-d4-stop-reason'],
              req.headers['x-d4-stop-phase'],
              {
                captureDurationMs: parseDurationHeader(req.headers['x-d4-capture-ms']),
                reviewDurationMs: parseDurationHeader(req.headers['x-d4-review-ms']),
              },
            );
          } else {
            await exploratoryEvidence.run.closeSession(page, 'OPERATOR_CLOSED_SESSION');
          }
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          throw runError(error);
        } finally {
          if (path === '/bridge/workbench/trial/start') res.off('close', onStartClose);
        }
        return send(200, config());
      }

      const isLivenessAnalyze = path === '/bridge/diag/liveness/analyze' && req.method === 'POST' && isExploratory;
      const route = isLivenessAnalyze ? '/diag/v1/liveness/analyze'
        : path === '/bridge/diag/analyze' && req.method === 'POST' ? '/diag/v1/analyze'
        : path === '/bridge/diag/health' && req.method === 'GET' ? '/diag/v1/health' : null;
      if (route) {
        let body;
        let action;
        let testType = 'A_POSE_CAPTURE';
        let multiFaceDetected = false;
        let hasValidSummary = true;
        let calibrationCapture;
        let exploratoryReservation;
        const page = req.headers['x-d4-page'];
        const trialId = req.headers['x-d4-trial-id'];
        const captureDurationMs = parseDurationHeader(req.headers['x-d4-capture-ms']);
        const reviewDurationMs = parseDurationHeader(req.headers['x-d4-review-ms']);
        const contentType = req.headers['content-type'];

        if (req.method === 'POST') {
          if (req.headers.origin !== origin || req.headers['x-face-diag-token']) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
          if (req.headers['content-encoding'] ||
            !/^multipart\/form-data;\s*boundary=(?:"[\w-]{12,70}"|[\w-]{12,70})$/iu.test(contentType ?? '')) {
            throw new BridgeError(400, 'INVALID_REQUEST');
          }
          if (isExploratory) {
            if (upstreamState.inFlight > 0) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
            if (upstreamState.recoveryRequired) throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
          }
          let reservationError;
          if (calibrationEvidence) {
            try { calibrationCapture = calibrationEvidence.run.pendingCapture(page); }
            catch (error) { reservationError = runError(error); }
          } else if (exploratoryEvidence) {
            await exploratoryEvidence.run.ensureExpiryRecorded();
            if (!UUID_RE.test(page ?? '') || !UUID_RE.test(trialId ?? '')) {
              reservationError = new BridgeError(400, 'INVALID_REQUEST');
            } else {
              try { exploratoryReservation = exploratoryEvidence.run.pendingTrial(page, trialId); }
              catch (error) { reservationError = runError(error); }
            }
          }
          try { body = await collect(req, MAX_REQUEST); }
          catch (error) {
            if (calibrationCapture && !req.complete) await calibrationEvidence.run.interruptCapture(calibrationCapture);
            if (exploratoryReservation && !req.complete) {
              await exploratoryEvidence.run.interruptTrial(exploratoryReservation, {
                reason: 'BRIDGE_INTERRUPTED', phase: 'CAPTURE',
              }).catch(() => {});
            }
            throw error;
          }
          if (reservationError) throw reservationError;
          if (calibrationEvidence || exploratoryEvidence) {
            ({ action, testType, multiFaceDetected, hasValidSummary } = await parseValidatedUpload(body, contentType, isLivenessAnalyze));
          } else {
            try { ({ action, multiFaceDetected } = await parseValidatedUpload(body, contentType)); }
            catch { action = null; }
          }
          // R01 defense-in-depth: refuse forwarding and lock session if reviewed summary contains >1 face.
          if (exploratoryEvidence && multiFaceDetected) {
            await exploratoryEvidence.run.securityLock('BYSTANDER_OR_UNAUTHORIZED_SUBJECT', 'REVIEWING', exploratoryReservation, 'MULTI_FACE');
            throw new BridgeError(409, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
          }
          if (!hasValidSummary || (exploratoryReservation && exploratoryReservation.testType !== testType)) {
            throw new BridgeError(400, 'INVALID_REQUEST');
          }
        }

        const cancel = new AbortController();
        const abortIfClosed = () => {
          if (!res.writableEnded) {
            if (calibrationCapture) void calibrationEvidence.run.interruptCapture(calibrationCapture).catch(() => {});
            if (exploratoryReservation) {
              void exploratoryEvidence.run.interruptTrial(exploratoryReservation, {
                reason: 'BRIDGE_INTERRUPTED',
              }).catch(() => {});
            }
            cancel.abort();
          }
        };
        if (res.destroyed) { abortIfClosed(); return; }
        res.once('close', abortIfClosed);
        const timer = setTimeout(() => cancel.abort(), 20_000);
        let calibrationAttempt;
        let exploratoryAttempt;
        const t0 = performance.now();
        try {
          if (calibrationEvidence && action) {
            try { calibrationAttempt = await calibrationEvidence.run.begin(page, calibrationCapture, action); }
            catch (error) { throw runError(error); }
            if (cancel.signal.aborted) {
              await calibrationEvidence.run.complete(calibrationAttempt, null, null, performance.now() - t0);
              return;
            }
          } else if (exploratoryEvidence && action) {
            if (upstreamState.inFlight > 0) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
            if (upstreamState.recoveryRequired) throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
            try { exploratoryAttempt = await exploratoryEvidence.run.beginSubmit(page, exploratoryReservation, action, testType); }
            catch (error) { throw runError(error); }
            if (cancel.signal.aborted) {
              await exploratoryEvidence.run.interruptTrial(exploratoryAttempt, {
                reason: 'BRIDGE_INTERRUPTED', phase: 'SUBMIT', transportDurationMs: performance.now() - t0,
              }).catch(() => {});
              return;
            }
          }

          let result;
          const trackAnalyzeOccupancy = req.method === 'POST' && isExploratory;
          if (trackAnalyzeOccupancy) {
            if (upstreamState.inFlight > 0) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
            upstreamState.inFlight++;
          }
          try {
            result = await forward(target, route, token, body, contentType, cancel.signal);
          } catch (error) {
            const elapsed = performance.now() - t0;
            const protocolErr = isProtocolForwardError(error)
              || (isLivenessAnalyze && (error instanceof SyntaxError || error instanceof TypeError));
            if (trackAnalyzeOccupancy) {
              upstreamState.recoveryRequired = true;
              upstreamState.lastFaultCode = protocolErr ? 'UPSTREAM_PROTOCOL_ERROR' : 'UPSTREAM_UNREACHABLE';
            }
            if (calibrationAttempt) {
              await calibrationEvidence.run.complete(calibrationAttempt, 502, { publicErrorCode: 'D4_DIAGNOSTIC_UNAVAILABLE' }, elapsed);
            } else if (exploratoryAttempt) {
              await exploratoryEvidence.run.interruptTrial(exploratoryAttempt, {
                reason: protocolErr
                  ? 'UPSTREAM_PROTOCOL_ERROR'
                  : (cancel.signal.aborted ? 'BRIDGE_INTERRUPTED' : 'UPSTREAM_UNREACHABLE'),
                outcome: protocolErr ? 'PROTOCOL_ERROR' : (cancel.signal.aborted ? 'UNKNOWN_RESULT' : 'UPSTREAM_UNAVAILABLE'),
                phase: 'SUBMIT',
                transportDurationMs: elapsed,
                publicErrorCode: 'D4_DIAGNOSTIC_UNAVAILABLE',
              }).catch(() => {});
            }
            throw new BridgeError(502, protocolErr ? 'UPSTREAM_PROTOCOL_ERROR' : 'D4_DIAGNOSTIC_UNAVAILABLE');
          } finally {
            if (trackAnalyzeOccupancy) upstreamState.inFlight = Math.max(0, upstreamState.inFlight - 1);
          }

          const elapsed = performance.now() - t0;

          // Health check clears recoveryRequired only when no analyze call is in flight and upstream reports 200 UP.
          if (req.method === 'GET' && route === '/diag/v1/health') {
            if (upstreamState.inFlight === 0 && result[0] === 200 && result[1]?.status === 'UP') {
              upstreamState.recoveryRequired = false;
              upstreamState.lastFaultCode = null;
            }
            if (isExploratory) {
              result[1] = { ...result[1], upstreamBusy: upstreamState.inFlight > 0, recoveryRequired: upstreamState.recoveryRequired };
            }
          }

          if (calibrationAttempt) {
            const sanitized = await calibrationEvidence.run.complete(calibrationAttempt, ...result, elapsed);
            result[1].calibrationOutcome = sanitized.outcome;
            preregTrials.push(projectSanitizedTrial({
              ...sanitized,
              module: CONSOLE_MODULES.POSE_CAPTURE,
              sampleCategory: 'LIVE_HUMAN',
              fullLivenessChainCompleted: sanitized.outcome === 'PASS',
              submitted: true,
              overallResult: sanitized.outcome === 'PASS' ? 'PASS' : 'REJECT',
              captureDurationMs,
              reviewDurationMs,
            }));
          } else if (exploratoryAttempt) {
            const wasInterruptedInFlight = exploratoryAttempt.finalized === true;
            const sanitized = await exploratoryEvidence.run.completeTrial(exploratoryAttempt, ...result, {
              captureDurationMs, reviewDurationMs, transportDurationMs: elapsed,
            });
            const isUpstreamAbnormal = wasInterruptedInFlight
              || result[0] >= 500
              || sanitized?.outcome === 'UPSTREAM_UNAVAILABLE'
              || sanitized?.outcome === 'PROTOCOL_ERROR';
            if (isUpstreamAbnormal) {
              upstreamState.recoveryRequired = true;
              upstreamState.lastFaultCode = sanitized?.stopReason ?? 'BRIDGE_INTERRUPTED';
            }
            if (isLivenessAnalyze && sanitized?.outcome === 'PROTOCOL_ERROR') {
              throw new BridgeError(502, 'UPSTREAM_PROTOCOL_ERROR');
            }
            if (sanitized) result[1].workbenchTrial = sanitized;
          } else if (req.method === 'POST' && !isExploratory && action) {
            const projected = projectSanitizedTrial(summarizeExploratoryTrial({
              trialId: null,
              number: preregTrials.length + 1,
              module: CONSOLE_MODULES.POSE_CAPTURE,
              sampleCategory: 'SYNTHETIC_FIXTURE',
              action,
              httpStatus: result[0],
              receipt: result[1],
              captureDurationMs,
              reviewDurationMs,
              transportDurationMs: elapsed,
            }));
            preregTrials.push(projected);
          }

          if (!res.destroyed) send(...result);
          return;
        } finally {
          clearTimeout(timer);
          res.off('close', abortIfClosed);
        }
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
      send(status, {
        overallStatus: 'REJECT',
        publicErrorCode: error instanceof BridgeError ? error.message : 'D4_DIAGNOSTIC_UNAVAILABLE',
      });
    }
  });

  const destroy = (socket) => { if (!socket.destroyed) socket.destroy(); };
  server.on('clientError', (_error, socket) => destroy(socket));
  server.on('connection', (socket) => socket.on('error', () => destroy(socket)));

  const closeEvidence = async () => {
    if (calibrationEvidence) await calibrationEvidence.close();
    if (exploratoryEvidence) {
      try { await exploratoryEvidence.run.closeSession(null, 'OPERATOR_CLOSED_SESSION'); } catch { /* best-effort shutdown */ }
      await exploratoryEvidence.close();
    }
  };

  try {
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    await closeEvidence();
    throw error;
  }
  origin = `http://127.0.0.1:${server.address().port}`;
  let closing;
  return {
    origin,
    mode: runMode,
    evidenceId: calibrationEvidence?.evidenceId ?? exploratoryEvidence?.evidenceId ?? null,
    close: () => closing ??= new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }).finally(closeEvidence),
  };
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
      else if (arg === '--mode' && args[i + 1]) options.mode = args[++i];
      else if (arg === '--session-ttl-min' && /^[1-9]\d{0,2}$/u.test(args[i + 1] ?? '')) {
        const mins = Number(args[++i]);
        if (mins < 5 || mins > 720) throw new Error('D4_INVALID_OPTIONS');
        options.sessionTtlMs = mins * 60 * 1000;
      } else if (arg === '--max-trials' && /^[1-9]\d{0,2}$/u.test(args[i + 1] ?? '')) {
        const limit = Number(args[++i]);
        if (limit < 1 || limit > 500) throw new Error('D4_INVALID_OPTIONS');
        options.maxTrials = limit;
      } else throw new Error('D4_INVALID_OPTIONS');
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
