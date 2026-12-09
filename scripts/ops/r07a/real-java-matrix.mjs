/** R07-A2 HTTPS business assertions for the existing D2 MySQL fixture and official CPU inference. */
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const AUTH = '/api/auth/';
const SELF = '/api/me/face/';
const FACE = `${AUTH}face/`;
const FRAME_LIMIT = 204_800;
const BODY_LIMIT = 3_145_728;
const PERSONS = '/api/persons?page=0&size=1';
const APPROVALS = '/api/approvals/pending';
const CAPTURE_VARIANTS = [[3, 'length'], [6, 'chunked'], [8, 'slow']];

function requireThat(condition, code) {
  if (!condition) throw Object.assign(new Error(`R07A2_MATRIX_${code}`), { code: `R07A2_MATRIX_${code}` });
}

function jpegSegment(marker, payload) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

// Baseline grayscale JPEG. Each 8×8 block is constant, so only the DC difference and AC end-of-block
// symbols are needed. This makes distinct moving geometric patterns without dependencies or image files.
function geometricJpeg(index, canary) {
  const stream = [];
  let pending = 0;
  let bits = 0;
  const writeBits = (value, count) => {
    for (let i = count - 1; i >= 0; i--) {
      pending = (pending << 1) | ((value >> i) & 1);
      if (++bits === 8) {
        stream.push(pending);
        if (pending === 0xff) stream.push(0);
        pending = 0;
        bits = 0;
      }
    }
  };
  let previous = 0;
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 40; x++) {
      const square = x >= 3 + index && x < 16 + index && y >= 5 && y < 14;
      const triangle = x + y >= 44 - index && y >= 19;
      const bar = x >= 27 && x < 33 && y > 2 && y < 10 + index;
      const dc = (square ? 171 : triangle ? 100 : bar ? 216 : 36) - 128;
      const delta = dc - previous;
      previous = dc;
      const size = delta === 0 ? 0 : Math.floor(Math.log2(Math.abs(delta))) + 1;
      writeBits(size, 4); // Canonical four-bit DC codes 0–11.
      if (size) writeBits(delta < 0 ? (1 << size) - 1 + delta : delta, size);
      writeBits(0, 1); // Canonical one-bit AC end-of-block code.
    }
  }
  if (bits) writeBits((1 << (8 - bits)) - 1, 8 - bits);
  const dc = Buffer.from([0, 0, 0, 0, 12, ...Array(12).fill(0), ...Array.from({ length: 12 }, (_, i) => i)]);
  const ac = Buffer.from([0x10, 1, ...Array(15).fill(0), 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xfe, Buffer.from(canary, 'ascii')),
    jpegSegment(0xdb, Buffer.from([0, ...Array(64).fill(8)])),
    jpegSegment(0xc0, Buffer.from([8, 0, 240, 1, 64, 1, 1, 0x11, 0])),
    jpegSegment(0xc4, Buffer.concat([dc, ac])),
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from(stream), Buffer.from([0xff, 0xd9]),
  ]);
}

function multipart(parts) {
  const boundary = `r07a2-${randomUUID()}`;
  const buffers = [];
  for (const { name, value, filename } of parts) {
    buffers.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${
      filename ? `; filename="${filename}"\r\nContent-Type: image/jpeg` : ''}\r\n\r\n`),
    Buffer.isBuffer(value) ? value : Buffer.from(value), Buffer.from('\r\n'));
  }
  buffers.push(Buffer.from(`--${boundary}--\r\n`));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(buffers) };
}

export async function runRealJavaMatrix(ctx) {
  const { secrets, observe, timing, tunnel, proveFinished, reconcile, record, markSecret } = ctx;
  const { viewerUsername, viewerPassword, adminUsername, adminPassword, wrongPassword } = secrets;
  requireThat([viewerUsername, viewerPassword, adminUsername, adminPassword, wrongPassword]
    .every((value) => typeof value === 'string' && value.length > 0)
    && viewerUsername !== adminUsername && wrongPassword !== viewerPassword && wrongPassword !== adminPassword,
  'CREDENTIAL_INPUT');
  const header = (reply, name) => reply?.headers?.[name] ?? '';
  const seenChallenges = new Set();
  let templateBaseline;
  let consentVersion;
  let reauthWindowStarted;

  async function call(label, path, { group = 'normal', step, method = 'GET', jwt, json, form, transport = 'length',
    allowUnknown = false } = {}) {
    const headers = {};
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    const body = form?.body ?? (json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
    if (body) {
      headers['content-type'] = form?.contentType ?? 'application/json';
      if (transport === 'length') headers['content-length'] = String(body.length);
    }
    const reply = await ctx.request({ label, group, step, method, path, headers, body, transport, allowUnknown });
    if (path.startsWith(SELF) || path.startsWith(FACE)) {
      requireThat(header(reply, 'cache-control') === 'no-store', `${label}_CACHE_CONTROL`);
    }
    return reply;
  }

  function envelope(reply, label, status = 200, errorCode) {
    requireThat(reply?.status === status, `${label}_HTTP_EXPECTED_${status}_ACTUAL_${Number(reply?.status) || 0}`);
    requireThat(/^application\/json(?:;|$)/iu.test(header(reply, 'content-type')) && reply.json?.code === status,
      `${label}_JSON_CODE_EXPECTED_${status}`);
    const data = reply.json.data;
    if (errorCode) requireThat(data?.errorCode === errorCode, `${label}_ERROR_EXPECTED_${errorCode}`);
    if (status >= 400) {
      requireThat(!Object.hasOwn(reply.json, 'token') && !(data && Object.hasOwn(data, 'token')), `${label}_TOKEN_ON_FAILURE`);
    }
    return data;
  }

  async function signedCount() {
    const count = (await timing())?.sampleCount;
    requireThat(Number.isSafeInteger(count) && count >= 0, 'SIGNED_TIMING_COUNT');
    return count;
  }

  async function delta(before, expected, label) {
    requireThat(await signedCount() === before + expected, `${label}_INFERENCE_COUNT_DELTA_${expected}`);
  }

  async function login(label, username, password, step = 'D-01') {
    const data = envelope(await call(label, `${AUTH}login`, { step, method: 'POST', json: { username, password } }), label);
    requireThat(data?.user?.username === username && data.tokenType === 'Bearer' && data.expiresIn > 0
      && data.user.roleCode === (username === adminUsername ? 'SYSTEM_ADMIN' : 'QUERY_VIEWER')
      && typeof data.token === 'string' && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(data.token),
    `${label}_LOGIN_VO`);
    markSecret(data.token);
    return data.token;
  }

  function viewerStatus(data, label) {
    requireThat(data?.status === 'REVOKED' && data.templateVersion === null && data.roleRestricted === false
      && data.canEnroll === true && data.canUpdate === false && data.canRevoke === false
      && data.faceServiceAvailable === true && Number.isSafeInteger(data.revokedAt), `${label}_REVOKED_STATUS`);
  }

  async function checkTemplate(label, challengeId, challengeStatus) {
    const result = await observe(challengeId ? { challengeId } : {});
    requireThat(isDeepStrictEqual(result?.template, templateBaseline), `${label}_TEMPLATE_CHANGED`);
    if (challengeStatus) requireThat(result.challengeStatus === challengeStatus, `${label}_CHALLENGE_${challengeStatus}`);
    return result;
  }

  function challenge(data, purpose, label) {
    const policy = data?.capturePolicy;
    const now = Date.now();
    requireThat(data?.purpose === purpose && typeof data.challengeId === 'string'
      && /^[A-Za-z0-9_-]{43}$/u.test(data.challengeId) && !seenChallenges.has(data.challengeId)
      && ['TURN_LEFT', 'TURN_RIGHT'].includes(data.action) && data.expiresIn === 120
      && Number.isSafeInteger(data.expiresAt) && data.expiresAt > now && data.expiresAt <= now + 125_000
      && policy?.targetFrames === 6 && policy.captureIntervalMs === 500 && policy.maxFrames === 8
      && policy.maxWidth === 640 && policy.maxHeight === 480 && policy.maxFrameBytes === FRAME_LIMIT
      && policy.maxRequestBytes === BODY_LIMIT, `${label}_CHALLENGE_CONTRACT`);
    markSecret(data.challengeId);
    seenChallenges.add(data.challengeId);
    return data;
  }

  async function reauth(label, jwt, password, purpose, status = 200, errorCode) {
    const step = purpose === 'UPDATE' ? 'D-06' : 'D-03';
    const data = envelope(await call(label, `${SELF}reauth`, { step, method: 'POST', jwt, json: {
      currentPassword: password, purpose, consentAccepted: true, consentVersion,
    } }), label, status, errorCode);
    return status === 200 ? challenge(data, purpose, label) : data;
  }

  function captureForm(capture, count, { username, duplicate = false, summary = false, frameBytes, totalBytes } = {}) {
    const frames = Array.from({ length: count }, (_, i) => {
      const canary = `R07A2_GEOMETRY_${randomBytes(16).toString('hex')}`;
      markSecret(canary);
      const image = geometricJpeg(i, canary);
      markSecret(image);
      return { name: 'frames', filename: `geometry-${i}.jpg`, value: image };
    });
    const parts = [...frames];
    parts.splice(1, 0, { name: 'challengeId', value: capture.challengeId });
    if (username !== undefined) parts.splice(3, 0, { name: 'username', value: username });
    if (duplicate) parts.push({ name: 'challengeId', value: capture.challengeId });
    if (summary) parts.push({ name: 'clientSummary', value: '{}' });
    if (frameBytes) {
      const image = frames[1].value;
      frames[1].value = Buffer.concat([image, Buffer.alloc(frameBytes - image.length, 0x58)]);
    }
    if (totalBytes) {
      const overhead = multipart(parts).body.length;
      frames[1].value = Buffer.concat([frames[1].value, Buffer.alloc(totalBytes - overhead, 0x58)]);
    }
    const form = multipart(parts);
    requireThat(totalBytes ? form.body.length === totalBytes : form.body.length < BODY_LIMIT, 'TEST_MULTIPART_SIZE');
    return form;
  }

  async function upload(label, path, capture, { jwt, count = 3, transport = 'length', status, errorCode,
    group = 'early-reject', allowUnknown = false, form, ...formOptions } = {}) {
    const step = path === `${SELF}enroll` ? 'D-04' : path === `${SELF}template/update` ? 'D-06' : 'D-08';
    const reply = await call(label, path, { method: 'POST', step, jwt, transport, group, allowUnknown,
      form: form ?? captureForm(capture, count, formOptions) });
    if (status) envelope(reply, label, status, errorCode);
    return reply;
  }

  async function statusOf(label, jwt, step = 'D-02') {
    return envelope(await call(label, `${SELF}status`, { step, jwt }), label);
  }

  async function me(label, jwt, status = 200, username = viewerUsername) {
    const data = envelope(await call(label, `${AUTH}me`, { step: status === 200 ? 'D-09' : 'D-14', jwt }), label, status);
    if (status === 200) requireThat(data?.username === username, `${label}_USER`);
  }

  async function revoke(label, jwt, password, status, errorCode) {
    return envelope(await call(label, `${SELF}revoke`, { step: 'D-11', method: 'POST', jwt,
      json: { currentPassword: password } }), label, status, errorCode);
  }

  async function logout(label, jwt) {
    const before = (await observe()).revocations;
    requireThat(Number.isSafeInteger(before) && before >= 0, `${label}_REVOCATION_BASELINE`);
    envelope(await call(label, `${AUTH}logout`, { step: 'D-13', method: 'POST', jwt }), label);
    requireThat((await observe()).revocations === before + 1, `${label}_DURABLE_REVOCATION_DELTA`);
    await me(`${label}_OLD_ME`, jwt, 401);
    envelope(await call(`${label}_OLD_STATUS`, `${SELF}status`, { step: 'D-14', jwt }), `${label}_OLD_STATUS`, 401);
    envelope(await call(`${label}_OLD_PERSONS`, PERSONS, { step: 'D-14', jwt }), `${label}_OLD_PERSONS`, 401);
  }

  const timingStart = await signedCount();
  const initial = await observe();
  requireThat(initial?.template?.length === 1 && initial.template[0].status === 'REVOKED'
    && initial.template[0].payloadAllNull === true && initial.template[0].revokedAt != null
    && Number.isSafeInteger(initial.template[0].rowVersion), 'EXISTING_D2_REVOKED_FIXTURE');
  templateBaseline = structuredClone(initial.template);

  const viewerJwt = await login('VIEWER_LOGIN', viewerUsername, viewerPassword);
  const viewer = await statusOf('FAPI01_VIEWER', viewerJwt);
  viewerStatus(viewer, 'FAPI01_VIEWER');
  requireThat(viewer.consent?.version === 'face-consent-v0.2' && typeof viewer.consent?.text === 'string'
    && viewer.consent.text.length > 0, 'FAPI01_CONSENT');
  consentVersion = viewer.consent.version;
  const adminJwt = await login('ADMIN_LOGIN', adminUsername, adminPassword);
  const admin = await statusOf('FAPI01_ADMIN', adminJwt);
  requireThat(admin?.roleRestricted === true && admin.canEnroll === false && admin.canUpdate === false, 'FAPI01_ADMIN_RESTRICTED');
  await reauth('FAPI02_ADMIN_ENROLL', adminJwt, adminPassword, 'ENROLL', 403, 'FACE_FORBIDDEN');
  await reauth('FAPI02_ADMIN_UPDATE', adminJwt, adminPassword, 'UPDATE', 403, 'FACE_FORBIDDEN');
  reauthWindowStarted = performance.now();
  await reauth('FAPI02_WRONG_PASSWORD', viewerJwt, wrongPassword, 'ENROLL', 422, 'REAUTH_FAILED');
  await me('WRONG_PASSWORD_OLD_JWT', viewerJwt);
  await delta(timingStart, 0, 'FAPI01_02');
  await record('FAPI01_02', { viewer: 'REVOKED', adminRestricted: true, adminReauth: [403, 403], badPassword: 422, oldJwt: 200 });

  let consumedEnroll;
  for (const [count, transport] of CAPTURE_VARIANTS) {
    const capture = await reauth(`FAPI02_ENROLL_${count}`, viewerJwt, viewerPassword, 'ENROLL');
    await checkTemplate(`FAPI02_ENROLL_${count}`, capture.challengeId, 'ISSUED');
    if (!consumedEnroll) {
      const before = await signedCount();
      await upload('JAVA_FRAME_413', `${SELF}enroll`, capture, { jwt: viewerJwt, frameBytes: FRAME_LIMIT + 1,
        status: 413, errorCode: 'PAYLOAD_TOO_LARGE' });
      await checkTemplate('JAVA_FRAME_413', capture.challengeId, 'ISSUED');
      const edge = await upload('EDGE_BODY_413', `${SELF}enroll`, capture, { jwt: viewerJwt, totalBytes: BODY_LIMIT + 1 });
      requireThat(edge.status === 413 && /^text\/html(?:;|$)/iu.test(header(edge, 'content-type'))
        && edge.json == null && /^[a-f0-9]{32}$/u.test(header(edge, 'x-trace-id')), 'EDGE_BODY_413_HTML_TRACE');
      await checkTemplate('EDGE_BODY_413', capture.challengeId, 'ISSUED');
      await upload('DUPLICATE_CHALLENGE_400', `${SELF}enroll`, capture, { jwt: viewerJwt, duplicate: true,
        status: 400, errorCode: 'INVALID_REQUEST' });
      await upload('CLIENT_SUMMARY_400', `${SELF}enroll`, capture, { jwt: viewerJwt, summary: true,
        status: 400, errorCode: 'INVALID_REQUEST' });
      await checkTemplate('JAVA_MULTIPART_REJECTS', capture.challengeId, 'ISSUED');
      await delta(before, 0, 'INGRESS_AND_JAVA_REJECTS');
      await record('UPLOAD_SIZE_AND_FIELDS', { java413: FRAME_LIMIT + 1, edge413: BODY_LIMIT + 1, edgeType: 'HTML',
        invalidFields: [400, 400], inferenceDelta: 0 });
    }
    const form = captureForm(capture, count);
    const before = await signedCount();
    await upload(`FAPI03_NO_FACE_${count}`, `${SELF}enroll`, capture, { jwt: viewerJwt, form, transport,
      status: 422, errorCode: 'NO_FACE', group: 'model-no-face' });
    await checkTemplate(`FAPI03_NO_FACE_${count}`, capture.challengeId, 'CONSUMED');
    await delta(before, 1, `FAPI03_NO_FACE_${count}`);
    await upload(`FAPI03_REPLAY_${count}`, `${SELF}enroll`, capture, { jwt: viewerJwt, form, transport,
      status: 409, errorCode: 'CHALLENGE_INVALID' });
    await checkTemplate(`FAPI03_REPLAY_${count}`, capture.challengeId, 'CONSUMED');
    await delta(before + 1, 0, `FAPI03_REPLAY_${count}`);
    consumedEnroll = capture;
  }
  await record('FAPI03', { frameCounts: [3, 6, 8], transport: ['length', 'chunked', 'slow'], frameWidth: 320, frameHeight: 240,
    status: 422, errorCode: 'NO_FACE', consumed: 3, replay: 409, replayInferenceDelta: 0, templateUnchanged: true });

  const lifecycleBefore = await signedCount();
  await reauth('FAPI02_UPDATE_WITHOUT_ACTIVE', viewerJwt, viewerPassword, 'UPDATE', 409, 'TEMPLATE_CONFLICT');
  await upload('FAPI04_CONSUMED_INVALID', `${SELF}template/update`, consumedEnroll, { jwt: viewerJwt,
    status: 409, errorCode: 'CHALLENGE_INVALID' });
  await checkTemplate('FAPI04_CONSUMED_INVALID', consumedEnroll.challengeId, 'CONSUMED');
  await revoke('FAPI05_WRONG_PASSWORD', viewerJwt, wrongPassword, 422, 'REAUTH_FAILED');
  await checkTemplate('FAPI05_WRONG_PASSWORD');
  viewerStatus(await revoke('FAPI05_IDEMPOTENT', viewerJwt, viewerPassword, 200), 'FAPI05_IDEMPOTENT');
  await checkTemplate('FAPI05_IDEMPOTENT');
  await delta(lifecycleBefore, 0, 'FAPI04_05');
  await record('FAPI04_05', { updateReauth: '409 TEMPLATE_CONFLICT', consumedEnrollChallengeOnUpdate: '409 CHALLENGE_INVALID',
    activeTemplateUpdate: 'NOT_RUN', wrongPasswordRevoke: 422, idempotentRevoke: 200, inferenceDelta: 0, templateUnchanged: true });

  let publicCapture;
  let publicForm;
  const revocationsBeforePublic = (await observe()).revocations;
  for (const [count, transport] of CAPTURE_VARIANTS) {
    const label = `FAPI06_PUBLIC_${count}`;
    const response = await call(label, `${FACE}challenge`, { method: 'POST', step: 'D-07',
      json: { username: viewerUsername } });
    publicCapture = challenge(envelope(response, label), 'LOGIN', label);
    await checkTemplate(label, publicCapture.challengeId, 'ISSUED');
    publicForm = captureForm(publicCapture, count, { username: viewerUsername });
    const before = await signedCount();
    await upload(`FAPI07_NO_FACE_${count}`, `${FACE}login`, publicCapture, { form: publicForm, transport,
      status: 422, errorCode: 'NO_FACE', group: 'model-no-face' });
    await checkTemplate(`FAPI07_NO_FACE_${count}`, publicCapture.challengeId, 'CONSUMED');
    await delta(before, 1, `FAPI07_NO_FACE_${count}`);
    await me(`FAPI07_OLD_JWT_${count}`, viewerJwt);
  }
  const publicBeforeReplay = await signedCount();
  await upload('FAPI07_REPLAY', `${FACE}login`, publicCapture, { form: publicForm, transport: 'slow',
    status: 409, errorCode: 'CHALLENGE_INVALID' });
  await checkTemplate('FAPI07_REPLAY', publicCapture.challengeId, 'CONSUMED');
  await delta(publicBeforeReplay, 0, 'FAPI07_REPLAY');
  requireThat((await observe()).revocations === revocationsBeforePublic, 'FAPI07_EXISTING_REVOCATIONS_UNCHANGED');
  await record('FAPI06_07', { publicChallenge: 200, frameCounts: [3, 6, 8], status: 422, errorCode: 'NO_FACE',
    consumed: 3, faceJwt: false, originalJwt: 200, replay: 409, replayInferenceDelta: 0,
    postVisionAccountRejection: 'NOT_RUN' });

  const boundaryBefore = await signedCount();
  for (const [label, path, method] of [
    ['ROUTE_CASE', '/api/auth/Face/login'], ['ROUTE_TRAILING_SLASH', `${FACE}challenge/`],
    ['ROUTE_CHILD', `${SELF}enroll/extra`],
    ['ROUTE_PATH_PARAMETER', `${FACE}login;test`], ['ROUTE_UNKNOWN', `${FACE}unknown`],
    ['PRIVATE_INFERENCE', '/internal/v1/face/analyze', 'POST'], ['PRIVATE_HEALTH', '/internal/v1/health'],
    ['PRIVATE_READINESS', '/internal/v1/ready'], ['PRIVATE_DIAG', '/diag/v1/health'], ['PRIVATE_ACTUATOR', '/actuator/health'],
    ['PRIVATE_HARNESS_PROOF', '/_d1/instance'], ['PRIVATE_HARNESS_TIMING', '/_d2/timing-summary'],
  ]) {
    const reply = await call(label, path, { group: 'early-reject', method });
    requireThat(reply.status === 404, `${label}_EDGE_404`);
  }
  for (const [label, path, method, allow, step] of [
    ['METHOD_PUBLIC_CHALLENGE', `${FACE}challenge`, 'GET', 'POST', 'D-07'],
    ['METHOD_PUBLIC_LOGIN', `${FACE}login`, 'GET', 'POST', 'D-08'],
    ['METHOD_LEGACY_UPDATE', `${SELF}template/update`, 'PUT', 'POST', 'D-06'],
    ['METHOD_SELF_STATUS', `${SELF}status`, 'POST', 'GET, HEAD', 'D-02'],
  ]) {
    const reply = await call(label, path, { method, step, group: 'early-reject' });
    requireThat(reply.status === 405 && header(reply, 'allow') === allow, `${label}_EDGE_405_ALLOW`);
  }
  for (const [label, path, method, step] of [
    ['ANONYMOUS_STATUS', `${SELF}status`, 'GET', 'D-02'],
    ['ANONYMOUS_REAUTH', `${SELF}reauth`, 'POST', 'D-03'], ['ANONYMOUS_ENROLL', `${SELF}enroll`, 'POST', 'D-04'],
    ['ANONYMOUS_UPDATE', `${SELF}template/update`, 'POST', 'D-06'], ['ANONYMOUS_REVOKE', `${SELF}revoke`, 'POST', 'D-11'],
  ]) {
    envelope(await call(label, path, { method, step, group: 'early-reject' }), label, 401);
  }
  await me('ANONYMOUS_AUTH_ME', undefined, 401);
  await delta(boundaryBefore, 0, 'BOUNDARIES');
  await record('ROUTE_METHOD_PRIVATE_BOUNDARIES', { variantsAndPrivate: 404, unsupportedMethods: 405,
    anonymousSelf: 401, anonymousAuthMe: 401, inferenceDelta: 0 });

  await me('RBAC_VIEWER_ME', viewerJwt);
  envelope(await call('RBAC_VIEWER_PERSONS', PERSONS, { jwt: viewerJwt, step: 'D-10' }), 'RBAC_VIEWER_PERSONS');
  envelope(await call('RBAC_VIEWER_APPROVALS', APPROVALS, { jwt: viewerJwt, step: 'D-10' }), 'RBAC_VIEWER_APPROVALS', 403);
  envelope(await call('RBAC_ANONYMOUS_PERSONS', PERSONS, { step: 'D-10' }), 'RBAC_ANONYMOUS_PERSONS', 401);
  const fallbackJwt = await login('PASSWORD_FALLBACK', viewerUsername, viewerPassword, 'D-13');
  await logout('PASSWORD_LOGOUT', fallbackJwt);
  await logout('ADMIN_LOGOUT', adminJwt);
  await me('VIEWER_STILL_ACTIVE', viewerJwt);
  await record('PASSWORD_RBAC_REVOCATION', { rbac: [200, 403, 401], fallback: 200, logout: 200,
    durableRevocationPerLogout: 1, loggedOutJwt: [401, 401, 401] });

  // The frozen same-user REAUTH bucket has five reservations per 60 s, including failures.
  // Wait for natural expiry before a sixth attempt; do not change key, user, policy, clock or table.
  for (;;) {
    const remaining = Math.ceil(62_000 - (performance.now() - reauthWindowStarted));
    if (remaining <= 0) break;
    await delay(Math.min(remaining, 5_000));
  }
  requireThat(await signedCount() === timingStart + 6, 'NORMAL_TOTAL_INFERENCE_COUNT');
  const outage = await reauth('TUNNEL_OUTAGE_REAUTH', viewerJwt, viewerPassword, 'ENROLL');
  await checkTemplate('TUNNEL_OUTAGE_REAUTH', outage.challengeId, 'ISSUED');
  const outageForm = captureForm(outage, 3);
  const beforeOutage = await signedCount();
  await tunnel.stop();
  const failed = await upload('TUNNEL_OUTAGE_503', `${SELF}enroll`, outage, { jwt: viewerJwt, form: outageForm, status: 503,
    errorCode: 'FACE_SERVICE_UNAVAILABLE', group: 'tunnel-503', allowUnknown: true });
  requireThat(typeof failed.operationId === 'string' && failed.operationId.length > 0, 'TUNNEL_OUTAGE_OPERATION_ID');
  const completion = await proveFinished(failed.operationId);
  requireThat(completion?.operationState === 'FINISHED', 'TUNNEL_OUTAGE_FINISHED_PROOF');
  viewerStatus(await statusOf('TUNNEL_RECONCILE_STATUS', viewerJwt), 'TUNNEL_RECONCILE_STATUS');
  await checkTemplate('TUNNEL_RECONCILE_DB', outage.challengeId, 'CONSUMED');
  await delta(beforeOutage, 1, 'TUNNEL_OUTAGE');
  await reconcile(failed.operationId);
  // Deliberate negative probe only after signed completion and independent business state verification.
  await upload('TUNNEL_OUTAGE_REPLAY', `${SELF}enroll`, outage, { jwt: viewerJwt, form: outageForm, status: 409,
    errorCode: 'CHALLENGE_INVALID' });
  await checkTemplate('TUNNEL_OUTAGE_REPLAY', outage.challengeId, 'CONSUMED');
  const outageJwt = await login('TUNNEL_PASSWORD_LOGIN', viewerUsername, viewerPassword, 'D-13');
  await me('TUNNEL_PASSWORD_ME', outageJwt);
  viewerStatus(await statusOf('TUNNEL_PASSWORD_STATUS', outageJwt), 'TUNNEL_PASSWORD_STATUS');
  viewerStatus(await revoke('TUNNEL_REVOKE', outageJwt, viewerPassword, 200), 'TUNNEL_REVOKE');
  await logout('TUNNEL_PASSWORD_LOGOUT', outageJwt);
  await logout('VIEWER_LOGOUT', viewerJwt);
  await checkTemplate('TUNNEL_TERMINAL_TEMPLATE');
  await delta(beforeOutage + 1, 0, 'TUNNEL_REPLAY_AND_PASSWORD');
  await tunnel.start();
  await delta(timingStart, 7, 'MATRIX_TOTAL');
  await record('TUNNEL_FAILURE_AND_RECOVERY', { java: '503 FACE_SERVICE_UNAVAILABLE', inferenceDelta: 1,
    challenge: 'CONSUMED', signedFinished: true, stateVerifiedBeforeReconcile: true, replay: 409, replayInferenceDelta: 0,
    password: 200, status: 200, idempotentRevoke: 200, logout: 200, oldJwt: 401, tunnelProbes: 4 });
  await record('REAL_MATRIX_TOTALS', { analysisCalls: 7, geometricRejections: 6, unavailableAnalysis: 1,
    activeEnrollment: 'NOT_RUN', activeUpdate: 'NOT_RUN', activeTemplateRevoke: 'NOT_RUN', faceJwtIssuance: 'NOT_RUN',
    templateUnchanged: true });
}
