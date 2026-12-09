import { lstat, readFile, realpath } from 'node:fs/promises';
import { Agent, createServer, request as httpRequest } from 'node:http';
import { createServer as createPipeServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSET_ROOT, LOCK_URL, validateManifest, verifyBytes } from '../p2-d2-guide-assets/fetch_and_verify_assets.mjs';
import { GUIDE_CONFIG_VERSION } from '../../src/modules/face-capture/candidate-config.js';
import { BUSINESS_PREFIX, BUSINESS_PROFILES, createBusinessProxy, validateBusinessIdentity } from './diag-business-proxy.mjs';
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
import { DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_VERSIONS, EXPECTED_VERSIONS, IDENTITY_TEST_TYPES, TEST_TYPES,
  computeWorkbenchStats, expectedFramesForTestType, formatSanitizedExport,
  opaqueTemplateId, projectSanitizedTrial, sampleModeForCategory, validLivenessVersions } from './diag-stats.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_UPSTREAM = 'http://127.0.0.1:8879';
const MAX_REQUEST = 3 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024;
const MAX_CONTROL_JSON = 512;
const SHUTDOWN_SETTLE_MS = 10_000;
const JSON_TYPE = 'application/json; charset=utf-8';
const CSV_TYPE = 'text/csv; charset=utf-8';
const UUID_RE = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
const CONTROL_PIPE_RE = /^yixun-face-bridge-[a-f0-9-]{8,64}$/u;
const SESSION_CONFIRM_PATH = '/bridge/workbench/session/confirm-scope';
const SESSION_NEW_PATH = '/bridge/workbench/session/new';
const PAGE_RESUME_PATH = '/bridge/workbench/page/resume';
const IDENTITY_PREFIX = '/diag/v1/identity/template/';
const BRIDGE_IDENTITY_PREFIX = '/bridge/diag/identity/template/';
const HEALTH_ROUTE = '/diag/v1/health';
const RULE_VERSION_MISMATCH = 'DIAGNOSTIC_RULE_VERSION_MISMATCH';
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', wasm: 'application/wasm', task: 'application/octet-stream',
};
const SOURCES = new Map([
  ['/', join(HERE, 'index.html')],
  ['/diag-app.mjs', join(HERE, 'diag-app.mjs')],
  ['/diag-business-app.mjs', join(HERE, 'diag-business-app.mjs')],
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

async function collectControlJson(req) {
  if (req.headers['content-encoding'] || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(req.headers['content-type'] ?? '')) {
    throw new BridgeError(400, 'INVALID_REQUEST');
  }
  const body = await collect(req, MAX_CONTROL_JSON);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new BridgeError(400, 'INVALID_REQUEST'); }
}

function validatedSessionSettings(value, requireBoth = false) {
  const boundedInt = (key, min, max) => {
    if (!Object.hasOwn(value, key) && !requireBoth) return undefined;
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) {
      throw new BridgeError(400, 'INVALID_REQUEST');
    }
    return value[key];
  };
  return { sessionTtlMin: boundedInt('sessionTtlMin', 5, 720), maxTrials: boundedInt('maxTrials', 1, 500) };
}

function isProtocolForwardError(error) {
  return error?.message === RULE_VERSION_MISMATCH || error?.message === 'D4_UNEXPECTED_RESPONSE'
    || error?.message === 'D4_UNSAFE_SUMMARY';
}

async function parseValidatedUpload(body, contentType, liveness = false, identityType = null) {
  let parts;
  try { parts = await new Response(body, { headers: { 'Content-Type': contentType } }).formData(); }
  catch { throw new BridgeError(400, 'INVALID_REQUEST'); }
  const action = parts.get('expectedAction');
  const clientSummaryRaw = parts.get('clientSummary');
  const frames = parts.getAll('frames');
  const testType = identityType ?? (liveness ? parts.get('testType') : 'A_POSE_CAPTURE');
  const expectedFrames = expectedFramesForTestType(testType);
  const actionValid = testType === 'B2_PASSIVE_PAD_ONLY' ? action === 'NONE' : ACTIONS.includes(action);
  if ((liveness && (parts.getAll('testType').length !== 1 || testType === 'A_POSE_CAPTURE' ||
    IDENTITY_TEST_TYPES.includes(testType) || !TEST_TYPES.includes(testType))) ||
    [...parts.keys()].length !== expectedFrames + (liveness ? 3 : 2) || parts.getAll('expectedAction').length !== 1 ||
    parts.getAll('clientSummary').length !== 1 || typeof clientSummaryRaw !== 'string' ||
    !actionValid || frames.length !== expectedFrames || frames.some((f) => typeof f === 'string' ||
      f.type !== 'image/jpeg' || f.size < 1 || f.size > 204800)) throw new BridgeError(400, 'INVALID_REQUEST');
  let multiFaceDetected = false;
  let hasValidSummary = !liveness && !identityType;
  try {
    const rows = JSON.parse(clientSummaryRaw);
    if (Array.isArray(rows) && rows.some((row) => typeof row?.faceCount === 'number' && row.faceCount > 1)) {
      multiFaceDetected = true;
    }
    if (liveness || identityType) {
      hasValidSummary = Buffer.byteLength(clientSummaryRaw, 'utf8') <= 8192 && Array.isArray(rows)
        && rows.length === expectedFrames && rows.every((row, index) => row?.frameIndex === index);
    }
  } catch { /* Legacy A leaves detailed summary schema validation to the diagnostic server. */ }
  return { action, testType, multiFaceDetected, hasValidSummary, parts };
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
    (!discreteOnly || !/score|probabilit|logit|vector|similarity|distance|cosine|embedding|plaintext|templateBytes/iu.test(key)
      || (['alignmentAndEmbedding', 'embeddingGenerated', 'embeddingContinuityPassed'].includes(key)
        && (key === 'alignmentAndEmbedding' ? !!item && typeof item === 'object' && !Array.isArray(item)
          : item === null || typeof item === 'boolean'))) &&
    auditSummary(item, token, depth + 1, discreteOnly));
}

/** @param {{hostname:string, port:number}} upstream @param {string} route @param {string} token */
async function forward(upstream, route, token, body, contentType, signal, {
  agent = false, onDispatch, onHttpResponse, expectedRuleVersion, preflightSocket,
} = {}) {
  const socketAvailable = (socket) => !socket.destroyed && socket.writable && !socket.readableEnded;
  if (preflightSocket && !socketAvailable(preflightSocket)) throw new Error('D4_UNEXPECTED_RESPONSE');
  const headers = { Accept: 'application/json', 'X-Face-Diag-Token': token };
  if (body) Object.assign(headers, { 'Content-Type': contentType, 'Content-Length': body.length });
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      ...upstream, path: route, method: body ? 'POST' : 'GET',
      headers, signal, agent, timeout: 15000,
    }, (upstreamResponse) => {
      // Raw node:http intentionally never follows HTTP redirects.
      const status = upstreamResponse.statusCode;
      onHttpResponse?.(upstreamResponse.socket);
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
          if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('D4_UNSAFE_SUMMARY');
          if (expectedRuleVersion !== undefined && value.diagnosticRuleVersion !== expectedRuleVersion) {
            throw new Error(RULE_VERSION_MISMATCH);
          }
          if (!auditSummary(value, token, 0, route === '/diag/v1/liveness/analyze' || route.startsWith(IDENTITY_PREFIX))) {
            throw new Error('D4_UNSAFE_SUMMARY');
          }
          resolve([status, value]);
        } catch (error) { upstreamResponse.destroy(); reject(error); }
      })();
    });
    let socketAccepted = false;
    outgoing.on('error', (error) => reject(preflightSocket && !socketAccepted && !signal?.aborted
      ? new Error('D4_UNEXPECTED_RESPONSE') : error));
    outgoing.on('timeout', () => outgoing.destroy(new Error('D4_UPSTREAM_TIMEOUT')));
    const dispatch = () => {
      try {
        onDispatch?.();
        outgoing.end(body);
      } catch (error) { outgoing.destroy(error); }
    };
    if (preflightSocket) {
      // Do not send headers or frames on a replacement connection after the health check.
      outgoing.once('socket', (socket) => {
        if (socket !== preflightSocket || !outgoing.reusedSocket || !socketAvailable(socket)) {
          outgoing.destroy(new Error('D4_UNEXPECTED_RESPONSE'));
        } else {
          socketAccepted = true;
          dispatch();
        }
      });
    } else dispatch();
  });
}

function validTemplateState(state, requiredMode) {
  if (['NO_TEMPLATE', 'TEMPLATE_EXPIRED'].includes(state?.status)) return Object.keys(state).length === 1;
  const timestamps = [state?.createdAtUtc, state?.expiresAtUtc];
  return state?.status === 'TEMPLATE_ACTIVE' && Object.keys(state).length === 7
    && opaqueTemplateId(state.templateId) !== null && state.sampleMode === requiredMode
    && validLivenessVersions(state.versions, state.sampleMode)
    && timestamps.every((stamp) => typeof stamp === 'string'
      && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/u.test(stamp)
      && Number.isFinite(Date.parse(stamp)))
    && Date.parse(timestamps[0]) <= Date.parse(timestamps[1])
    && Number.isInteger(state.remainingTtlSec) && state.remainingTtlSec >= 0 && state.remainingTtlSec <= 1800;
}

/**
 * Serve the isolated Face Auth Development Test Console and same-origin loopback bridge.
 * Supports PREREGISTERED (strict v3-capture-lock, default) and EXPLORATORY (multi-trial dev mode).
 * Browser headers never reach the upstream inference diagnostic server.
 * @param {{port?:number, upstream?:string, allowCamera?:boolean, token?:string, mode?:string, diagnosticRuleVersion?:string, sessionTtlMs?:number, maxTrials?:number, controlPipe?:string, evidenceDir?:string, businessUpstream?:string, businessProfile?:string, businessIdentity?:{secret:string,instanceId:string,pid:number,configDigest?:string}, businessRecoveryStatePath?:string}} [options]
 */
export async function startDiagnosticsBridge({
  port = 8766,
  upstream = DEFAULT_UPSTREAM,
  allowCamera = false,
  token = process.env.FACE_DIAG_TOKEN,
  mode = RUN_MODES.PREREGISTERED,
  diagnosticRuleVersion = DIAGNOSTIC_RULE_STRICT,
  sessionTtlMs = 4 * 60 * 60 * 1000,
  maxTrials = 200,
  controlPipe,
  evidenceDir,
  businessUpstream,
  businessProfile,
  businessIdentity,
  businessRecoveryStatePath,
} = {}) {
  const target = validateLoopbackUpstream(upstream);
  const runMode = normalizeRunMode(mode);
  const isExploratory = runMode === RUN_MODES.EXPLORATORY;
  if (!Number.isInteger(port) || port < 0 || port > 65535 || typeof allowCamera !== 'boolean'
    || !DIAGNOSTIC_RULE_VERSIONS.includes(diagnosticRuleVersion)
    || (!isExploratory && diagnosticRuleVersion !== DIAGNOSTIC_RULE_STRICT)) {
    throw new Error('D4_INVALID_OPTIONS');
  }
  if (!Number.isFinite(sessionTtlMs) || sessionTtlMs < 1000 || !Number.isInteger(maxTrials) || maxTrials < 1 || maxTrials > 500) {
    throw new Error('D4_INVALID_OPTIONS');
  }
  if ((controlPipe !== undefined && (!isExploratory || process.platform !== 'win32'
    || typeof controlPipe !== 'string' || !CONTROL_PIPE_RE.test(controlPipe))) || (evidenceDir !== undefined && !isExploratory)) {
    throw new Error('D4_INVALID_OPTIONS');
  }
  let businessTarget;
  let expectedBusinessInstance;
  if (businessUpstream !== undefined || businessProfile !== undefined || businessIdentity !== undefined || businessRecoveryStatePath !== undefined) {
    if (!isExploratory || !BUSINESS_PROFILES.includes(businessProfile)) throw new Error('D4_INVALID_OPTIONS');
    if (businessRecoveryStatePath !== undefined && businessProfile !== 'ISOLATED_MYSQL') throw new Error('D4_INVALID_OPTIONS');
    try { businessTarget = validateLoopbackUpstream(businessUpstream); }
    catch { throw new Error('D4_INVALID_OPTIONS'); }
    if (businessTarget.port === target.port || businessTarget.port === port) throw new Error('D4_INVALID_OPTIONS');
    expectedBusinessInstance = validateBusinessIdentity(businessIdentity, businessProfile);
  }
  if (typeof token !== 'string' || !/^[\x21-\x7e]{32,256}$/u.test(token)) throw new Error('D4_TOKEN_REQUIRED');
  const business = businessTarget ? createBusinessProxy(businessTarget, businessProfile, expectedBusinessInstance, businessRecoveryStatePath) : null;

  const assets = await mountAssets();
  const calibrationEvidence = !isExploratory && allowCamera ? await createLocalCalibrationEvidence() : null;
  let bridgeSecurityLocked = false;
  const lockBridge = () => { bridgeSecurityLocked = true; business?.invalidate(); };
  const openExploratory = (ttlMs, limit) => createLocalExploratoryEvidence({
    allowCamera, sessionTtlMs: ttlMs, maxTrials: limit, evidenceDir, diagnosticRuleVersion, onSecurityLock: lockBridge,
  });
  let exploratoryEvidence = isExploratory ? await openExploratory(sessionTtlMs, maxTrials) : null;

  // In-memory sanitized history for PREREGISTERED mode UI display (strict mode still writes its own v3 JSONL when allowCamera=true).
  const preregTrials = [];
  const preregMeta = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    spec: CALIBRATION_SPEC,
    mode: RUN_MODES.PREREGISTERED,
    diagnosticRuleVersion,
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
    submissionGeneration: 0,
    recoveryRequired: false,
    lastFaultCode: null,
    remoteCompletionUnverified: false,
  };
  const upstreamGateView = () => ({
    inFlight: upstreamState.inFlight,
    busy: upstreamState.inFlight > 0,
    recoveryRequired: upstreamState.recoveryRequired,
    lastFaultCode: upstreamState.lastFaultCode,
    ...(isExploratory ? {
      remoteCompletionUnverified: upstreamState.remoteCompletionUnverified,
      healthUpDoesNotConfirmRemoteIdle: true,
    } : {}),
  });
  const healthGateView = () => ({
    upstreamBusy: upstreamState.inFlight > 0,
    recoveryRequired: upstreamState.recoveryRequired,
    remoteCompletionUnverified: upstreamState.remoteCompletionUnverified,
    healthUpDoesNotConfirmRemoteIdle: true,
  });
  const activeWrites = new Set();
  const trackWrite = async (work) => {
    const pending = Promise.resolve().then(work);
    activeWrites.add(pending);
    try { return await pending; } finally { activeWrites.delete(pending); }
  };
  let shuttingDown = false;
  let sessionTransition = false;
  let expiryTimer;
  let activeSubmission = null;
  let remoteEnrollmentUnverified = false;
  let identityMayHaveTemplate = false;
  let enrollmentInFlight = false;
  let clearPending = null;
  const requiredMode = allowCamera ? 'ISOLATED_MODELS' : 'SYNTHETIC_FIXTURE';
  const forwardHealth = (signal, options) => forward(target, HEALTH_ROUTE, token, null, null, signal,
    { ...options, expectedRuleVersion: diagnosticRuleVersion });
  const healthIsUp = ([status, info]) => status === 200 && info.status === 'UP' && info.mode === requiredMode;
  function requireAccepting() {
    if (shuttingDown) throw new BridgeError(503, 'D4_BRIDGE_SHUTTING_DOWN');
    if (sessionTransition) throw new BridgeError(409, 'D4_SESSION_TRANSITION_IN_PROGRESS');
  }

  function clearTemplate(reason, force = false, workbenchRun = exploratoryEvidence?.run) {
    if (!workbenchRun || (!force && !identityMayHaveTemplate)) return Promise.resolve({ status: 'NO_TEMPLATE' });
    if (clearPending) return clearPending;
    const overlapsEnrollment = enrollmentInFlight;
    const recordCleared = identityMayHaveTemplate || reason === 'OPERATOR';
    clearPending = (async () => {
      const [status, data] = await forward(target, IDENTITY_PREFIX + 'clear', token,
        Buffer.from(JSON.stringify({ sessionId: workbenchRun.meta.sessionId })), 'application/json', AbortSignal.timeout(3500));
      if (status !== 200 || !validTemplateState(data, requiredMode) || data.status !== 'NO_TEMPLATE') {
        throw new BridgeError(502, 'UPSTREAM_PROTOCOL_ERROR');
      }
      // A close may beat an enrollment's request body to the upstream.
      // Keep cleanup pending until that operation settles, and log it once.
      identityMayHaveTemplate = overlapsEnrollment;
      if (!overlapsEnrollment && recordCleared) await workbenchRun.recordTemplateCleared(reason);
      return data;
    })().finally(() => { clearPending = null; });
    return clearPending;
  }
  async function closeTemplateIfTerminal(workbenchRun = exploratoryEvidence?.run) {
    if (shuttingDown || sessionTransition || workbenchRun !== exploratoryEvidence?.run) return;
    if (!workbenchRun) return;
    const { status: state, lockReason } = workbenchRun.view();
    if (state === 'ACTIVE') return;
    business?.invalidate();
    if (!identityMayHaveTemplate) return;
    const reason = state === 'EXPIRED' ? 'SESSION_EXPIRED' : lockReason === 'MAX_TRIALS_REACHED' ? lockReason
      : state === 'LOCKED' ? 'SECURITY_LOCK' : 'SESSION_CLOSED';
    try {
      const joined = clearPending !== null;
      await clearTemplate(reason);
      if (joined && !enrollmentInFlight && identityMayHaveTemplate) await clearTemplate(reason);
    } catch { /* Upstream TTL remains authoritative if cleanup cannot be confirmed. */ }
  }

  function resetExpiryTimer() {
    clearTimeout(expiryTimer);
    const run = exploratoryEvidence?.run;
    if (!run || shuttingDown) return;
    expiryTimer = setTimeout(() => {
      if (run !== exploratoryEvidence?.run || shuttingDown) return;
      void trackWrite(async () => {
        try { await run.ensureExpiryRecorded(); } finally { await closeTemplateIfTerminal(run); }
      }).catch(() => {});
    }, Math.max(1, Date.parse(run.view().expiresAtUtc) - Date.now()));
    expiryTimer.unref();
  }

  const bridgeIdentity = () => ({
    mode: runMode,
    spec: isExploratory ? EXPLORATORY_SPEC : CALIBRATION_SPEC,
    diagnosticRuleVersion,
    allowCamera,
    businessAuth: {
      enabled: Boolean(business), profile: business ? businessProfile : null,
      reason: business ? null : isExploratory ? 'BUSINESS_UPSTREAM_NOT_CONFIGURED' : 'PREREGISTERED_MODE_LOCKED',
      ...(business && businessProfile === 'ISOLATED_MYSQL' ? { configDigest: expectedBusinessInstance.configDigest,
        recoveryStateConfigured: businessRecoveryStatePath !== undefined } : {}),
    },
    clientAssets: {
      mediaPipeVersion: '0.10.35',
      faceLandmarker: 'float16/1',
      guideConfigVersion: GUIDE_CONFIG_VERSION,
    },
    serverModels: {
      ...(isExploratory ? { modelVersion: EXPECTED_VERSIONS[requiredMode].modelVersion } : {}),
      modelBundleVersion: 'r02-bundle-v1',
      policyVersion: 'r02-policy-v1',
      preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
    },
  });

  function browserResumeState(run) {
    if (run.hasActiveTrial() || upstreamState.inFlight > 0 || clearPending || activeWrites.size > 0 || sessionTransition || business?.busy) {
      return 'BUSY';
    }
    if (bridgeSecurityLocked || shuttingDown || upstreamState.recoveryRequired || upstreamState.remoteCompletionUnverified) {
      return 'UNAVAILABLE';
    }
    return 'READY';
  }

  const config = (page = null) => ({
    ...bridgeIdentity(),
    coordinateConvention: {
      previewMirrored: false,
      payloadMirrored: false,
      clientYawConvention: 'IMAGE_RIGHT_POSITIVE',
    },
    evidenceDirHint: evidenceDir !== undefined ? 'CUSTOM_LOCAL_EVIDENCE_DIRECTORY'
      : isExploratory ? '%LOCALAPPDATA%\\yixun\\p2-d4-evidence\\exploratory' : '%LOCALAPPDATA%\\yixun\\p2-d4-evidence',
    upstreamGate: upstreamGateView(),
    ...(calibrationEvidence ? { calibration: calibrationEvidence.run.view(), evidenceId: calibrationEvidence.evidenceId } : {}),
    ...(exploratoryEvidence ? {
      workbench: exploratoryEvidence.run.view(), evidenceId: exploratoryEvidence.evidenceId,
      operatorScope: exploratoryEvidence.run.scopeView(), bridgeSecurityLocked, shuttingDown,
      ...(typeof page === 'string' && UUID_RE.test(page) ? {
        pageAuthority: exploratoryEvidence.run.pageHasAuthority(page),
      } : {}),
    } : {}),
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
    let healthRequest = false;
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
      const workbenchRun = exploratoryEvidence?.run;
      const ensureCurrent = () => {
        if (workbenchRun !== exploratoryEvidence?.run) throw new BridgeError(409, 'D4_SESSION_NOT_ACTIVE');
      };
      const maintainExpiry = () => {
        if (!workbenchRun || shuttingDown || sessionTransition) return;
        return trackWrite(() => workbenchRun.ensureExpiryRecorded());
      };

      if (path.startsWith(BUSINESS_PREFIX) || path === BUSINESS_PREFIX.slice(0, -1)) {
        if (!isExploratory) throw new BridgeError(404, 'NOT_FOUND');
        if (!business) throw new BridgeError(503, 'BUSINESS_UPSTREAM_NOT_CONFIGURED');
        const site = req.headers['sec-fetch-site'];
        const requestOrigin = req.headers.origin;
        // Same-origin browser GET does not normally carry Origin; Fetch Metadata supplies the browser's check.
        if (req.headers['x-face-diag-token'] !== undefined || (site !== undefined && site !== 'same-origin')
          || (requestOrigin === undefined ? req.method !== 'GET' || site !== 'same-origin' : requestOrigin !== origin)) {
          throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        }
        const page = req.headers['x-d4-page'];
        if (!UUID_RE.test(page ?? '') || req.url !== path) throw new BridgeError(400, 'INVALID_REQUEST');
        await maintainExpiry();
        const readHistory = req.method === 'GET' && ['state', 'export'].some((name) => path === BUSINESS_PREFIX + name);
        const assertAuthority = (upload = false) => {
          requireAccepting();
          ensureCurrent();
          if (!workbenchRun.pageHasAuthority(page)) {
            if (workbenchRun.view().status !== 'ACTIVE') {
              business.invalidate();
              if (readHistory && business.ownsPage(page)) return;
            }
            if (bridgeSecurityLocked) throw new BridgeError(409, 'D4_SECURITY_LOCKED');
            throw new BridgeError(409, 'D4_PAGE_NOT_AUTHORIZED');
          }
          if (bridgeSecurityLocked) throw new BridgeError(409, 'D4_SECURITY_LOCKED');
          if (!readHistory && workbenchRun.hasActiveTrial()) throw new BridgeError(409, 'D4_TRIAL_IN_PROGRESS');
          if (upload && allowCamera && !workbenchRun.scopeView().confirmed) throw new BridgeError(409, 'D4_SCOPE_NOT_CONFIRMED');
        };
        const result = await business.handle({ req, res, path, page, collect, assertAuthority, onMultipleFaces: async () => {
          await trackWrite(() => workbenchRun.securityLock('BYSTANDER_OR_UNAUTHORIZED_SUBJECT', 'SUBMIT', null, 'MULTI_FACE'));
          await closeTemplateIfTerminal(workbenchRun);
        } });
        if (!res.destroyed) send(...result);
        return;
      }

      if (workbenchRun && req.method === 'POST' && [SESSION_CONFIRM_PATH, SESSION_NEW_PATH].includes(path)) {
        if (req.headers.origin !== origin || req.headers['x-face-diag-token'] !== undefined) {
          throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        }
        requireAccepting();
        const page = req.headers['x-d4-page'];
        if (!UUID_RE.test(page ?? '') || parsedUrl.search) throw new BridgeError(400, 'INVALID_REQUEST');
        const value = await collectControlJson(req);
        requireAccepting();
        ensureCurrent();
        const confirming = path === SESSION_CONFIRM_PATH;
        const keys = confirming ? ['subjectScope', 'sessionTtlMin', 'maxTrials'] : ['sessionTtlMin', 'maxTrials'];
        if (Object.keys(value).some((key) => !keys.includes(key))) throw new BridgeError(400, 'INVALID_REQUEST');
        if (confirming && value.subjectScope !== 'SELF_ONLY') throw new BridgeError(403, 'D4_SCOPE_REQUIRES_SEPARATE_ADMISSION');
        const settings = validatedSessionSettings(value, !confirming);

        if (confirming) {
          await trackWrite(async () => {
            requireAccepting();
            ensureCurrent();
            try { await workbenchRun.confirmScope(page, settings, requireAccepting); }
            catch (error) { if (error instanceof BridgeError) throw error; throw runError(error); }
            resetExpiryTimer();
          });
        } else {
          if (bridgeSecurityLocked) throw new BridgeError(409, 'D4_SECURITY_LOCKED');
          const { status, lockReason } = workbenchRun.view();
          if (status === 'ACTIVE') throw new BridgeError(409, 'D4_SESSION_STILL_ACTIVE');
          if (!['CLOSED', 'EXPIRED'].includes(status) && !(status === 'LOCKED' && lockReason === 'MAX_TRIALS_REACHED')) {
            throw new BridgeError(409, 'D4_SESSION_NOT_ACTIVE');
          }
          if (upstreamState.inFlight > 0 || clearPending || activeWrites.size > 0 || business?.busy) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
          if (upstreamState.recoveryRequired || upstreamState.remoteCompletionUnverified) {
            throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
          }
          sessionTransition = true;
          await trackWrite(async () => {
            try {
              await workbenchRun.ensureExpiryRecorded();
              await clearTemplate(lockReason === 'MAX_TRIALS_REACHED' ? lockReason
                : status === 'EXPIRED' ? 'SESSION_EXPIRED' : 'SESSION_CLOSED', true, workbenchRun);
              if (shuttingDown) throw new BridgeError(503, 'D4_BRIDGE_SHUTTING_DOWN');
              const previous = exploratoryEvidence;
              let next;
              try {
                next = await openExploratory(settings.sessionTtlMin * 60_000, settings.maxTrials);
                await next.run.attach(page);
                if (shuttingDown || bridgeSecurityLocked) {
                  try { await next.run.closeSession(null, 'BRIDGE_SHUTDOWN'); } finally { await next.close(); }
                } else {
                  exploratoryEvidence = next;
                  business?.clear();
                  await previous.close();
                }
              } catch {
                lockBridge();
                throw new BridgeError(503, 'D4_EVIDENCE_WRITE_FAILED');
              }
              resetExpiryTimer();
              if (shuttingDown) throw new BridgeError(503, 'D4_BRIDGE_SHUTTING_DOWN');
              if (bridgeSecurityLocked) throw new BridgeError(409, 'D4_SECURITY_LOCKED');
            } catch (error) {
              if (error instanceof BridgeError) throw error;
              if (error?.code === 'D4_EVIDENCE_WRITE_FAILED') throw runError(error);
              throw new BridgeError(502, 'D4_DIAGNOSTIC_UNAVAILABLE');
            } finally { sessionTransition = false; }
          });
        }
        return send(200, config());
      }

      if (workbenchRun && ((req.method === 'GET' && path === BRIDGE_IDENTITY_PREFIX + 'status')
        || (req.method === 'POST' && path === BRIDGE_IDENTITY_PREFIX + 'clear'))) {
        const page = req.headers['x-d4-page'];
        if (!UUID_RE.test(page ?? '') || parsedUrl.search || req.headers['x-face-diag-token']) {
          throw new BridgeError(400, 'INVALID_REQUEST');
        }
        const clear = path.endsWith('/clear');
        if (clear && (req.headers.origin !== origin || (await collect(req, 32)).length)) {
          throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        }
        if (clear) requireAccepting();
        await maintainExpiry();
        ensureCurrent();
        if (clear) requireAccepting();
        let sessionId;
        try { ({ sessionId } = workbenchRun.templateAuthority(page, clear)); }
        catch (error) { throw runError(error); }
        if (clear) return send(200, await clearTemplate('OPERATOR', true, workbenchRun));
        const [status, info] = await forward(target, IDENTITY_PREFIX + 'status?sessionId=' + sessionId,
          token, null, null, AbortSignal.timeout(3500));
        if (status !== 200 || !validTemplateState(info, requiredMode)) throw new BridgeError(502, 'UPSTREAM_PROTOCOL_ERROR');
        try { workbenchRun.templateAuthority(page); }
        catch (error) { throw runError(error); }
        return send(200, info);
      }

      if (req.method === 'GET' && path === '/bridge/config') {
        if (workbenchRun && parsedUrl.search === '?view=browser-resume') {
          let state = browserResumeState(workbenchRun);
          let ruleMismatch = false;
          if (state === 'READY') {
            // Observe upstream health without clearing the ordinary recovery gate.
            let healthy = false;
            try {
              healthy = healthIsUp(await forwardHealth(AbortSignal.timeout(1500)));
            } catch (error) { ruleMismatch = error?.message === RULE_VERSION_MISMATCH; }
            state = browserResumeState(exploratoryEvidence.run);
            if (!healthy && state === 'READY') state = 'UNAVAILABLE';
          }
          return send(200, { ...bridgeIdentity(), evidenceId: exploratoryEvidence.evidenceId, browserResume: state,
            ...(ruleMismatch ? { publicErrorCode: RULE_VERSION_MISMATCH } : {}),
          });
        }
        await maintainExpiry();
        return send(200, config(req.headers['x-d4-page']));
      }
      if (req.method === 'GET' && path === '/favicon.ico') return res.writeHead(204, headers).end();

      // Sanitized history & export routes (read-only allowlisted summary).
      if (req.method === 'GET' && path === '/bridge/workbench/history') {
        await maintainExpiry();
        const { stats, trials, templateEvents = [] } = workbenchRun?.view()
          ?? { stats: computeWorkbenchStats(preregTrials), trials: preregTrials.map((r) => ({ ...r })) };
        return send(200, { mode: runMode, spec: isExploratory ? EXPLORATORY_SPEC : CALIBRATION_SPEC, stats, trials,
          ...(isExploratory ? { templateEvents } : {}) });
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

      // Reopening via the launcher must never interrupt the current page's trial.
      if (req.method === 'POST' && workbenchRun && path === PAGE_RESUME_PATH) {
        if (req.headers.origin !== origin || req.headers['x-face-diag-token'] !== undefined) {
          throw new BridgeError(403, 'D4_WRONG_ORIGIN');
        }
        const page = req.headers['x-d4-page'];
        if (!UUID_RE.test(page ?? '') || parsedUrl.search || (await collect(req, 32)).length) {
          throw new BridgeError(400, 'INVALID_REQUEST');
        }
        ensureCurrent();
        // The gate and owner change happen in the same event-loop turn.
        const state = browserResumeState(workbenchRun);
        if (state !== 'READY') throw new BridgeError(409, `D4_BROWSER_RESUME_${state}`);
        try { workbenchRun.attachIfIdle(page); }
        catch (error) { throw runError(error); }
        if (workbenchRun.pageHasAuthority(page)) business?.claim(page);
        return send(200, config(page));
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
        requireAccepting();
        if ((await collect(req, 32)).length) throw new BridgeError(400, 'INVALID_REQUEST');
        requireAccepting();
        ensureCurrent();
        const start = path === '/bridge/workbench/trial/start';
        let startedTrial = null;
        let clientDisconnected = false;
        const onStartClose = () => {
          if (!res.writableEnded) {
            clientDisconnected = true;
            if (startedTrial) {
              void trackWrite(() => workbenchRun.interruptTrial(startedTrial, {
                reason: 'BRIDGE_INTERRUPTED',
                phase: 'STARTING',
              })).catch(() => {});
            }
          }
        };
        if (start) res.once('close', onStartClose);
        try {
          await trackWrite(async () => {
            requireAccepting();
            ensureCurrent();
            if (path === '/bridge/workbench/page') {
              if (business?.busy && !workbenchRun.pageHasAuthority(page)) throw new BridgeError(409, 'BUSINESS_REQUEST_IN_FLIGHT');
              await workbenchRun.attach(page);
              if (workbenchRun.pageHasAuthority(page)) business?.claim(page);
            } else if (start) {
              if (!workbenchRun.scopeView().confirmed) throw new BridgeError(409, 'D4_SCOPE_NOT_CONFIRMED');
              const sampleCategory = req.headers['x-d4-sample-category'];
              if (allowCamera && sampleCategory !== undefined && sampleCategory !== 'LIVE_HUMAN') {
                throw new BridgeError(403, 'D4_SCOPE_REQUIRES_SEPARATE_ADMISSION');
              }
              if (upstreamState.inFlight > 0 || clearPending || business?.busy) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
              if (upstreamState.recoveryRequired) throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
              const action = req.headers['x-d4-action'];
              const mod = req.headers['x-d4-module'] ?? CONSOLE_MODULES.POSE_CAPTURE;
              startedTrial = await workbenchRun.startTrial(
                page, action, mod, req.headers['x-d4-test-type'], sampleCategory, () => {
                  requireAccepting();
                  if (business?.busy) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
                },
              );
              if (clientDisconnected || res.destroyed) {
                await workbenchRun.interruptTrial(startedTrial, {
                  reason: 'BRIDGE_INTERRUPTED',
                  phase: 'STARTING',
                }).catch(() => {});
              }
            } else if (path === '/bridge/workbench/trial/abort') {
              const trialIdHeader = req.headers['x-d4-trial-id'];
              if (trialIdHeader !== undefined && !UUID_RE.test(trialIdHeader)) throw new BridgeError(400, 'INVALID_REQUEST');
              await workbenchRun.abortTrial(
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
              await workbenchRun.closeSession(page, 'OPERATOR_CLOSED_SESSION');
            }
          });
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          throw runError(error);
        } finally {
          if (start) res.off('close', onStartClose);
          await closeTemplateIfTerminal(workbenchRun);
        }
        if (res.destroyed) return;
        return send(200, config());
      }

      const isLivenessAnalyze = path === '/bridge/diag/liveness/analyze' && req.method === 'POST' && isExploratory;
      const identityOp = req.method === 'POST' && isExploratory &&
        ['enroll', 'verify'].find((operation) => path === BRIDGE_IDENTITY_PREFIX + operation);
      const identityType = identityOp ? IDENTITY_TEST_TYPES[identityOp === 'enroll' ? 0 : 1] : null;
      const isScopedAnalysis = isLivenessAnalyze || Boolean(identityOp);
      const route = identityOp ? IDENTITY_PREFIX + identityOp : isLivenessAnalyze ? '/diag/v1/liveness/analyze'
        : path === '/bridge/diag/analyze' && req.method === 'POST' ? '/diag/v1/analyze'
        : path === '/bridge/diag/health' && req.method === 'GET' ? HEALTH_ROUTE : null;
      healthRequest = route === HEALTH_ROUTE;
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
        let contentType = req.headers['content-type'];
        let parts;

        if (req.method === 'POST') {
          if (req.headers.origin !== origin || req.headers['x-face-diag-token']) throw new BridgeError(403, 'D4_WRONG_ORIGIN');
          if (req.headers['content-encoding'] ||
            !/^multipart\/form-data;\s*boundary=(?:"[\w-]{12,70}"|[\w-]{12,70})$/iu.test(contentType ?? '')) {
            throw new BridgeError(400, 'INVALID_REQUEST');
          }
          if (isExploratory) {
            requireAccepting();
            if (upstreamState.inFlight > 0 || clearPending) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
            if (upstreamState.recoveryRequired) throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
          }
          let reservationError;
          if (calibrationEvidence) {
            try { calibrationCapture = calibrationEvidence.run.pendingCapture(page); }
            catch (error) { reservationError = runError(error); }
          } else if (workbenchRun) {
            await maintainExpiry();
            requireAccepting();
            ensureCurrent();
            if (!UUID_RE.test(page ?? '') || !UUID_RE.test(trialId ?? '')) {
              reservationError = new BridgeError(400, 'INVALID_REQUEST');
            } else {
              try { exploratoryReservation = workbenchRun.pendingTrial(page, trialId); }
              catch (error) { reservationError = runError(error); }
            }
          }
          try { body = await collect(req, MAX_REQUEST); }
          catch (error) {
            if (calibrationCapture && !req.complete) await calibrationEvidence.run.interruptCapture(calibrationCapture);
            if (exploratoryReservation && !req.complete) {
              await trackWrite(() => workbenchRun.interruptTrial(exploratoryReservation, {
                reason: 'BRIDGE_INTERRUPTED', phase: 'CAPTURE',
              })).catch(() => {});
            }
            throw error;
          }
          if (reservationError) throw reservationError;
          if (calibrationEvidence || workbenchRun) {
            ({ action, testType, multiFaceDetected, hasValidSummary, parts } =
              await parseValidatedUpload(body, contentType, isLivenessAnalyze, identityType));
          } else {
            try { ({ action, multiFaceDetected } = await parseValidatedUpload(body, contentType)); }
            catch { action = null; }
          }
          if (workbenchRun) { requireAccepting(); ensureCurrent(); }
          // R01 defense-in-depth: refuse forwarding and lock session if reviewed summary contains >1 face.
          if (workbenchRun && multiFaceDetected) {
            await trackWrite(() => workbenchRun.securityLock('BYSTANDER_OR_UNAUTHORIZED_SUBJECT', 'REVIEWING', exploratoryReservation, 'MULTI_FACE'));
            await closeTemplateIfTerminal(workbenchRun);
            throw new BridgeError(409, 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
          }
          if (!hasValidSummary || (exploratoryReservation && exploratoryReservation.testType !== testType)) {
            throw new BridgeError(400, 'INVALID_REQUEST');
          }
          if (identityOp && (parsedUrl.search || (identityOp === 'enroll'
            ? !['true', 'false'].includes(req.headers['x-d4-replace-existing'])
            : req.headers['x-d4-replace-existing'] !== undefined))) throw new BridgeError(400, 'INVALID_REQUEST');
        }

        const cancel = new AbortController();
        const abortIfClosed = () => {
          if (!res.writableEnded) {
            if (calibrationCapture) void calibrationEvidence.run.interruptCapture(calibrationCapture).catch(() => {});
            if (exploratoryReservation) {
              void trackWrite(() => workbenchRun.interruptTrial(exploratoryReservation, {
                reason: 'BRIDGE_INTERRUPTED',
              })).catch(() => {});
            }
            cancel.abort();
          }
        };
        if (res.destroyed) { abortIfClosed(); return; }
        res.once('close', abortIfClosed);
        const timer = setTimeout(() => cancel.abort(), 20_000);
        let calibrationAttempt;
        let exploratoryAttempt;
        let submission;
        let scopedAgent;
        const t0 = performance.now();
        const healthRecoveryGeneration = healthRequest && upstreamState.inFlight === 0
          ? upstreamState.submissionGeneration : null;
        try {
          if (calibrationEvidence && action) {
            try { calibrationAttempt = await calibrationEvidence.run.begin(page, calibrationCapture, action); }
            catch (error) { throw runError(error); }
            if (cancel.signal.aborted) {
              await calibrationEvidence.run.complete(calibrationAttempt, null, null, performance.now() - t0);
              return;
            }
          } else if (workbenchRun && action) {
            requireAccepting();
            ensureCurrent();
            if (upstreamState.inFlight > 0 || clearPending) throw new BridgeError(409, 'D4_UPSTREAM_BUSY');
            if (upstreamState.recoveryRequired) throw new BridgeError(409, 'D4_UPSTREAM_RECOVERY_REQUIRED');
            upstreamState.inFlight++;
            upstreamState.submissionGeneration++;
            activeSubmission = submission = { cancel, identityOp, dispatched: false, httpResponseKnown: false, cutoff: false };
            try { exploratoryAttempt = await workbenchRun.beginSubmit(page, exploratoryReservation, action, testType, requireAccepting); }
            catch (error) { if (error instanceof BridgeError) throw error; throw runError(error); }
            if (cancel.signal.aborted) {
              await workbenchRun.interruptTrial(exploratoryAttempt, {
                reason: 'BRIDGE_INTERRUPTED', phase: 'SUBMIT', transportDurationMs: performance.now() - t0,
              }).catch(() => {});
              return;
            }
          }

          let result;
          try {
            let preflightSocket;
            const requireScopedAuthority = () => {
              requireAccepting();
              ensureCurrent();
              if (bridgeSecurityLocked || !workbenchRun.pageHasAuthority(page) || exploratoryAttempt.finalized || cancel.signal.aborted) {
                throw new Error('D4_UPSTREAM_TIMEOUT');
              }
            };
            if (identityOp) {
              const { sessionId, remainingTtlSec } = workbenchRun.templateAuthority(page);
              parts.set('sessionId', sessionId);
              if (identityOp === 'enroll') {
                // Reserve transport budget so the server-side relative TTL cannot extend the session.
                const ttl = Math.min(1800, remainingTtlSec - 21);
                if (ttl <= 0) throw new Error('D4_UPSTREAM_TIMEOUT');
                parts.set('sessionRemainingTtlSec', String(ttl));
                parts.set('replaceExisting', req.headers['x-d4-replace-existing']);
              }
              const payload = new Request(origin, { method: 'POST', body: parts });
              contentType = payload.headers.get('content-type');
              body = Buffer.from(await payload.arrayBuffer());
              if (body.length > MAX_REQUEST) throw new Error('D4_UNEXPECTED_RESPONSE');
            }
            if (isScopedAnalysis) {
              requireScopedAuthority();
              scopedAgent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
              const health = await forwardHealth(cancel.signal, {
                agent: scopedAgent, onHttpResponse: (socket) => { preflightSocket = socket; },
              });
              if (!preflightSocket || !healthIsUp(health) || health[1].mode !== sampleModeForCategory(exploratoryAttempt.sampleCategory)) {
                throw new Error('D4_UNEXPECTED_RESPONSE');
              }
              // Node returns the socket to the Agent on a next tick after the response ends.
              // Wait for that handoff, then refuse even to start a POST unless this socket is free.
              await new Promise((done) => setImmediate(done));
              requireScopedAuthority();
              if (identityOp) workbenchRun.templateAuthority(page);
              if (!Object.values(scopedAgent.freeSockets).some((sockets) => sockets.includes(preflightSocket))) {
                throw new Error('D4_UNEXPECTED_RESPONSE');
              }
            }
            result = healthRequest ? await forwardHealth(cancel.signal)
              : await forward(target, route, token, body, contentType, cancel.signal, {
                agent: scopedAgent,
                preflightSocket,
                expectedRuleVersion: isScopedAnalysis ? diagnosticRuleVersion : undefined,
                onDispatch: submission ? () => {
                  if (submission.cutoff || cancel.signal.aborted) throw new Error('D4_UPSTREAM_TIMEOUT');
                  if (isScopedAnalysis) requireScopedAuthority();
                  if (identityOp) workbenchRun.templateAuthority(page);
                  if (identityOp === 'enroll') {
                    identityMayHaveTemplate = true;
                    enrollmentInFlight = true;
                  }
                  submission.dispatched = true;
                } : undefined,
                onHttpResponse: submission ? () => { submission.httpResponseKnown = true; } : undefined,
              });
            if (identityType && (result[1].identityOutcome === 'ENROLL_SUCCESS'
              ? !validTemplateState(result[1].template, requiredMode) || result[1].template.status !== 'TEMPLATE_ACTIVE'
                || result[1].template.templateId !== result[1].templateId
              : result[1].template !== null)) throw new Error('D4_UNEXPECTED_RESPONSE');
          } catch (error) {
            const elapsed = performance.now() - t0;
            const ruleMismatch = error?.message === RULE_VERSION_MISMATCH;
            const protocolErr = isProtocolForwardError(error)
              || (isScopedAnalysis && (error instanceof SyntaxError || error instanceof TypeError));
            if (submission) {
              upstreamState.recoveryRequired = true;
              upstreamState.lastFaultCode = protocolErr ? 'UPSTREAM_PROTOCOL_ERROR' : 'UPSTREAM_UNREACHABLE';
              if (submission.dispatched && !submission.httpResponseKnown) {
                upstreamState.remoteCompletionUnverified = true;
                if (identityOp === 'enroll') remoteEnrollmentUnverified = true;
              }
            }
            if (calibrationAttempt) {
              await calibrationEvidence.run.complete(calibrationAttempt, 502, { publicErrorCode: 'D4_DIAGNOSTIC_UNAVAILABLE' }, elapsed);
            } else if (exploratoryAttempt) {
              await workbenchRun.interruptTrial(exploratoryAttempt, {
                reason: submission?.cutoff ? 'BRIDGE_SHUTDOWN' : protocolErr
                  ? 'UPSTREAM_PROTOCOL_ERROR'
                  : (cancel.signal.aborted ? 'BRIDGE_INTERRUPTED' : 'UPSTREAM_UNREACHABLE'),
                outcome: protocolErr ? 'PROTOCOL_ERROR' : (cancel.signal.aborted ? 'UNKNOWN_RESULT' : 'UPSTREAM_UNAVAILABLE'),
                phase: 'SUBMIT',
                transportDurationMs: elapsed,
                publicErrorCode: 'D4_DIAGNOSTIC_UNAVAILABLE',
                closeOnLimit: !submission?.cutoff,
              }).catch(() => {});
            }
            if (healthRequest && ruleMismatch) throw new BridgeError(502, RULE_VERSION_MISMATCH);
            throw new BridgeError(502, protocolErr ? 'UPSTREAM_PROTOCOL_ERROR' : 'D4_DIAGNOSTIC_UNAVAILABLE');
          } finally {
            if (identityOp === 'enroll') enrollmentInFlight = false;
          }

          const elapsed = performance.now() - t0;

          // Health confirms availability. It cannot prove an unacknowledged remote request is idle.
          if (healthRequest) {
            // A health request must observe the same idle period before and after its round trip.
            if (healthRecoveryGeneration === upstreamState.submissionGeneration && upstreamState.inFlight === 0
              && !upstreamState.remoteCompletionUnverified && healthIsUp(result)) {
              upstreamState.recoveryRequired = false;
              upstreamState.lastFaultCode = null;
            }
            if (isExploratory) {
              result[1] = { ...result[1], ...healthGateView() };
            }
          }

          if (calibrationAttempt) {
            const sanitized = await calibrationEvidence.run.complete(calibrationAttempt, ...result, elapsed);
            result[1].calibrationOutcome = sanitized.outcome;
            preregTrials.push(projectSanitizedTrial({
              ...sanitized,
              module: CONSOLE_MODULES.POSE_CAPTURE,
              diagnosticRuleVersion,
              sampleCategory: 'LIVE_HUMAN',
              fullLivenessChainCompleted: sanitized.outcome === 'PASS',
              submitted: true,
              overallResult: sanitized.outcome === 'PASS' ? 'PASS' : 'REJECT',
              captureDurationMs,
              reviewDurationMs,
            }));
          } else if (exploratoryAttempt) {
            const wasInterruptedInFlight = exploratoryAttempt.finalized === true;
            const sanitized = await workbenchRun.completeTrial(exploratoryAttempt, ...result, {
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
            if ((isLivenessAnalyze || identityType) && sanitized?.outcome === 'PROTOCOL_ERROR') {
              throw new BridgeError(502, 'UPSTREAM_PROTOCOL_ERROR');
            }
            if (identityType && !sanitized) throw new BridgeError(409, 'D4_TRIAL_NOT_READY');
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
          scopedAgent?.destroy();
          clearTimeout(timer);
          res.off('close', abortIfClosed);
          if (submission) {
            upstreamState.inFlight--;
            if (activeSubmission === submission) activeSubmission = null;
          }
          await closeTemplateIfTerminal(workbenchRun);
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
      if (isExploratory && error?.code === 'D4_EVIDENCE_WRITE_FAILED') error = runError(error);
      if (res.destroyed) return;
      req.resume();
      const status = error instanceof BridgeError ? error.status : 502;
      send(status, {
        overallStatus: 'REJECT',
        publicErrorCode: error instanceof BridgeError ? error.message : 'D4_DIAGNOSTIC_UNAVAILABLE',
        ...(isExploratory && healthRequest ? healthGateView() : {}),
      });
    }
  });

  const destroy = (socket) => { if (!socket.destroyed) socket.destroy(); };
  server.on('clientError', (_error, socket) => destroy(socket));
  server.on('connection', (socket) => socket.on('error', () => destroy(socket)));

  const stopHttp = () => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
  let closing;
  let pipeServer;
  const pipeSockets = new Map();
  const shutdown = (forceTemplateClear = false) => {
    if (closing) return closing;
    if (!isExploratory) {
      closing = stopHttp().finally(() => calibrationEvidence?.close());
      return closing;
    }
    shuttingDown = true;
    business?.clear();
    clearTimeout(expiryTimer);
    pipeServer?.close();
    for (const [socket, accepted] of pipeSockets) if (!accepted) destroy(socket);
    closing = (async () => {
      const deadline = performance.now() + SHUTDOWN_SETTLE_MS;
      while (upstreamState.inFlight || activeWrites.size || clearPending) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 20)));
      }
      const inFlightSettled = upstreamState.inFlight === 0;
      const run = exploratoryEvidence.run;
      const settling = run.settleForShutdown().catch(() => {});
      if (!inFlightSettled && activeSubmission) {
        activeSubmission.cutoff = true;
        if (activeSubmission.dispatched && !activeSubmission.httpResponseKnown) {
          upstreamState.remoteCompletionUnverified = true;
          upstreamState.recoveryRequired = true;
          if (activeSubmission.identityOp === 'enroll') remoteEnrollmentUnverified = true;
        }
        activeSubmission.cancel.abort();
      }
      await settling;
      let templateCleared = false;
      try {
        await clearTemplate('BRIDGE_SHUTDOWN', forceTemplateClear, run);
        templateCleared = !enrollmentInFlight && !remoteEnrollmentUnverified;
        // A pre-shutdown clear might have overlapped enrollment. Recheck after settlement.
        if (templateCleared && identityMayHaveTemplate) {
          await clearTemplate('BRIDGE_SHUTDOWN', true, run);
          templateCleared = !identityMayHaveTemplate;
        }
      } catch { /* Report uncertainty; the isolated service remains responsible for TTL. */ }
      try { await run.closeSession(null, 'BRIDGE_SHUTDOWN'); } catch { /* The failed write remains visible in the receipt. */ }
      const sessionClosed = run.closedRecorded();
      let evidenceFlushed = false;
      try { await exploratoryEvidence.close(); evidenceFlushed = true; }
      catch { lockBridge(); }
      await stopHttp();
      return { status: 'SHUTDOWN_COMPLETE', inFlightSettled, templateCleared, sessionClosed, evidenceFlushed,
        remoteCompletionUnverified: upstreamState.remoteCompletionUnverified,
        ...(business ? { businessProxyStopped: true,
          businessRemoteCompletionUnverified: business.unconfirmedOperation !== null,
          businessUnconfirmedOperation: business.unconfirmedOperation } : {}) };
    })();
    return closing;
  };

  function acceptPipeSocket(socket) {
    pipeSockets.set(socket, false);
    socket.setTimeout(5000, () => destroy(socket));
    socket.once('close', () => pipeSockets.delete(socket));
    socket.on('error', () => destroy(socket));
    const reply = (value) => {
      if (!socket.destroyed) socket.end(JSON.stringify(value) + '\n');
    };
    let bytes = Buffer.alloc(0);
    const receive = (chunk) => {
      if (chunk.length > MAX_CONTROL_JSON + 1 - bytes.length) {
        socket.off('data', receive);
        return reply({ status: 'INVALID_REQUEST' });
      }
      bytes = Buffer.concat([bytes, chunk]);
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) return;
      socket.off('data', receive);
      try {
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, newline)));
        if (newline !== bytes.length - 1 || !value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).length !== 1 || value.action !== 'SHUTDOWN') throw new Error();
      } catch { return reply({ status: 'INVALID_REQUEST' }); }
      pipeSockets.set(socket, true);
      socket.setTimeout(0);
      void shutdown(true).then(reply, () => reply({ status: 'SHUTDOWN_FAILED' }));
    };
    socket.on('data', receive);
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const actualPort = server.address().port;
    if (actualPort === businessTarget?.port) throw new Error('D4_INVALID_OPTIONS');
    origin = `http://127.0.0.1:${actualPort}`;
    if (controlPipe !== undefined) {
      pipeServer = createPipeServer(acceptPipeSocket);
      await new Promise((resolve, reject) => {
        pipeServer.once('error', reject);
        pipeServer.listen('\\\\.\\pipe\\' + controlPipe, resolve);
      });
    }
  } catch (error) {
    if (server.listening) await stopHttp();
    if (calibrationEvidence) await calibrationEvidence.close();
    if (exploratoryEvidence) {
      try { await exploratoryEvidence.run.closeSession(null, 'BRIDGE_SHUTDOWN'); } finally { await exploratoryEvidence.close(); }
    }
    throw error;
  }
  resetExpiryTimer();
  return {
    origin,
    mode: runMode,
    get evidenceId() { return calibrationEvidence?.evidenceId ?? exploratoryEvidence?.evidenceId ?? null; },
    close: () => shutdown(),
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
      else if (arg === '--business-upstream' && args[i + 1]) options.businessUpstream = args[++i];
      else if (arg === '--business-profile' && args[i + 1]) options.businessProfile = args[++i];
      else if (arg === '--business-recovery-state' && args[i + 1]) options.businessRecoveryStatePath = args[++i];
      else if (arg === '--mode' && args[i + 1]) options.mode = args[++i];
      else if (arg === '--diagnostic-rule-version' && args[i + 1]) options.diagnosticRuleVersion = args[++i];
      else if (arg === '--control-pipe' && CONTROL_PIPE_RE.test(args[i + 1] ?? '')) options.controlPipe = args[++i];
      else if (arg === '--evidence-dir' && args[i + 1]) options.evidenceDir = args[++i];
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
    if (options.businessUpstream || options.businessProfile) {
      const { D1_HARNESS_SECRET, D1_HARNESS_INSTANCE_ID, D1_HARNESS_PID, D2_HARNESS_CONFIG_DIGEST } = process.env;
      delete process.env.D1_HARNESS_SECRET;
      options.businessIdentity = { secret: D1_HARNESS_SECRET, instanceId: D1_HARNESS_INSTANCE_ID, pid: Number(D1_HARNESS_PID),
        ...(options.businessProfile === 'ISOLATED_MYSQL' ? { configDigest: D2_HARNESS_CONFIG_DIGEST } : {}) };
    }
    const bridge = await startDiagnosticsBridge(options);
    console.log(bridge.origin);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      void bridge.close().then((receipt) => {
        if (receipt?.businessProxyStopped) console.log(JSON.stringify(receipt));
      }).catch(() => { process.exitCode = 1; });
    });
  } catch (error) {
    const safe = ['D4_UPSTREAM_MUST_BE_IPV4_LOOPBACK', 'D4_TOKEN_REQUIRED', 'D4_INVALID_OPTIONS', 'D4_UNSAFE_EVIDENCE_DIRECTORY',
      'D4_UNSAFE_BUSINESS_RECOVERY_STATE'];
    console.error(safe.includes(error?.message) ? error.message : 'D4_BRIDGE_START_FAILED');
    process.exitCode = 1;
  }
}
