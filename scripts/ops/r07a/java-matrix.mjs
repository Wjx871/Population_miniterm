/** Real Java/H2 through the single Nginx HTTPS ingress. Private inference is synthetic and test-only. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const SELF = '/api/me/face/';
const FACE = '/api/auth/face/';
const AUTH = '/api/auth/';
const MIB = 1_048_576;

// In-memory JPEGs of solid orange and blue 8×8 squares; no people, images from disk or models.
const squares = Object.fromEntries(Object.entries({
  A: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ALgBSz//2Q==',
  B: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJwDIh//2Q==',
}).map(([id, jpeg]) => [id, Buffer.from(jpeg, 'base64')]));

function requireThat(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code: `R07A_${code}` });
}

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function multipart(parts) {
  const boundary = `r07a-${randomUUID()}`;
  const chunks = [];
  for (const { name, value, filename, type } of parts) {
    const disposition = `Content-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}`;
    chunks.push(Buffer.from(`--${boundary}\r\n${disposition}\r\n${type ? `Content-Type: ${type}\r\n` : ''}\r\n`),
      Buffer.isBuffer(value) ? value : Buffer.from(value), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { type: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}

function framePart(value) { return { name: 'frames', filename: 'square.jpg', type: 'image/jpeg', value }; }

export async function runJavaMatrix(ctx) {
  const { check, secret, request } = ctx;
  let java;
  let ingress;
  let ingressTemp;
  await check('Java test classpath: actual loopback Spring/H2 and private synthetic inference', async () => {
    java = await ctx.startJava({ multipartDirectory: join(ctx.runDir, 'servlet-spill') });
    ingress = await ctx.nginxFor({ upstream1: java.port });
    ingressTemp = ['client', 'proxy'].map((kind) => ctx.watchDir(join(ingress.dir, 'temp', kind)));
    for (const watcher of ingressTemp) ctx.cleanup(async () => { watcher.stop(); });
    const health = envelope(await call('/api/health'));
    requireThat(health?.database === 'UP' && health.redisEnabled === false
      && health.revocationMode === 'SINGLE_INSTANCE_LOCAL' && health.revocationStoreStatus === 'LOCAL_MEMORY',
    'H2_ISOLATION_HEALTH');
    requireThat((await control({ op: 'spills' })).creates === 0, 'UNEXPECTED_INITIAL_SERVLET_SPILL');
    return { profile: 'ISOLATED_H2', realInference: false, servletThresholdBytes: 0 };
  });

  async function call(path, { method = 'GET', jwt, json, form, headers = {} } = {}) {
    const payload = form?.body ?? (json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
    const common = { ...headers };
    if (jwt) common.authorization = `Bearer ${jwt}`;
    if (method === 'POST') common['x-d1-operation-id'] = randomUUID();
    if (payload) {
      common['content-type'] = form?.type ?? 'application/json';
      common['content-length'] = String(payload.length);
    }
    const reply = await request({ method, path, port: ingress.port, headers: common, body: payload });
    if (path.startsWith(SELF) || path.startsWith(FACE)) {
      requireThat(reply.headers['cache-control'] === 'no-store', 'FACE_CACHE_CONTROL');
    }
    return reply;
  }

  function envelope(reply, status = 200, errorCode) {
    requireThat(reply.status === status, `HTTP_EXPECTED_${status}_ACTUAL_${Number(reply.status) || 0}`);
    requireThat(reply.json?.code === status, `JSON_CODE_EXPECTED_${status}`);
    if (errorCode) requireThat(reply.json.data?.errorCode === errorCode, `FACE_ERROR_EXPECTED_${errorCode}`);
    if (status >= 400) requireThat(reply.json.data?.token == null, 'JWT_RETURNED_ON_ERROR');
    return reply.json.data;
  }

  function jwtFrom(data, username) {
    if (typeof data?.token === 'string') secret(data.token);
    requireThat(data?.user?.username === username && data.tokenType === 'Bearer' && data.expiresIn > 0
      && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(data.token), 'LOGIN_VO_CONTRACT');
    return data.token;
  }

  async function passwordLogin(username = 'viewer') {
    const data = envelope(await call(`${AUTH}login`, { method: 'POST', json: { username, password: java.password } }));
    return jwtFrom(data, username);
  }

  async function control(payload) {
    const result = await java.control(payload);
    requireThat(result?.ok === true, `JAVA_CONTROL_${payload.op.toUpperCase()}`);
    return result;
  }

  function challenge(data, purpose) {
    if (typeof data?.challengeId === 'string') secret(data.challengeId);
    requireThat(data?.purpose === purpose && /^[A-Za-z0-9_-]{43}$/u.test(data.challengeId)
      && ['TURN_LEFT', 'TURN_RIGHT'].includes(data.action) && data.expiresAt > Date.now()
      && data.capturePolicy?.targetFrames === 6 && data.capturePolicy?.maxFrames === 8
      && data.capturePolicy?.maxFrameBytes === 204_800 && data.capturePolicy?.maxRequestBytes === 3 * MIB, 'CHALLENGE_CONTRACT');
    return data;
  }

  let issuedPublic = 0;
  async function publicChallenge(username = 'viewer', headers) {
    const data = challenge(envelope(await call(`${FACE}challenge`, { method: 'POST', json: { username }, headers })), 'LOGIN');
    issuedPublic++;
    return data;
  }

  async function reauth(jwt, purpose, expected = 200, errorCode) {
    const status = envelope(await call(`${SELF}status`, { jwt }));
    const data = envelope(await call(`${SELF}reauth`, { method: 'POST', jwt, json: {
      currentPassword: java.password, purpose, consentAccepted: true, consentVersion: status.consent.version,
    } }), expected, errorCode);
    return expected === 200 ? challenge(data, purpose) : data;
  }

  function frames(count, identity) {
    return Array.from({ length: count }, () => {
      const marker = `r07a-frame-${randomBytes(12).toString('hex')}`;
      secret(marker);
      const text = Buffer.from(marker);
      const base = squares[identity];
      // A JPEG comment is legal metadata. Distinct markers make byte-for-byte order observable.
      const result = Buffer.concat([base.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, text.length + 2]), text, base.subarray(2)]);
      secret(result);
      return result;
    });
  }

  async function upload(path, capture, { jwt, username, count = 3, identity = 'A', expected = 200,
    errorCode, observe = true, duplicate = false, oversized = false } = {}) {
    const images = frames(count, identity);
    if (oversized) {
      const frame = Buffer.alloc(capture.capturePolicy.maxFrameBytes + 1, 0x58);
      images[1].copy(frame);
      images[1] = frame;
    }
    const parts = images.map(framePart);
    parts.splice(1, 0, { name: 'challengeId', value: capture.challengeId });
    if (username) parts.splice(3, 0, { name: 'username', value: username });
    if (duplicate) parts.push({ name: 'challengeId', value: capture.challengeId });
    const form = multipart(parts);
    requireThat(form.body.length < 3 * MIB, 'EXPECTED_BODY_BELOW_EDGE_LIMIT');
    const data = envelope(await call(path, { method: 'POST', jwt, form }), expected, errorCode);
    if (observe) {
      const digests = images.map(digest);
      for (const value of digests) secret(value);
      await control({ op: 'observe', digests, purpose: capture.purpose, action: capture.action, identity });
    } else {
      await control({ op: 'quiet' });
    }
    return data;
  }

  let initialJwt;
  let enrollment;
  let templateVersion;
  let faceJwt;
  await check('Password + FAPI-01/02: enrollment status, consent and challenge through HTTPS', async () => {
    initialJwt = await passwordLogin();
    const empty = envelope(await call(`${SELF}status`, { jwt: initialJwt }));
    requireThat(empty?.status === 'NOT_ENROLLED' && empty?.templateVersion === null && empty?.canEnroll === true,
      'INITIAL_FACE_STATUS');
    envelope(await call(`${SELF}status`), 401);
    const admin = await passwordLogin('admin');
    await reauth(admin, 'ENROLL', 403, 'FACE_FORBIDDEN');
    const wrongPassword = `wrong_${randomBytes(20).toString('hex')}`;
    secret(wrongPassword);
    envelope(await call(`${SELF}reauth`, { method: 'POST', jwt: initialJwt,
      json: { purpose: 'ENROLL', currentPassword: wrongPassword, consentAccepted: true, consentVersion: empty.consent.version } }), 422, 'REAUTH_FAILED');
    envelope(await call(`${AUTH}me`, { jwt: initialJwt }));
    enrollment = await reauth(initialJwt, 'ENROLL');
    return { initialStatus: 200, withoutToken: 401, systemAdminEnrollment: 403, badPasswordReauth: 422 };
  });

  await check('Java JSON 400 and single-frame 413 below the Nginx total limit', async () => {
    await upload(`${SELF}enroll`, enrollment, { jwt: initialJwt, expected: 400, errorCode: 'INVALID_REQUEST',
      observe: false, duplicate: true });
    await upload(`${SELF}enroll`, enrollment, { jwt: initialJwt, expected: 413, errorCode: 'PAYLOAD_TOO_LARGE',
      observe: false, oversized: true });
    return { duplicateChallengeField: 400, singleFrameBytes: 204_801, javaStatus: 413 };
  });

  await check('FAPI-03/04/06/07: active template, update and face JWT; ordered bytes for 3/6/8 frames', async () => {
    const enrolled = await upload(`${SELF}enroll`, enrollment, { jwt: initialJwt, count: 3 });
    const active = envelope(await call(`${SELF}status`, { jwt: initialJwt }));
    requireThat(enrolled?.status === 'ACTIVE' && Boolean(enrolled.templateVersion) && active.status === 'ACTIVE'
      && active.templateVersion === enrolled.templateVersion && active.canUpdate && active.canRevoke, 'ACTIVE_FACE_STATUS');
    const updated = await upload(`${SELF}template/update`, await reauth(initialJwt, 'UPDATE'), { jwt: initialJwt, count: 6 });
    requireThat(updated?.status === 'ACTIVE' && Boolean(updated.templateVersion)
      && updated.templateVersion !== active.templateVersion && updated.enrolledAt === active.enrolledAt, 'TEMPLATE_UPDATE');
    templateVersion = updated.templateVersion;
    const signIn = await publicChallenge();
    faceJwt = jwtFrom(await upload(`${FACE}login`, signIn, { username: 'viewer', count: 8 }), 'viewer');
    const me = envelope(await call(`${AUTH}me`, { jwt: faceJwt }));
    requireThat(me?.username === 'viewer', 'FACE_JWT_AUTH_ME');
    envelope(await call('/api/persons?page=0&size=1', { jwt: faceJwt }));
    envelope(await call('/api/approvals/pending', { jwt: faceJwt }), 403);
    envelope(await call('/api/persons?page=0&size=1'), 401);
    return { orderedByteMatches: [3, 6, 8], status: [200, 403, 401] };
  });

  await check('Different synthetic identity returns 401; existing JWT still works; expired challenge returns 410', async () => {
    await upload(`${FACE}login`, await publicChallenge(), { username: 'viewer', identity: 'B',
      expected: 401, errorCode: 'FACE_AUTH_FAILED' });
    requireThat(envelope(await call(`${AUTH}me`, { jwt: initialJwt }))?.username === 'viewer', 'PASSWORD_JWT_SURVIVES');
    requireThat(envelope(await call(`${AUTH}me`, { jwt: faceJwt }))?.username === 'viewer', 'FACE_JWT_SURVIVES');
    const expired = await publicChallenge();
    await control({ op: 'expireLogin', id: expired.challengeId });
    await upload(`${FACE}login`, expired, { username: 'viewer', expected: 410, errorCode: 'CHALLENGE_EXPIRED', observe: false });
    return { mismatch: 401, existingJwt: 200, expired: 410, expiryFixture: 'H2 timestamps' };
  });

  await check('Private inference 422 fails closed and consumed challenge replay returns 409', async () => {
    const update = await reauth(initialJwt, 'UPDATE');
    await control({ op: 'failNext', fault: 'LIVENESS_FAILED' });
    await upload(`${SELF}template/update`, update, { jwt: initialJwt, expected: 422, errorCode: 'LIVENESS_FAILED' });
    await upload(`${SELF}template/update`, update, { jwt: initialJwt, expected: 409, errorCode: 'CHALLENGE_INVALID', observe: false });
    const active = envelope(await call(`${SELF}status`, { jwt: initialJwt }));
    requireThat(active?.status === 'ACTIVE' && active.templateVersion === templateVersion, 'FAILED_UPDATE_PRESERVES_TEMPLATE');
    return { livenessFailure: 422, replay: 409 };
  });

  await check('Private inference 503 leaves password login and self status functional', async () => {
    const update = await reauth(initialJwt, 'UPDATE');
    await control({ op: 'failNext', fault: 'SERVICE_NOT_READY' });
    await upload(`${SELF}template/update`, update, { jwt: initialJwt, expected: 503, errorCode: 'FACE_SERVICE_UNAVAILABLE' });
    await upload(`${SELF}template/update`, update, { jwt: initialJwt, expected: 409, errorCode: 'CHALLENGE_INVALID', observe: false });
    const fallback = await passwordLogin();
    const status = envelope(await call(`${SELF}status`, { jwt: fallback }));
    requireThat(status?.status === 'ACTIVE' && status.templateVersion === templateVersion, 'UNAVAILABLE_STATUS_AND_TEMPLATE');
    await control({ op: 'quiet' });
    return { javaStatus: 503, consumedChallengeReplay: 409, passwordStatus: 200, selfStatus: 200 };
  });

  await check('FAPI-05 revoke, fresh FAPI-06/07 denied, password fallback and JWT logout', async () => {
    await control({ op: 'failNext', fault: 'SERVICE_NOT_READY' });
    const revoked = envelope(await call(`${SELF}revoke`, { method: 'POST', jwt: faceJwt, json: { currentPassword: java.password } }));
    requireThat(revoked?.status === 'REVOKED' && revoked.templateVersion === null, 'REVOKED_FACE_STATUS');
    await control({ op: 'quiet' });
    // The queued private failure must still be present after revoke: no private call ran during revoke.
    await control({ op: 'clearExpectedFault', fault: 'SERVICE_NOT_READY' });
    await upload(`${FACE}login`, await publicChallenge(), { username: 'viewer', expected: 401, errorCode: 'FACE_AUTH_FAILED' });
    const fallback = await passwordLogin();
    envelope(await call(`${AUTH}logout`, { method: 'POST', jwt: fallback }));
    envelope(await call(`${AUTH}me`, { jwt: fallback }), 401);
    envelope(await call(`${SELF}status`, { jwt: fallback }), 401);
    return { revoke: 200, privateFaultStillPendingAfterRevoke: true, revokedLogin: 401, passwordFallback: 200, loggedOutJwt: 401 };
  });

  await check('FAPI-06 actual IP rate limit: forged forwarding headers cannot bypass 429 or Retry-After', async () => {
    const spoof = (suffix) => ({ 'x-forwarded-for': `198.51.100.${suffix}`, 'x-real-ip': `192.0.2.${suffix}`,
      forwarded: `for=203.0.113.${suffix};proto=http` });
    for (let i = issuedPublic + 1; i <= 30; i++) {
      await publicChallenge(`fixture-distinct-${i}`, spoof(i));
    }
    for (let i = 31; i <= 32; i++) {
      const response = await call(`${FACE}challenge`, { method: 'POST', json: { username: `fixture-distinct-${i}` }, headers: spoof(i) });
      const error = envelope(response, 429, 'RATE_LIMITED');
      const retry = response.headers['retry-after'];
      requireThat(typeof retry === 'string' && /^[1-9][0-9]*$/u.test(retry) && Number(retry) === error.retryAfterSeconds,
        'RATE_LIMIT_RETRY_AFTER_CONTRACT');
    }
    return { publicChallengesIssued: issuedPublic, spoofedRequestsStillLimited: 2, retryAfterVerified: true };
  });

  await check('Servlet isolation: zero face spill events; ordinary 4 MiB material traverses the same Nginx and spills', async () => {
    await control({ op: 'quiet' });
    const faceCreates = (await control({ op: 'spills' })).creates;
    requireThat(faceCreates === 0, 'FACE_SERVLET_SPILL');
    const nginxFaceTemp = ingressTemp.map((watcher) => watcher.sample());
    requireThat(nginxFaceTemp.every((count) => count === 0), 'FACE_NGINX_TEMP');
    const population = await passwordLogin('population');
    const app = envelope(await call('/api/applications', { method: 'POST', jwt: population, json: {
      businessType: 'GENERAL_SERVICE', title: 'Synthetic ingress fixture', reason: 'Servlet multipart positive control',
    } }), 201);
    requireThat(Number.isSafeInteger(app?.applicationId) && app.applicationId > 0 && app.status === 'DRAFT', 'DRAFT_APPLICATION');
    const file = Buffer.alloc(4 * MIB, 0x20);
    file.write('%PDF-1.7\n% Synthetic material upload fixture\n', 'ascii');
    file.write('\n%%EOF\n', file.length - 7, 'ascii');
    const form = multipart([{ name: 'materialType', value: 'OTHER_SUPPORTING_DOCUMENT' },
      { name: 'materialName', value: 'Synthetic ingress fixture' }, { name: 'requiredFlag', value: 'true' },
      { name: 'file', value: file, filename: 'synthetic.pdf', type: 'application/pdf' }]);
    const material = envelope(await call(`/api/applications/${app.applicationId}/materials`, {
      method: 'POST', jwt: population, form,
    }), 201);
    requireThat(material?.applicationId === app.applicationId && material.fileSize === file.length
      && material.fileSha256 === digest(file) && material.verifyStatus === 'PENDING', 'LEGACY_MATERIAL_STORED_BYTES');
    let creates = 0;
    for (let i = 0; i < 30 && creates === 0; i++) {
      creates = (await control({ op: 'spills' })).creates;
      if (creates === 0) await pause(25);
    }
    requireThat(creates > 0, 'LEGACY_SERVLET_SPILL_NOT_OBSERVED');
    return { faceCreates, nginxFaceTemp, legacyCreates: creates, materialBytes: file.length, servletThresholdBytes: 0, status: 201 };
  });
  return ingress.port;
}
