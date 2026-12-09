import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Agent, request } from 'node:http';
import { validateCapturePolicy } from '../../src/modules/face-capture/capture-machine.js';

const MAX_REQUEST = 3 * 1024 * 1024;
const MAX_FRAME = 200 * 1024;
const MAX_RESPONSE = 64 * 1024;
const JSON_TYPE = 'application/json';
const TIMEOUT_MS = 12_000;
const PROOF_TIMEOUT_MS = 3_000;
const PROOF_LIMIT = 1024;
const HISTORY_LIMIT = 500;
const AUTH_MODES = ['ACTIVE', 'REVOKED', 'NONE', 'INVALID'];
const ID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/u;
const JWT = /^[A-Za-z0-9_-]{8,2048}(?:\.[A-Za-z0-9_-]{8,4096}){2}$/u;
const FACE_ERRORS = new Map(Object.entries({
  INVALID_REQUEST: 400, AUTH_REQUIRED: 401, FACE_AUTH_FAILED: 401, FACE_FORBIDDEN: 403,
  TEMPLATE_CONFLICT: 409, CONSENT_CHANGED: 409, CHALLENGE_INVALID: 409, CHALLENGE_EXPIRED: 410,
  PAYLOAD_TOO_LARGE: 413, REAUTH_FAILED: 422, CONSENT_REQUIRED: 422, NO_FACE: 422, MULTI_FACE: 422,
  LOW_QUALITY: 422, LIVENESS_FAILED: 422, RATE_LIMITED: 429, FACE_SERVICE_UNAVAILABLE: 503, INTERNAL_ERROR: 500,
}));

export const BUSINESS_PROFILES = Object.freeze(['ISOLATED_H2']);
export const BUSINESS_PREFIX = '/bridge/business/';

// All methods and upstream paths are trusted constants, including the one fixed query.
const routes = new Map([
  ['health', { path: '/api/health', method: 'GET', kind: 'health' }],
  ['auth/login', { path: '/api/auth/login', method: 'POST', input: 'passwordLogin', kind: 'login', steps: [1, 13] }],
  ['auth/me', { path: '/api/auth/me', method: 'GET', kind: 'user', auth: 'probe', steps: [9, 14] }],
  ['auth/logout', { path: '/api/auth/logout', method: 'POST', kind: 'logout', auth: 'active', steps: [13] }],
  ['rbac/persons', { path: '/api/persons?page=0&size=1', method: 'GET', auth: 'probe', steps: [10, 14] }],
  ['rbac/approvals-pending', { path: '/api/approvals/pending', method: 'GET', auth: 'probe', steps: [10] }],
  ['face/status', { path: '/api/me/face/status', method: 'GET', kind: 'faceStatus', auth: 'probe', steps: [2, 3, 5, 6, 11, 14] }],
  ['face/reauth', { path: '/api/me/face/reauth', method: 'POST', input: 'reauth', kind: 'challenge', auth: 'active', steps: [3, 6] }],
  ['face/enroll', { path: '/api/me/face/enroll', method: 'POST', input: 'multipart', kind: 'faceStatus', auth: 'active', steps: [4] }],
  ['face/template/update', { path: '/api/me/face/template/update', method: 'POST', input: 'multipart', kind: 'faceStatus', auth: 'active', steps: [6] }],
  ['face/revoke', { path: '/api/me/face/revoke', method: 'POST', input: 'revoke', kind: 'faceStatus', auth: 'active', steps: [11] }],
  ['face/challenge', { path: '/api/auth/face/challenge', method: 'POST', input: 'publicChallenge', kind: 'challenge', steps: [7, 8, 12] }],
  ['face/login', { path: '/api/auth/face/login', method: 'POST', input: 'multipart', kind: 'login', steps: [8, 12] }],
]);

class BusinessError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

const invalid = () => new BusinessError(400, 'INVALID_REQUEST');
const tooLarge = () => new BusinessError(413, 'PAYLOAD_TOO_LARGE');
const protocol = () => new BusinessError(502, 'BUSINESS_UPSTREAM_INVALID_RESPONSE');
const unverified = () => new BusinessError(502, 'BUSINESS_UPSTREAM_UNVERIFIED');
const record = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const int = (n) => Number.isSafeInteger(n) && n >= 0;
const version = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(value);
const userName = (value) => typeof value === 'string' && value.trim().length > 0 && [...value.trim()].length <= 50
  && !/[\p{Cc}\p{Cf}]/u.test(value);
const password = (value) => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const decode = (body) => new TextDecoder('utf-8', { fatal: true }).decode(body);

function validKeys(value, keys) {
  return record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function projectUser(value, expectedName, currentPassword) {
  if (!record(value) || !userName(value.username) || !expectedName || value.username !== expectedName.trim()
    || typeof value.roleCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,39}$/u.test(value.roleCode)
    || !['L1', 'L2', 'L3'].includes(value.roleLevel)
    || !['ALL', 'DEPARTMENT', 'REGION', 'SELF'].includes(value.dataScope)
    || (currentPassword && [value.username, value.roleCode].includes(currentPassword))) throw protocol();
  return { username: value.username, roleCode: value.roleCode, roleLevel: value.roleLevel, dataScope: value.dataScope };
}

function projectFaceStatus(value) {
  if (!record(value) || !['NOT_ENROLLED', 'ACTIVE', 'REVOKED'].includes(value.status)
    || !record(value.consent) || !version(value.consent.version)
    || !['enrolledAt', 'updatedAt', 'revokedAt'].every((key) => value[key] === null || int(value[key]))
    || !(value.templateVersion === null || (typeof value.templateVersion === 'string' && ID.test(value.templateVersion)))
    || !['roleRestricted', 'faceServiceAvailable', 'canEnroll', 'canUpdate', 'canRevoke']
      .every((key) => typeof value[key] === 'boolean')) throw protocol();
  return {
    status: value.status, enrolledAt: value.enrolledAt, updatedAt: value.updatedAt, revokedAt: value.revokedAt,
    templateVersion: value.templateVersion, roleRestricted: value.roleRestricted, faceServiceAvailable: value.faceServiceAvailable,
    canEnroll: value.canEnroll, canUpdate: value.canUpdate, canRevoke: value.canRevoke, consent: { version: value.consent.version },
  };
}

function projectChallenge(value, purpose, timestamp) {
  if (!record(value) || typeof value.challengeId !== 'string' || !CHALLENGE.test(value.challengeId)
    || value.purpose !== purpose || !['TURN_LEFT', 'TURN_RIGHT'].includes(value.action)
    || !int(value.expiresAt) || value.expiresAt <= timestamp
    || !int(value.expiresIn) || value.expiresIn < 1 || value.expiresIn > 600) throw protocol();
  let capturePolicy;
  try { capturePolicy = validateCapturePolicy(value.capturePolicy); } catch { throw protocol(); }
  // The challenge ID is needed just-in-time by the local capture client and must never enter history/export.
  return { challengeId: value.challengeId, purpose, action: value.action, expiresAt: value.expiresAt,
    expiresIn: value.expiresIn, capturePolicy };
}

function projectHealth(value) {
  if (!record(value) || !['UP', 'DOWN'].includes(value.database)
    || !['SINGLE_INSTANCE_LOCAL', 'SHARED_REDIS_REQUIRED', 'DURABLE_DB_REQUIRED', 'UNKNOWN'].includes(value.revocationMode)
    || !['LOCAL_MEMORY', 'REDIS_UP', 'REDIS_DOWN', 'DB_PRIMARY_DOWN', 'DB_CHECKPOINT_NOT_READY', 'DB_PRIMARY_UP',
      'DB_REVOCATION_UNAVAILABLE', 'UNKNOWN'].includes(value.revocationStoreStatus)) throw protocol();
  return { database: value.database, revocationMode: value.revocationMode, revocationStoreStatus: value.revocationStoreStatus };
}

function readMultipart(body, type, usernameRequired) {
  const boundaryMatch = /^multipart\/form-data\s*;\s*boundary=(?:"([0-9A-Za-z'()+_,./:=? -]{1,70})"|([0-9A-Za-z'()+_,./:=?-]{1,70}))(?:\s*;\s*charset=utf-8)?$/iu.exec(type);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary || boundary.endsWith(' ')) throw invalid();
  const initial = Buffer.from('--' + boundary + '\r\n');
  const divider = Buffer.from('\r\n--' + boundary);
  if (!body.subarray(0, initial.length).equals(initial)) throw invalid();
  let start = initial.length;
  let challengeId;
  let username;
  let count = 0;
  while (start < body.length) {
    const end = body.indexOf('\r\n\r\n', start);
    if (end < 0 || end - start > 4096) throw invalid();
    const headers = new Map();
    for (const line of body.toString('latin1', start, end).split('\r\n')) {
      const match = /^(content-disposition|content-type):[ \t]*([^\x00-\x1f\x7f]+)$/iu.exec(line);
      const key = match?.[1].toLowerCase();
      if (!key || headers.has(key)) throw invalid();
      headers.set(key, match[2].trim());
    }
    const part = /^form-data\s*;\s*name="(challengeId|username|frames)"(?:\s*;\s*filename="([^"\r\n]+)")?$/u.exec(headers.get('content-disposition') ?? '');
    const dataStart = end + 4;
    const dataEnd = body.indexOf(divider, dataStart);
    if (!part || dataEnd < 0) throw invalid();
    const bytes = body.subarray(dataStart, dataEnd);
    const contentType = headers.get('content-type');
    if (part[1] === 'frames') {
      if (++count > 8 || bytes.length > MAX_FRAME) throw tooLarge();
      if (!part[2] || contentType?.toLowerCase() !== 'image/jpeg' || bytes.length < 3
        || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw invalid();
    } else {
      if (part[2] || (contentType && !/^text\/plain(?:;\s*charset=utf-8)?$/iu.test(contentType)) || bytes.length > 1024) throw invalid();
      let value;
      try { value = decode(bytes); } catch { throw invalid(); }
      if (part[1] === 'challengeId' && challengeId === undefined && CHALLENGE.test(value)) challengeId = value;
      else if (part[1] === 'username' && usernameRequired && username === undefined && userName(value)) username = value;
      else throw invalid();
    }
    const next = dataEnd + divider.length;
    const suffix = body.toString('ascii', next, next + 2);
    if (suffix === '--') {
      const tail = body.subarray(next + 2);
      if ((tail.length && !tail.equals(Buffer.from('\r\n'))) || !challengeId || (usernameRequired && !username) || count < 3) throw invalid();
      return { username };
    }
    if (suffix !== '\r\n') throw invalid();
    start = next + 2;
  }
  throw invalid();
}

async function readInput(req, route, collect) {
  if (req.headers['content-encoding'] !== undefined || (req.headersDistinct['content-type']?.length ?? 0) > 1) throw invalid();
  if (!route.input) {
    if (req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0') throw invalid();
    return {};
  }
  const type = req.headers['content-type'] ?? '';
  if (route.input === 'multipart') {
    if (!/^multipart\/form-data;/iu.test(type)) throw invalid();
    const body = await collect(req, MAX_REQUEST);
    return { body, type, ...readMultipart(body, type, route.kind === 'login') };
  }
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(type)) throw invalid();
  let value;
  const raw = await collect(req, 4096);
  try { value = JSON.parse(decode(raw)); } catch { throw invalid(); }
  let input = {};
  if (route.input === 'passwordLogin') {
    if (!validKeys(value, ['username', 'password']) || !userName(value.username) || !password(value.password)) throw invalid();
    input = { username: value.username, currentPassword: value.password };
  } else if (route.input === 'publicChallenge') {
    if (!validKeys(value, ['username']) || !userName(value.username)) throw invalid();
    input = { purpose: 'LOGIN' };
  } else if (route.input === 'reauth') {
    if (!validKeys(value, ['purpose', 'currentPassword', 'consentAccepted', 'consentVersion'])
      || !['ENROLL', 'UPDATE'].includes(value.purpose) || !password(value.currentPassword)
      || typeof value.consentAccepted !== 'boolean' || !version(value.consentVersion)) throw invalid();
    input = { purpose: value.purpose, currentPassword: value.currentPassword };
  } else if (!validKeys(value, ['currentPassword']) || !password(value.currentPassword)) throw invalid();
  else input = { currentPassword: value.currentPassword };
  return { body: Buffer.from(JSON.stringify(value)), type: JSON_TYPE, ...input };
}

export function validateBusinessIdentity(value) {
  if (!validKeys(value, ['secret', 'instanceId', 'pid']) || typeof value.secret !== 'string'
    || !CHALLENGE.test(value.secret) || typeof value.instanceId !== 'string'
    || !ID.test(value.instanceId) || !int(value.pid) || value.pid === 0) throw new Error('D4_INVALID_OPTIONS');
  const key = Buffer.from(value.secret, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== value.secret) throw new Error('D4_INVALID_OPTIONS');
  return { key, instanceId: value.instanceId, pid: value.pid };
}

function jsonRequest(target, agent, { path, method, headers, body, signal, limit, dispatch }) {
  return new Promise((resolve, reject) => {
    // No redirects or retries. Wait for the socket gate before committing any request headers/body.
    const outgoing = request({ ...target, path, method, agent, signal, headers }, (res) => {
      const socket = res.socket;
      res.on('error', reject);
      if (res.statusCode < 200 || (res.statusCode >= 300 && res.statusCode < 400) || res.statusCode > 599
        || res.headers['content-encoding'] !== undefined || !/^application\/json(?:\s*;|$)/iu.test(res.headers['content-type'] ?? '')) {
        res.destroy();
        reject(protocol());
        return;
      }
      let size = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          res.destroy();
          reject(protocol());
        } else chunks.push(chunk);
      });
      res.on('aborted', () => reject(protocol()));
      res.on('end', () => {
        try {
          if (!res.complete) throw protocol();
          const value = JSON.parse(decode(Buffer.concat(chunks, size)));
          if (!record(value)) throw protocol();
          resolve({ status: res.statusCode, value, socket });
        } catch { reject(protocol()); }
      });
    });
    outgoing.on('error', reject);
    const send = (socket) => {
      try {
        signal.throwIfAborted();
        dispatch?.(socket, outgoing.reusedSocket);
        outgoing.end(body);
      } catch (error) { outgoing.destroy(error); }
    };
    if (dispatch) outgoing.once('socket', send);
    else send();
  });
}

function requireSameSocket(verified, socket, reused) {
  if (!reused || socket !== verified || socket.destroyed || !socket.readable || !socket.writable) throw unverified();
}

async function proveInstance(target, agent, identity, cancelled, operationId = null, verified = null) {
  const nonce = randomBytes(32).toString('base64url');
  const headers = { Accept: JSON_TYPE, 'X-D1-Nonce': nonce };
  if (operationId !== null) headers['X-D1-Operation-Id'] = operationId;
  try {
    const { status, value, socket } = await jsonRequest(target, agent, {
      path: '/_d1/instance', method: 'GET', headers,
      signal: AbortSignal.any([cancelled, AbortSignal.timeout(PROOF_TIMEOUT_MS)]), limit: PROOF_LIMIT,
      ...(verified ? { dispatch: (socket, reused) => requireSameSocket(verified, socket, reused) } : {}),
    });
    const { instanceId, pid, address, port, profile, operationState, proof } = value;
    if (status !== 200 || !validKeys(value, ['instanceId', 'pid', 'address', 'port', 'profile', 'operationState', 'proof'])
      || instanceId !== identity.instanceId || pid !== identity.pid || address !== target.hostname || port !== target.port
      || profile !== 'ISOLATED_H2' || (operationId === null ? operationState !== 'NONE' : !['UNKNOWN', 'IN_FLIGHT', 'FINISHED'].includes(operationState))
      || typeof proof !== 'string' || !/^[a-f0-9]{64}$/u.test(proof)
      || socket?.remoteAddress !== target.hostname || socket.remotePort !== target.port) throw unverified();
    const expected = createHmac('sha256', identity.key).update(
      ['D1-HARNESS-V1', nonce, instanceId, pid, address, port, profile, operationId ?? '-', operationState].join('\n'),
    ).digest();
    if (!timingSafeEqual(expected, Buffer.from(proof, 'hex'))) throw unverified();
    return { socket, operationState };
  } catch { throw unverified(); }
}

async function operationFinished(target, identity, cancelled, operationId) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const { socket } = await proveInstance(target, agent, identity, cancelled);
    await new Promise((resolve) => setImmediate(resolve));
    return (await proveInstance(target, agent, identity, cancelled, operationId, socket)).operationState === 'FINISHED';
  } finally { agent.destroy(); }
}

async function forward(target, identity, route, input, authorization, run, beforeDispatch) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([timeout, run.cancel.signal]);
  const headers = { Accept: JSON_TYPE };
  if (input.body) {
    headers['Content-Type'] = input.type;
    headers['Content-Length'] = input.body.length;
  } else if (route.method === 'POST') headers['Content-Length'] = 0;
  if (authorization !== undefined) headers.Authorization = 'Bearer ' + authorization;
  if (run.id !== null) headers['X-D1-Operation-Id'] = run.id;
  try {
    const { socket: verified } = await proveInstance(target, agent, identity, signal);
    // The Agent returns the previous socket after the proof response's end listeners.
    await new Promise((resolve) => setImmediate(resolve));
    const { status, value } = await jsonRequest(target, agent, {
      path: route.path, method: route.method, headers, body: input.body, signal, limit: MAX_RESPONSE,
      dispatch(socket, reused) {
        requireSameSocket(verified, socket, reused);
        beforeDispatch();
        run.phase = 'DISPATCHED';
      },
    });
    if (!int(value.code) || !int(value.timestamp) || typeof value.message !== 'string') throw protocol();
    return [status, value];
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    if (run.phase === 'NOT_SENT') throw unverified();
    if (timeout.aborted) throw new BusinessError(504, 'BUSINESS_UPSTREAM_TIMEOUT');
    throw new BusinessError(502, 'BUSINESS_UPSTREAM_UNAVAILABLE');
  } finally { agent.destroy(); }
}

function safeEnvelope(value, status, data, errorCode = null) {
  return { code: value.code, message: status < 300 ? 'ok' : (errorCode ?? 'BUSINESS_REQUEST_REJECTED'),
    data, timestamp: value.timestamp, errorCode };
}

export function createBusinessProxy(target, profile, identity) {
  // A page may be replaced, but its old tokens must never be inherited by the new page.
  let slot = null;
  let pending = null;
  // Quarantine belongs to the upstream instance, not the page or A/B/C session.
  let unresolved = null;
  const recoveryHistory = [];
  const recoveryEvent = (run, status) => Object.freeze({ status, path: run.name, step: run.step, at: new Date().toISOString() });
  const logRecovery = (event) => {
    recoveryHistory.push(event);
    if (recoveryHistory.length > HISTORY_LIMIT) recoveryHistory.shift();
  };
  const quarantine = (run) => {
    if (!run?.id || run.phase !== 'DISPATCHED') return;
    run.phase = 'RESULT_UNKNOWN';
    const event = recoveryEvent(run, 'UNKNOWN');
    unresolved = { id: run.id, event };
    logRecovery(event);
  };
  const clearCredentials = () => {
    if (slot) {
      slot.activeJwt = null;
      slot.lastRevokedJwt = null;
      slot.user = null;
      slot.faceStatus = null;
    }
  };
  const invalidate = () => {
    clearCredentials();
    quarantine(pending);
    pending?.cancel.abort();
  };
  const clear = () => { invalidate(); slot = null; };
  const claim = (page) => {
    if (slot?.page === page) return;
    clear();
    slot = { page, activeJwt: null, lastRevokedJwt: null, user: null, faceStatus: null, steps: [] };
  };
  const view = (state) => ({
    profile, auth: { activeJwtStored: Boolean(state.activeJwt), revokedJwtStored: Boolean(state.lastRevokedJwt), user: state.user },
    faceStatus: state.faceStatus, steps: state.steps.slice(), busy: pending !== null,
    recovery: unresolved?.event ?? null, recoveryHistory: recoveryHistory.slice(),
  });
  const remember = (state, step, route, status, code, errorCode, delivery, facts = undefined) => {
    if (slot !== state || !step) return;
    state.steps.push({ step, route, httpStatus: status, code, errorCode, delivery, ...(facts === undefined ? {} : { facts }) });
    if (state.steps.length > HISTORY_LIMIT) state.steps.shift();
  };
  return {
    clear, claim, invalidate,
    ownsPage: (page) => slot?.page === page,
    get busy() { return pending !== null; },
    get unconfirmedOperation() { return unresolved?.event ?? null; },
    async handle({ req, res, path, page, collect, assertAuthority, onMultipleFaces }) {
      const name = path.slice(BUSINESS_PREFIX.length);
      const route = routes.get(name);
      const controls = { state: 'GET', 'session/reset': 'POST', 'session/recover': 'POST', export: 'GET' };
      if ((!route && (!Object.hasOwn(controls, name) || controls[name] !== req.method))
        || (route && route.method !== req.method)) return [404, { publicErrorCode: 'NOT_FOUND' }];
      let state;
      let step;
      let run;
      let onClose;
      try {
        assertAuthority(Boolean(route?.input === 'multipart'));
        claim(page);
        state = slot;
        const stepHeader = req.headers['x-business-step'];
        const rawMode = req.headers['x-business-auth-mode'];
        if (req.headers.authorization !== undefined || req.headers['x-d1-nonce'] !== undefined || req.headers['x-d1-operation-id'] !== undefined
          || (rawMode !== undefined && (route?.auth !== 'probe' || !AUTH_MODES.includes(rawMode)))
          || (stepHeader !== undefined && !route?.steps?.some((candidate) => stepHeader === 'D-' + String(candidate).padStart(2, '0')))) throw invalid();
        if (!route) {
          await readInput(req, {}, collect);
          assertAuthority();
          if (name === 'session/reset') {
            if (pending) throw new BusinessError(409, 'BUSINESS_REQUEST_IN_FLIGHT');
            if (unresolved) throw new BusinessError(409, 'BUSINESS_RESULT_UNKNOWN');
            clear();
            claim(page);
            state = slot;
          }
          if (name === 'session/recover') {
            if (pending) throw new BusinessError(409, 'BUSINESS_REQUEST_IN_FLIGHT');
            if (unresolved) {
              const recovering = unresolved;
              pending = run = { cancel: new AbortController(), id: null, phase: 'NOT_SENT' };
              onClose = () => { if (!res.writableEnded) run.cancel.abort(); };
              res.once('close', onClose);
              const finished = await operationFinished(target, identity, run.cancel.signal, recovering.id);
              assertAuthority();
              if (slot !== state || run.cancel.signal.aborted || unresolved !== recovering) throw new BusinessError(409, 'BUSINESS_PAGE_CHANGED');
              if (!finished) throw new BusinessError(409, 'BUSINESS_RESULT_STILL_UNCONFIRMED');
              // FINISHED proves that no later commit is pending; it does not recover success or failure.
              logRecovery(recoveryEvent({ name: recovering.event.path, step: recovering.event.step }, 'UPSTREAM_FINISHED'));
              clearCredentials();
              unresolved = null;
              pending = null;
            }
          }
          if (name === 'export') {
            // Do not include page IDs, usernames, challenge IDs, response bodies or template identifiers in the export.
            return [200, { profile, evidenceLevel: 'E1', countsTowardFormalCp: false, steps: state.steps.slice(),
              recovery: unresolved?.event ?? null, recoveryHistory: recoveryHistory.slice() }];
          }
          return [200, view(state)];
        }
        step = stepHeader ?? (route.steps ? 'D-' + String(route.steps[0]).padStart(2, '0') : null);
        if (pending) throw new BusinessError(409, 'BUSINESS_REQUEST_IN_FLIGHT');
        if (unresolved && route.method === 'POST') throw new BusinessError(409, 'BUSINESS_RESULT_UNKNOWN');
        pending = run = { id: route.method === 'POST' ? randomUUID() : null, cancel: new AbortController(),
          phase: 'NOT_SENT', name, step };
        onClose = () => {
          if (!res.writableEnded) { quarantine(run); run.cancel.abort(); }
        };
        res.once('close', onClose);
        const input = await readInput(req, route, collect);
        const checkDispatchAuthority = () => {
          assertAuthority(Boolean(route.input === 'multipart'));
          if (slot !== state || run.cancel.signal.aborted) throw new BusinessError(409, 'BUSINESS_PAGE_CHANGED');
        };
        checkDispatchAuthority();
        const mode = rawMode ?? 'ACTIVE';
        let authorization;
        if (route.auth && mode === 'ACTIVE') authorization = state.activeJwt ?? undefined;
        if (mode === 'INVALID') authorization = 'intentionally-invalid';
        if (mode === 'REVOKED') {
          if (state.lastRevokedJwt === null) throw new BusinessError(409, 'BUSINESS_REVOKED_TOKEN_NOT_AVAILABLE');
          authorization = state.lastRevokedJwt;
        }
        const [status, value] = await forward(target, identity, route, input, authorization, run, checkDispatchAuthority);
        checkDispatchAuthority();
        if (run.id && status >= 500) throw protocol(); // A server error does not certify rollback.
        if (status >= 400) {
          if (value.code !== status) throw protocol();
          const errorCode = FACE_ERRORS.get(value.data?.errorCode) === status ? value.data.errorCode : null;
          const seconds = value.data?.retryAfterSeconds;
          const data = errorCode ? { errorCode, ...(int(seconds) && seconds <= 86400 ? { retryAfterSeconds: seconds } : {}) } : null;
          if (mode === 'REVOKED' && status === 401) state.lastRevokedJwt = null;
          run.phase = 'RESULT_CONFIRMED';
          remember(state, step, name, status, value.code, errorCode, run.phase,
            route.auth === 'probe' ? { authMode: mode } : undefined);
          if (errorCode === 'MULTI_FACE' && route.input === 'multipart') await onMultipleFaces();
          return [status, safeEnvelope(value, status, data, errorCode)];
        }
        if (status !== 200 || value.code !== 200) throw protocol();
        let data = null;
        if (route.kind === 'login') {
          const { token, tokenType, expiresIn, user } = value.data ?? {};
          if (typeof token !== 'string' || !JWT.test(token) || tokenType !== 'Bearer'
            || !int(expiresIn) || expiresIn === 0) throw protocol();
          const who = projectUser(user, input.username, input.currentPassword);
          state.faceStatus = state.user?.username === who.username ? state.faceStatus : null;
          state.user = who;
          state.activeJwt = token;
          data = { token: '[REDACTED_IN_BRIDGE]', tokenStoredInBridge: true, tokenType, expiresIn, user: who };
        } else if (route.kind === 'logout') {
          if (!authorization) throw protocol();
          state.lastRevokedJwt = state.activeJwt;
          state.activeJwt = null;
          state.user = null;
          state.faceStatus = null;
        } else if (route.kind === 'user') {
          data = projectUser(value.data, state.user?.username);
        } else if (route.kind === 'faceStatus') {
          data = projectFaceStatus(value.data);
          state.faceStatus = data;
        } else if (route.kind === 'challenge') {
          data = projectChallenge(value.data, input.purpose, value.timestamp);
        } else if (route.kind === 'health') {
          data = projectHealth(value.data);
        }
        const facts = route.kind === 'login' ? { tokenStoredInBridge: true }
          : route.kind === 'logout' ? { jwtRevoked: true }
            : route.kind === 'faceStatus' ? { templateStatus: data.status, canEnroll: data.canEnroll,
              canUpdate: data.canUpdate, canRevoke: data.canRevoke }
              : route.kind === 'challenge' ? { purpose: data.purpose, action: data.action }
                : route.auth === 'probe' ? { authMode: mode } : undefined;
        run.phase = 'RESULT_CONFIRMED';
        remember(state, step, name, status, value.code, null, run.phase, facts);
        return [status, safeEnvelope(value, status, data)];
      } catch (error) {
        quarantine(run);
        if (run?.phase === 'RESULT_UNKNOWN') error = new BusinessError(502, 'BUSINESS_RESULT_UNKNOWN');
        if (!(error instanceof BusinessError)) throw error;
        const delivery = run?.phase === 'DISPATCHED' ? 'RESULT_UNKNOWN' : run?.phase ?? 'NOT_SENT';
        remember(state, step, name, error.status, null, error.message, delivery);
        return [error.status, { code: error.status, message: error.message, data: null, errorCode: error.message,
          publicErrorCode: error.message }];
      } finally {
        if (onClose) res.off('close', onClose);
        if (run && pending === run) pending = null;
      }
    },
  };
}
