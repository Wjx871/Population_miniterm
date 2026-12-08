import { mkdir, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const CALIBRATION_SPEC = 'p2-d4-unmirrored-two-trials-v3-capture-lock';
export const ACTIONS = Object.freeze(['TURN_LEFT', 'TURN_RIGHT']);
const GATES = ['quality', 'directionAndAction', 'continuity', 'passivePad', 'alignmentAndEmbedding'];
const ERRORS = new Set(['INVALID_REQUEST', 'PAYLOAD_TOO_LARGE', 'NO_FACE', 'MULTI_FACE', 'LOW_QUALITY',
  'LIVENESS_FAILED', 'SERVICE_NOT_READY', 'VERSION_MISMATCH', 'INTERNAL_ERROR', 'D4_DIAGNOSTIC_UNAVAILABLE']);
const STOP_SOURCES = new Map([
  ['OPERATOR_DIRECTION_MISMATCH', 'OPERATOR'],
  ['OPERATOR_STOPPED', 'OPERATOR'],
  ['CLIENT_AUTO_DIRECTION_CONTRADICTION', 'CLIENT_AUTOMATIC'],
  ['CLIENT_GATE_FAILED', 'CLIENT_AUTOMATIC'],
  ['CLIENT_INTERRUPTED', 'CLIENT_AUTOMATIC'],
  ['BRIDGE_INTERRUPTED', 'BRIDGE'],
]);
const STOP_PHASES = new Set(['IDLE', 'STARTING', 'CAPTURE', 'FRONT', 'TURN', 'RETURN', 'CONFIRM', 'SUBMIT']);
const bool = v => typeof v === 'boolean' ? v : null;
const count = v => Number.isInteger(v) && v >= 0 && v <= 6 ? v : null;
const date = () => new Date().toISOString();
const sessionError = code => Object.assign(new Error(code), { code });

/** Project tainted data onto a small allowlist. Never persist a response, frame row or unknown string. */
export function summarizeCalibrationTrial(action, number, httpStatus, receipt, durationMs) {
  const stat = key => {
    const rows = receipt?.sameFrameComparison?.frames;
    const out = { match: 0, mismatch: 0, notCompared: 6 };
    if (!Array.isArray(rows) || rows.length !== 6 || rows.some((r, index) => r?.frameIndex !== index)) return out;
    for (const row of rows) {
      if (row[key] === true) { out.match++; out.notCompared--; }
      if (row[key] === false) { out.mismatch++; out.notCompared--; }
    }
    return out;
  };
  const comparison = { faceCount: stat('faceCountMatches'), stageClass: stat('stageClassMatches'),
    directionSign: stat('directionSignMatches') };
  const statuses = Object.fromEntries(GATES.map(k => {
    const value = receipt?.gates?.[k]?.status;
    return [k, ['PASS', 'FAIL', 'NOT_RUN'].includes(value) ? value : 'NOT_RUN'];
  }));
  const gatePass = httpStatus === 200 && receipt?.overallStatus === 'PASS'
    && Object.values(statuses).every(s => s === 'PASS');
  const frameCount = count(receipt?.gates?.quality?.totalFrameCount);
  const outcome = !gatePass ? 'GATE_FAILED'
    : frameCount !== 6 || Object.values(comparison).some(s => s.match !== 6) ? 'SAME_FRAME_DISAGREEMENT' : 'PASS';
  return {
    kind: 'TRIAL', timeUtc: date(), number, physicalAction: action,
    httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
    publicErrorCode: ERRORS.has(receipt?.publicErrorCode) ? receipt.publicErrorCode : null,
    transportDurationMs: Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : null,
    frameCount, validFrameCount: count(receipt?.gates?.quality?.validFrameCount), gates: statuses,
    reverseTurnDetected: bool(receipt?.gates?.directionAndAction?.reverseTurnDetected),
    actionTripletPassed: bool(receipt?.gates?.directionAndAction?.actionTripletPassed),
    geometryContinuityPassed: bool(receipt?.gates?.continuity?.geometryContinuityPassed),
    featureContinuityPassed: bool(receipt?.gates?.continuity?.embeddingContinuityPassed),
    passiveEvaluatedCount: count(receipt?.gates?.passivePad?.evaluatedCount),
    passivePassedCount: count(receipt?.gates?.passivePad?.passedCount),
    featureNormValidated: bool(receipt?.gates?.alignmentAndEmbedding?.unitNormValid),
    comparison, outcome,
  };
}

/** One in-memory campaign per local Bridge; a reload cannot reset it. */
export function createCalibrationRun(append) {
  let owner = null, capture = null, started = 0, active = null, stopped = null;
  const view = () => ({ spec: CALIBRATION_SPEC, nextAction: stopped || capture ? null : ACTIONS[started] ?? null,
    submissionsStarted: started, stopped, captureInProgress: capture !== null && !stopped, submissionInFlight: active !== null });
  const requireOwner = page => {
    if (owner === null || page !== owner) throw sessionError('D4_CALIBRATION_STOPPED');
  };
  const pendingCapture = page => {
    requireOwner(page);
    if (stopped || !capture?.ready || active) throw sessionError('D4_CALIBRATION_STOPPED');
    return capture;
  };
  async function stop(reason, phase) {
    const source = STOP_SOURCES.get(reason);
    if (!source || !STOP_PHASES.has(phase)) throw sessionError('INVALID_REQUEST');
    if (!stopped) {
      stopped = reason;
      try { await append({ kind: 'STOPPED', timeUtc: date(), source, reason, phase,
        expectedAction: capture?.action ?? ACTIONS[started] ?? null, submissionsStarted: started }); }
      catch { throw sessionError('D4_EVIDENCE_WRITE_FAILED'); }
    }
    return view();
  }
  const interrupt = () => stop('BRIDGE_INTERRUPTED', active ? 'SUBMIT' : capture ? 'CAPTURE' : 'IDLE');
  return {
    view,
    async attach(page) {
      if (owner === null) owner = page;
      else if (page !== owner) await interrupt();
    },
    async startCapture(page, action) {
      requireOwner(page);
      if (stopped || capture) throw sessionError('D4_CALIBRATION_STOPPED');
      if (ACTIONS[started] !== action) throw sessionError('D4_CALIBRATION_WRONG_ACTION');
      capture = { action, ready: false };
      try { await append({ kind: 'CAPTURE_STARTED', timeUtc: date(), physicalAction: action, number: started + 1 }); }
      catch { stopped ??= 'EVIDENCE_WRITE_FAILED'; throw sessionError('D4_EVIDENCE_WRITE_FAILED'); }
      if (stopped) throw sessionError('D4_CALIBRATION_STOPPED');
      capture.ready = true;
    },
    pendingCapture,
    async begin(page, reservation, action) {
      if (pendingCapture(page) !== reservation) throw sessionError('D4_CALIBRATION_STOPPED');
      if (reservation.action !== action) throw sessionError('D4_CALIBRATION_WRONG_ACTION');
      const attempt = active = Object.freeze({ action, number: ++started });
      try {
        await append({ kind: 'TRIAL_STARTED', timeUtc: date(), physicalAction: action, number: started, expectedFrames: 6 });
      } catch {
        active = null; stopped ??= 'EVIDENCE_WRITE_FAILED';
        throw sessionError('D4_EVIDENCE_WRITE_FAILED');
      }
      if (stopped) { active = null; throw sessionError('D4_CALIBRATION_STOPPED'); }
      return attempt;
    },
    async complete(attempt, status, receipt, milliseconds) {
      if (active !== attempt) throw sessionError('D4_CALIBRATION_STOPPED');
      const row = summarizeCalibrationTrial(attempt.action, attempt.number, status, receipt, milliseconds);
      try { await append(row); } catch {
        stopped ??= 'EVIDENCE_WRITE_FAILED';
        throw sessionError('D4_EVIDENCE_WRITE_FAILED');
      } finally { active = null; }
      if (!stopped && (row.outcome !== 'PASS' || started >= ACTIONS.length)) {
        stopped = row.outcome === 'PASS' ? 'COMPLETED' : row.outcome;
      }
      capture = null;
      return row;
    },
    stop(page, reason, phase) {
      requireOwner(page);
      if (STOP_SOURCES.get(reason) === 'BRIDGE') throw sessionError('INVALID_REQUEST');
      return stop(reason, phase);
    },
    async interruptCapture(reservation) {
      if (capture === reservation && reservation !== null) await interrupt();
    },
  };
}

/** A distinct local file for the run, outside the checkout and ordinary browser downloads. */
export async function createLocalCalibrationEvidence() {
  const base = process.env.LOCALAPPDATA;
  if (!base || !isAbsolute(base)) throw sessionError('D4_LOCAL_EVIDENCE_DIRECTORY_REQUIRED');
  const root = resolve(base, 'yixun', 'p2-d4-evidence');
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const insideRepository = p => { const rel = relative(repo, p); return !rel || (!rel.startsWith('..') && !isAbsolute(rel)); };
  if (insideRepository(root)) throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
  const canonical = s => process.platform === 'win32' ? s.toLowerCase() : s;
  for (const directory of [dirname(root), root]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (canonical(await realpath(directory)) !== canonical(directory)) throw sessionError('D4_UNSAFE_EVIDENCE_DIRECTORY');
  }
  const evidenceId = `p2-d4-${date().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}.jsonl`;
  const handle = await open(join(root, evidenceId), 'ax', 0o600);
  let queued = Promise.resolve();
  const append = record => {
    const write = queued.then(async () => { await handle.appendFile(JSON.stringify(record) + '\n'); await handle.sync(); });
    queued = write;
    return write;
  };
  try {
    await append({ kind: 'SESSION_OPENED', timeUtc: date(), spec: CALIBRATION_SPEC, previewMirrored: false,
      payloadMirrored: false, clientYawConvention: 'IMAGE_RIGHT_POSITIVE', upstreamRequired: 'ISOLATED_MODELS',
      mediaPipeVersion: '0.10.35', faceLandmarker: 'float16/1', modelBundleVersion: 'r02-bundle-v1',
      policyVersion: 'r02-policy-v1', preprocessVersion: 'r02-bgr112-sface-minifas80-v1',
      expectedActions: ACTIONS, maximumSubmissions: 2, framesPerSubmission: 6 });
  } catch (error) { await handle.close(); throw error; }
  return { evidenceId, run: createCalibrationRun(append),
    close: async () => { try { await queued; } finally { await handle.close(); } } };
}
