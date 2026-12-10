import { createRateWindows, requireB2, retryAfterMs } from './rate-windows.mjs';

export const A_GROUPS = Object.freeze(['UNKNOWN', 'NOT_ENROLLED', 'REVOKED', 'USER_DISABLED', 'ROLE_DISABLED', 'SYSTEM_ADMIN']);
export const B_GROUPS = Object.freeze(['ACTIVE_MATCH', 'ACTIVE_NONMATCH', 'UNKNOWN', 'NOT_ENROLLED', 'REVOKED',
  'DISABLED_USER', 'DISABLED_ROLE', 'SYSTEM_ADMIN_LEGACY_ACTIVE']);
export const PHASES = Object.freeze(['A-Pre', 'A-W1', 'A-W2', 'A-W3', 'A-W4', 'S2', 'B-Pre', 'B-W0',
  'B-W1', 'B-W2', 'B-W3', 'B-W4', 'B-W5', 'B-W6']);
const hex = /^[a-f0-9]{64}$/u;
const visual = [422, 'NO_FACE'];
const unavailable = [503, 'FACE_SERVICE_UNAVAILABLE'];
const replay = [409, 'CHALLENGE_INVALID'];
const limited = [429, 'RATE_LIMITED'];
const deny = [401, 'FACE_AUTH_FAILED'];
const success = [200, null];
const matches = (result, [status, code]) => result?.status === status && (result.errorCode ?? null) === code
  && result.transportError == null;
const assertResult = (result, expected) => requireB2(matches(result, expected), 'R08B2_UNEXPECTED_RESPONSE');
const bucket = (scope, subject) => ({ scope, subject });
const pair = (operation, subject) => [bucket(`LOGIN_${operation}_IP`, 'loopback'), bucket(`LOGIN_${operation}_USER`, subject)];
const subject = (track, group) => `${track}-${group}`;
const elapsed = (ms) => Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const httpStatus = (status) => Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
const traceIdPattern = /^[a-f0-9]{32}$/u;
const endpoints = ['FAPI-06', 'FAPI-07'];
const layers = ['client', 'nginxRequest', 'nginxUpstream'];
const topLevelKeys = ['code', 'data', 'message', 'timestamp'];
const failureKeys = ['errorCode'];
const rateLimitKeys = ['errorCode', 'retryAfterSeconds'];
const challengeKeys = ['action', 'capturePolicy', 'challengeId', 'expiresAt', 'expiresIn', 'purpose'];
const controlKeys = ['expiresIn', 'token', 'tokenType', 'user'];
const groupsByTrack = { A: A_GROUPS, B: B_GROUPS };
const roundsByTrack = { A: 3, B: 10 };
const phasesByTrack = {
  A: { formal: ['A-W1', 'A-W2'], warmup: [], java: ['A-Pre', 'A-W1', 'A-W2', 'A-W3', 'A-W4'],
    audit: ['A-W1', 'A-W2', 'A-W3', 'A-W4'] },
  B: { formal: ['B-W1', 'B-W2', 'B-W3', 'B-W4', 'B-W5'], warmup: ['B-W0'],
    java: ['B-Pre', 'B-W0', 'B-W1', 'B-W2', 'B-W3', 'B-W4', 'B-W5', 'B-W6'],
    audit: ['B-W0', 'B-W1', 'B-W2', 'B-W3', 'B-W4', 'B-W5'] },
};
const auditEvents = ['FACE_LOGIN_FAILED', 'FACE_RATE_LIMITED', 'FACE_SERVICE_ERROR'];
const auditKeys = ['rows', 'nullUserRows', 'sensitiveFields', 'byEvent'];
const errorCodes = new Set(['INVALID_REQUEST', 'AUTH_REQUIRED', 'FACE_AUTH_FAILED', 'FACE_FORBIDDEN', 'TEMPLATE_CONFLICT',
  'CONSENT_CHANGED', 'CHALLENGE_EXPIRED', 'CHALLENGE_INVALID', 'PAYLOAD_TOO_LARGE', 'REAUTH_FAILED', 'CONSENT_REQUIRED',
  'NO_FACE', 'MULTI_FACE', 'LOW_QUALITY', 'LIVENESS_FAILED', 'RATE_LIMITED', 'FACE_SERVICE_UNAVAILABLE', 'INTERNAL_ERROR']);
const safeErrorCode = (code) => errorCodes.has(code) ? code : null;
const safeAction = (action) => ['TURN_LEFT', 'TURN_RIGHT'].includes(action) ? action : null;
const safeState = (state) => ['CONSUMED', 'ISSUED', 'EXPIRED', 'REVOKED'].includes(state) ? state : null;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const roundToUs = (ms) => Math.round(ms * 1000) / 1000;

function keyShape(value, allowed) {
  if (!object(value)) return { keys: [], otherKeys: null };
  const keys = Object.keys(value);
  return { keys: allowed.filter((key) => keys.includes(key)), otherKeys: keys.filter((key) => !allowed.includes(key)).length };
}

const exactKeys = (shape, expected) => shape.otherKeys === 0 && shape.keys.length === expected.length;

// RATE_LIMITED is the only FaceError variant that carries a retry delay in both
// the JSON body and HTTP header. Other error fingerprints remain one-key bodies.
export function verifyRateLimitedResponse(result) {
  const code = 'R08B2_RATE_LIMIT_RESPONSE';
  const body = result?.body;
  const seconds = body?.data?.retryAfterSeconds;
  requireB2(matches(result, limited) && exactKeys(keyShape(body, topLevelKeys), topLevelKeys)
    && body.code === 429 && typeof body.message === 'string' && count(body.timestamp)
    && exactKeys(keyShape(body.data, rateLimitKeys), rateLimitKeys)
    && body.data.errorCode === limited[1] && Number.isSafeInteger(seconds) && seconds > 0, code);
  let wait;
  try { wait = retryAfterMs(result.retryAfter); } catch { requireB2(false, code); }
  requireB2(wait / 1000 === seconds, code);
  return wait;
}

const expectedLogin = (track, group) => track === 'A' ? visual : group === 'ACTIVE_MATCH' ? success : deny;
const emptyActionTally = () => ({ TURN_LEFT: 0, TURN_RIGHT: 0 });

function timing(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { n: sorted.length, minMs: sorted[0] ?? null, p50Ms: rank(0.5), p95Ms: rank(0.95), maxMs: rank(1) };
}

/** Collect independent, single-use receipts from the offline adapter. Round 0 is 33-B warmup. */
export function createTimingSamples() {
  const slots = new Set();
  const rows = [];
  const anomalies = [];
  const java = {};
  const audits = {};
  const endpointRows = (samples, endpoint) => samples.filter((row) => row.endpoint === endpoint);
  const tally = (samples) => endpointRows(samples, 'FAPI-06').reduce((total, row) => {
    total[row.captureAction]++;
    return total;
  }, emptyActionTally());
  function groupSummary(samples) {
    const failure = endpointRows(samples, 'FAPI-07').filter((row) => row.errorCode !== null);
    return {
      ...Object.fromEntries(endpoints.map((endpoint) => [endpoint, Object.fromEntries(layers.map((layer) => [layer,
        timing(endpointRows(samples, endpoint).map((row) => row.timings[layer]))]))])),
      randomActions: tally(samples),
      failureContract: { n: failure.length, status: failure[0]?.status ?? null,
        topLevelKeys: failure[0]?.topLevelKeys ?? [], dataKeys: failure[0]?.dataKeys ?? [],
        code: failure[0]?.code ?? null, errorCode: failure[0]?.errorCode ?? null,
        challengeConsumed: failure.filter((row) => row.challengeStatus === 'CONSUMED').length },
    };
  }
  function compare(groups, control) {
    return Object.fromEntries(endpoints.map((endpoint) => [endpoint, Object.fromEntries(layers.map((layer) => {
      const values = Object.values(groups).map((group) => group[endpoint][layer]);
      const target = control[endpoint][layer];
      const complete = (stats) => stats.n === roundsByTrack.B;
      const span = (key) => values.every(complete)
        ? roundToUs(Math.max(...values.map((stats) => stats[key])) - Math.min(...values.map((stats) => stats[key]))) : null;
      return [layer, { maxP50DiffMs: span('p50Ms'), p95SpanMs: span('p95Ms'),
        versusPositiveControl: Object.fromEntries(Object.keys(groups).map((group, i) => [group, {
          p50VsControlMs: complete(values[i]) && complete(target) ? roundToUs(values[i].p50Ms - target.p50Ms) : null,
          p95VsControlMs: complete(values[i]) && complete(target) ? roundToUs(values[i].p95Ms - target.p95Ms) : null,
        }])) }];
    }))]));
  }
  return Object.freeze({
    add({ track, group, round, endpoint, result, nginx, challengeStatus, session }) {
      requireB2(Object.hasOwn(groupsByTrack, track) && groupsByTrack[track].includes(group) && Number.isInteger(round)
        && round >= (track === 'A' ? 1 : 0) && round <= roundsByTrack[track] && endpoints.includes(endpoint),
      'R08B2_TIMING_SAMPLE_SLOT');
      const slot = `${track}/${group}/${round}/${endpoint}`;
      requireB2(!slots.has(slot), 'R08B2_TIMING_SAMPLE_REPLAY');
      slots.add(slot);
      const issuing = endpoint === 'FAPI-06';
      const expected = issuing ? success : expectedLogin(track, group);
      const rejecting = !issuing && expected !== success;
      const body = result?.body;
      const top = keyShape(body, topLevelKeys);
      const expectedData = issuing ? challengeKeys : rejecting ? failureKeys : controlKeys;
      const data = keyShape(body?.data, expectedData);
      const captureAction = issuing ? safeAction(body?.data?.action) : null;
      const status = httpStatus(result?.status);
      const durationMs = elapsed(result?.durationMs) ? result.durationMs : null;
      const reason = [];
      if (result?.transportError != null) reason.push('TRANSPORT_ERROR');
      if (!matches(result, expected)) reason.push('HTTP_CONTRACT');
      if (durationMs === null) reason.push('CLIENT_TIMING_MISSING_OR_INVALID');
      if (!exactKeys(top, topLevelKeys) || !exactKeys(data, expectedData) || body?.code !== expected[0]
        || typeof body?.message !== 'string' || !count(body?.timestamp)
        || (rejecting && body?.data?.errorCode !== expected[1])) reason.push('RESPONSE_CONTRACT');
      if (issuing && (captureAction === null || result?.challenge == null || body?.data?.purpose !== 'LOGIN')) {
        reason.push('CHALLENGE_RECEIPT');
      }
      if (!traceIdPattern.test(result?.traceId ?? '')) reason.push('HTTP_TRACE_MISSING_OR_INVALID');
      if (!object(nginx)) reason.push('NGINX_RECEIPT_MISSING');
      else {
        if (!traceIdPattern.test(nginx.traceId ?? '') || nginx.traceId !== result?.traceId
          || nginx.endpoint !== endpoint || nginx.status !== status) reason.push('NGINX_RECEIPT_MISMATCH');
        if (!elapsed(nginx.requestTimeMs) || !elapsed(nginx.upstreamTimeMs)) reason.push('NGINX_TIMING_MISSING_OR_INVALID');
      }
      if (rejecting && challengeStatus !== 'CONSUMED') reason.push('FAILURE_CHALLENGE_NOT_CONSUMED');
      if (!issuing && expected === success && (session?.logoutStatus !== 200 || session?.staleJwtStatus !== 401)) {
        reason.push('POSITIVE_CONTROL_SESSION');
      }
      const recorded = { track: `33-${track}`, group, round, endpoint, status, errorCode: safeErrorCode(result?.errorCode),
        durationMs, captureAction, topLevelKeys: top.keys, topLevelOtherKeys: top.otherKeys, dataKeys: data.keys,
        dataOtherKeys: data.otherKeys, code: httpStatus(body?.code), bodyErrorCode: safeErrorCode(body?.data?.errorCode),
        challengeStatus: safeState(challengeStatus),
        session: { logoutStatus: httpStatus(session?.logoutStatus), staleJwtStatus: httpStatus(session?.staleJwtStatus) },
        nginx: { status: httpStatus(nginx?.status), endpoint: endpoints.includes(nginx?.endpoint) ? nginx.endpoint : null,
          requestTimeMs: elapsed(nginx?.requestTimeMs) ? nginx.requestTimeMs : null,
          upstreamTimeMs: elapsed(nginx?.upstreamTimeMs) ? nginx.upstreamTimeMs : null },
        transportError: ['TIMEOUT', 'DISCONNECT', 'UNKNOWN'].includes(result?.transportError) ? result.transportError : null };
      if (reason.length !== 0) {
        // Preserve the projected original receipt; no trace IDs, arbitrary field names, values, headers or exception text.
        anomalies.push({ ...recorded, reason });
        return false;
      }
      rows.push({ ...recorded, timings: { client: durationMs, nginxRequest: nginx.requestTimeMs, nginxUpstream: nginx.upstreamTimeMs } });
      return true;
    },
    javaTiming(track, nodes) {
      requireB2(Object.hasOwn(groupsByTrack, track) && !Object.hasOwn(java, track), 'R08B2_JAVA_TIMING_SLOT');
      try {
        requireB2(Array.isArray(nodes) && nodes.length === 2
          && new Set(nodes.map((node) => node?.nodeId)).size === nodes.length, 'R08B2_JAVA_TIMING_PROOF');
        java[track] = nodes.map(projectSignedJavaTiming);
      }
      catch {
        anomalies.push({ track: `33-${track}`, layer: 'JAVA', reason: ['JAVA_TIMING_PROOF_INVALID_OR_MISSING'] });
        requireB2(false, 'R08B2_JAVA_TIMING_PROOF');
      }
    },
    failureAudit(track, audit) {
      requireB2(Object.hasOwn(groupsByTrack, track) && !Object.hasOwn(audits, track), 'R08B2_FAILURE_AUDIT_SLOT');
      const expected = track === 'A' ? 38 : 77; // A: 32 visual failures + six replay failures. B: 70 formal + seven warmup failures.
      const byEvent = Object.fromEntries(auditEvents.map((event) => [event,
        count(audit?.byEvent?.[event]) ? audit.byEvent[event] : null]));
      const receipt = { phases: [...phasesByTrack[track].audit], expected, rows: count(audit?.rows) ? audit.rows : null,
        nullUserRows: count(audit?.nullUserRows) ? audit.nullUserRows : null,
        sensitiveFields: count(audit?.sensitiveFields) ? audit.sensitiveFields : null, byEvent };
      if (receipt.rows !== expected || receipt.nullUserRows !== expected || receipt.sensitiveFields !== 0
        || byEvent.FACE_LOGIN_FAILED !== expected || !Object.values(byEvent).every(count)
        || !exactKeys(keyShape(audit, auditKeys), auditKeys) || !exactKeys(keyShape(audit?.byEvent, auditEvents), auditEvents)) {
        anomalies.push({ track: `33-${track}`, layer: 'AUDIT', ...receipt, reason: ['FAILURE_AUDIT_MISMATCH_OR_MISSING'] });
        requireB2(false, 'R08B2_FAILURE_AUDIT');
      }
      audits[track] = receipt;
    },
    summary() {
      const tracks = Object.fromEntries(Object.entries(groupsByTrack).map(([track, labels]) => {
        const formal = rows.filter((row) => row.track === `33-${track}` && row.round > 0);
        const scope = phasesByTrack[track];
        const layerObservationScope = {
          client: { measurement: 'PER_REQUEST', formalPhases: [...scope.formal], warmupPhases: [...scope.warmup] },
          nginx: { measurement: 'PER_REQUEST', fields: ['nginxRequest', 'nginxUpstream'],
            formalPhases: [...scope.formal], warmupPhases: [...scope.warmup] },
          java: { measurement: 'D2_SIGNED_INFERENCE_AGGREGATE', scope: 'HARNESS_LIFETIME', phases: [...scope.java],
            aggregation: 'PER_NODE_BY_INFERENCE_PURPOSE', perEndpoint: false, perGroup: false, minimumAvailable: false },
        };
        const sampleGroups = (samples, groupLabels) => Object.fromEntries(groupLabels.map((group) => [group,
          groupSummary(samples.filter((row) => row.group === group))]));
        const rejectionGroups = sampleGroups(formal, labels.filter((group) => group !== 'ACTIVE_MATCH'));
        const attempted = [...slots].filter((slot) => slot.startsWith(`${track}/`) && slot.endsWith('/FAPI-06')
          && !slot.endsWith('/0/FAPI-06')).length;
        const control = (samples) => groupSummary(samples.filter((row) => row.group === 'ACTIVE_MATCH'));
        const warmup = rows.filter((row) => row.track === '33-B' && row.round === 0);
        const sessionChecks = [...rows, ...anomalies].filter((row) => row.track === '33-B'
          && row.group === 'ACTIVE_MATCH' && row.endpoint === 'FAPI-07')
          .map(({ round, session: { logoutStatus, staleJwtStatus } }) => ({ round, logoutStatus, staleJwtStatus }));
        const positiveControl = track === 'B' ? { ...control(formal), sessionChecks,
          logoutCount: sessionChecks.filter((row) => row.logoutStatus === 200).length,
          oldJwtRejectedCount: sessionChecks.filter((row) => row.staleJwtStatus === 401).length,
          logoutVerifiedCount: sessionChecks.filter((row) => row.logoutStatus === 200 && row.staleJwtStatus === 401).length,
        } : undefined;
        return [`33-${track}`, { attempted, rejectionGroups, randomActions: tally(formal),
          layerObservationScope, java: java[track] ?? null, failureAudit: audits[track] ?? null,
          ...(positiveControl ? { positiveControl, rejectionComparisons: compare(rejectionGroups, positiveControl),
            warmup: { rejectionGroups: sampleGroups(warmup, labels.slice(1)), positiveControl: control(warmup),
              randomActions: tally(warmup) } } : {}) }];
      }));
      const complete = anomalies.length === 0 && Object.keys(java).length === 2 && Object.keys(audits).length === 2
        && slots.size === 2 * (A_GROUPS.length * roundsByTrack.A + B_GROUPS.length * (roundsByTrack.B + 1));
      return { complete, tracks, anomalies: [...anomalies] };
    },
  });
}

// The existing Java endpoint measures inference call aggregates by purpose, not per HTTP endpoint or account.
// The injected transport must use the existing nonce/HMAC-verifying node.timing() before returning these fields.
function projectSignedJavaTiming(aggregate) {
  const counts = ['sampleCount', 'droppedCount', 'timeoutCount'];
  const percentiles = ['p50Ms', 'p95Ms', 'maxMs'];
  const purposes = ['ENROLL', 'UPDATE', 'LOGIN', 'OTHER'];
  requireB2(['A', 'B'].includes(aggregate?.nodeId)
    && counts.every((name) => count(aggregate[name]))
    && (aggregate.sampleCount === 0 ? percentiles.every((name) => aggregate[name] === null)
      : percentiles.every((name) => count(aggregate[name])) && aggregate.p50Ms <= aggregate.p95Ms && aggregate.p95Ms <= aggregate.maxMs)
    && purposes.every((name) => count(aggregate.byPurpose?.[name]?.count) && count(aggregate.byPurpose[name].timeoutCount)
      && aggregate.byPurpose[name].timeoutCount <= aggregate.byPurpose[name].count), 'R08B2_JAVA_TIMING_PROOF');
  const byPurpose = Object.fromEntries(purposes.map((name) => [name, {
    count: aggregate.byPurpose[name].count, timeoutCount: aggregate.byPurpose[name].timeoutCount,
  }]));
  requireB2(Object.values(byPurpose).reduce((n, value) => n + value.count, 0) === aggregate.sampleCount
    && Object.values(byPurpose).reduce((n, value) => n + value.timeoutCount, 0) === aggregate.timeoutCount, 'R08B2_JAVA_TIMING_PROOF');
  return { nodeId: aggregate.nodeId, source: 'D2_SIGNED_INFERENCE_AGGREGATE', scope: 'HARNESS_LIFETIME',
    ...Object.fromEntries([...counts, ...percentiles].map((name) => [name, aggregate[name]])), byPurpose };
}

/** Run the exact sequencing against an injected transport/fixture adapter. No implicit live backend. */
export async function runCampaign(adapter, { windows = createRateWindows(), record = () => {} } = {}) {
  const stats = createTimingSamples();
  const completed = [];
  let phase;
  let key;
  async function enter(next) {
    phase = next;
    const result = await adapter.enter(next);
    const confirmed = result?.rateLimitKeyFingerprint;
    requireB2(typeof confirmed === 'string' && hex.test(confirmed), 'R08B2_RATE_KEY_ATTESTATION');
    if (key === undefined) key = confirmed;
    requireB2(key === confirmed, 'R08B2_RATE_KEY_CHANGED');
    record({ phase, action: 'START' });
  }
  const done = () => { completed.push(phase); record({ phase, action: 'COMPLETE' }); };
  const rest = async () => record({ phase, action: 'WAIT', ...await windows.wait(phase) });
  // Adapter errors may carry addresses, raw bodies or session data. Missing observations are projected below.
  async function observe(operation) {
    try { return await operation(); }
    catch { return undefined; }
  }
  async function timingReceipt(slotted) {
    const { track, group, endpoint, result } = slotted;
    const nginx = traceIdPattern.test(result?.traceId ?? '')
      ? await observe(() => adapter.nginxTiming({ track, group, endpoint, traceId: result.traceId })) : undefined;
    const accepted = stats.add({ ...slotted, nginx });
    if (!accepted) record({ phase, action: 'ANOMALY', ...stats.summary().anomalies.at(-1) });
    requireB2(accepted, 'R08B2_TIMING_ANOMALY');
  }
  async function closeTrack(track) {
    stats.failureAudit(track, await observe(() => adapter.failureAudit(track)));
    stats.javaTiming(track, await observe(() => adapter.javaTiming(track)));
  }
  async function challenge(track, group, round) {
    const label = subject(track, group);
    const result = await observe(() => adapter.challenge({ track, group })) ?? { transportError: 'UNKNOWN' };
    if (round !== undefined) await timingReceipt({ track, group, round, endpoint: 'FAPI-06', result });
    assertResult(result, success);
    requireB2(result.challenge !== undefined && result.challenge !== null, 'R08B2_CHALLENGE_MISSING');
    windows.observe(pair('CHALLENGE', label), { status: result.status });
    return result.challenge;
  }
  async function submit(track, group, challengeRef, expected, { round, inWindowReplay = false } = {}) {
    const result = await observe(() => adapter.login({ track, group, challenge: challengeRef, inWindowReplay }))
      ?? { transportError: 'UNKNOWN' };
    if (round !== undefined) {
      const challengeStatus = expected !== success
        ? (await observe(() => adapter.observeChallenge(challengeRef)))?.status : null;
      let session;
      if (expected === success && matches(result, success)) {
        const logout = await observe(() => adapter.logout(result));
        const stale = await observe(() => adapter.staleJwt(result));
        session = { logoutStatus: logout?.transportError == null ? logout?.status : null,
          staleJwtStatus: stale?.transportError == null ? stale?.status : null };
      }
      await timingReceipt({ track, group, round, endpoint: 'FAPI-07', result, challengeStatus, session });
    }
    return acceptSubmission(track, group, result, expected);
  }
  function acceptSubmission(track, group, result, expected) {
    assertResult(result, expected);
    const label = subject(track, group);
    const refs = pair('ATTEMPT', label);
    if (expected === limited) {
      const wait = verifyRateLimitedResponse(result);
      const [ip, user] = refs;
      requireB2(windows.snapshot(ip).count < 20 && windows.snapshot(user).count === 5, 'R08B2_USER_LIMIT_ATTRIBUTION');
      requireB2(wait >= 60_000 && result.userBucketVerified === true, 'R08B2_USER_LIMIT_ATTRIBUTION');
      windows.observe(refs, { status: 429, limitedBy: user, retryAfterMs: wait });
    } else windows.observe(refs, { status: result.status });
    return result;
  }
  async function expectChallenge(challengeRef, expected, unexpired = false) {
    const result = await adapter.observeChallenge(challengeRef);
    requireB2(result?.status === expected && (!unexpired || result.unexpired === true), 'R08B2_CHALLENGE_STATE');
  }
  const attempt = async (track, group, expected, options) => {
    const reference = await challenge(track, group, options?.round);
    await submit(track, group, reference, expected, options);
    return reference;
  };
  async function checks(name, expected) {
    const receipts = await adapter.checks(name);
    requireB2(Object.keys(receipts ?? {}).length === Object.keys(expected).length, 'R08B2_CHECKS_RECEIPT');
    for (const [test, outcome] of Object.entries(expected)) assertResult(receipts[test], outcome);
    return receipts;
  }
  const original = { password: success, me: success, persons: success, approvals: [403, null], status: success,
    revoke: success, logout: success, oldJwt: [401, null] };
  try {
    await enter('A-Pre');
    requireB2(await adapter.prepare('A', A_GROUPS) === true, 'R08B2_FIXTURES_UNVERIFIED');
    done();
    await enter('A-W1');
    for (let round = 1; round <= 2; round++) for (const group of A_GROUPS) {
      const ref = await attempt('A', group, visual, { round });
      if (round === 1) {
        await expectChallenge(ref, 'CONSUMED', true);
        await submit('A', group, ref, replay, { inWindowReplay: true });
        await expectChallenge(ref, 'CONSUMED', true);
      }
    }
    done(); await rest();
    await enter('A-W2');
    for (const group of A_GROUPS) await attempt('A', group, visual, { round: 3 });
    const continuity = await adapter.stopFormal();
    requireB2(continuity?.state === 'exited' && Number.isSafeInteger(continuity.tunnelPid)
      && continuity.tunnelPid > 0, 'R08B2_TUNNEL_CONTINUITY');
    for (const group of ['UNKNOWN', 'NOT_ENROLLED', 'USER_DISABLED']) {
      await expectChallenge(await attempt('A', group, unavailable), 'CONSUMED');
    }
    await checks('44-1', original);
    windows.observe([bucket('REVOKE_USER', subject('A', 'NOT_ENROLLED'))], { status: 200 });
    const restarted = await adapter.restartFormal();
    requireB2(restarted?.state === 'running' && restarted.tunnelPid === continuity.tunnelPid
      && JSON.stringify(restarted.probes) === '[401,404,200,200]', 'R08B2_TUNNEL_CONTINUITY');
    await attempt('A', 'NOT_ENROLLED', visual);
    done(); await rest();
    await enter('A-W3');
    for (const group of ['UNKNOWN', 'NOT_ENROLLED']) {
      const challenges = [];
      for (let sample = 0; sample < 6; sample++) challenges.push(await challenge('A', group));
      const results = await adapter.userWindow({ group, challenges });
      requireB2(Array.isArray(results) && results.length === 6, 'R08B2_A_W3_WINDOW_RECEIPT');
      for (const [index, result] of results.entries()) {
        const last = index === 5;
        requireB2(result.challengeStatus === (last ? 'ISSUED' : 'CONSUMED'), 'R08B2_CHALLENGE_STATE');
        acceptSubmission('A', group, result, last ? limited : visual);
      }
    }
    await attempt('A', 'REVOKED', visual); // A 429 here would refute the USER-only attribution.
    done(); await rest();
    await enter('A-W4');
    for (const group of ['UNKNOWN', 'NOT_ENROLLED']) await attempt('A', group, visual);
    await closeTrack('A');
    done();
    await enter('S2');
    const closed = await checks('44-2', { ...original, reauth: unavailable, enroll: unavailable, update: unavailable,
      challenge: unavailable, faceLogin: unavailable });
    requireB2(closed.status.faceServiceAvailable === false && closed.faceLogin.loginBucketDelta === 0
      && closed.faceLogin.inferenceDelta === 0, 'R08B2_DISABLED_PATH_OBSERVATION');
    windows.observe([bucket('REVOKE_USER', subject('A', 'NOT_ENROLLED'))], { status: 200 });
    done(); await rest();
    await enter('B-Pre');
    const fixture = await adapter.prepare('B', B_GROUPS);
    const enrolled = ['ACTIVE_MATCH', 'ACTIVE_NONMATCH', 'REVOKED', 'DISABLED_USER', 'DISABLED_ROLE', 'SYSTEM_ADMIN_LEGACY_ACTIVE'];
    requireB2(fixture?.verified === true && fixture.reauthGroups?.length === enrolled.length
      && enrolled.every((group) => fixture.reauthGroups.includes(group)), 'R08B2_FIXTURES_UNVERIFIED');
    for (const group of enrolled) windows.observe([bucket('REAUTH_USER', subject('B', group))], { status: 200 });
    windows.observe([bucket('REVOKE_USER', subject('B', 'REVOKED'))], { status: 200 });
    done();
    for (let window = 0; window <= 5; window++) {
      await enter(`B-W${window}`);
      const rounds = window === 0 ? [0] : [window * 2 - 1, window * 2];
      for (const round of rounds) for (let index = 0; index < B_GROUPS.length; index++) {
        const group = B_GROUPS[(index + round) % B_GROUPS.length];
        const expected = group === 'ACTIVE_MATCH' ? success : deny;
        await attempt('B', group, expected, { round });
      }
      done(); await rest();
    }
    await enter('B-W6');
    const group = 'NOT_ENROLLED';
    const fault = await adapter.slowLogin(await challenge('B', group));
    assertResult(fault, unavailable);
    requireB2(fault.timedOut === true && fault.challengeStatus === 'CONSUMED' && fault.recovery === 'RECONCILED', 'R08B2_TIMEOUT_UNVERIFIED');
    windows.observe(pair('ATTEMPT', subject('B', group)), { status: 503 });
    const abort = await adapter.incompleteUpload(await challenge('B', group));
    requireB2(abort?.challengeStatus === 'ISSUED' && abort.inferenceDelta === 0 && abort.businessWriteDelta === 0
      && abort.spills === 0 && abort.fileEvents === 0, 'R08B2_INCOMPLETE_UPLOAD_UNVERIFIED');
    const accepted = await adapter.acceptedAbort(await challenge('B', group));
    requireB2(accepted?.challengeStatus === 'CONSUMED' && accepted.templateUnchanged === true
      && accepted.recovery === 'RECONCILED' && accepted.spills === 0 && accepted.fileEvents === 0, 'R08B2_ACCEPTED_ABORT_UNVERIFIED');
    windows.observe(pair('ATTEMPT', subject('B', group)), { status: 503 }); // Accepted at T1; no HTTP status asserted.
    await closeTrack('B');
    done();
    const statistics = stats.summary();
    requireB2(statistics.complete, 'R08B2_TIMING_INCOMPLETE');
    return { completed, statistics };
  } catch (error) {
    const code = /^R0[78][A-Z0-9_]{1,96}$/u.test(error?.code ?? '') ? error.code : 'R08B2_STAGE_FAILED';
    record({ phase, action: 'STOP', code, statistics: stats.summary() });
    requireB2(false, code);
  }
}
