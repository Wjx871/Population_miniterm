import { createRateWindows, requireB2, retryAfterMs } from './rate-windows.mjs';

export const A_GROUPS = Object.freeze(['UNKNOWN', 'NOT_ENROLLED', 'REVOKED', 'USER_DISABLED', 'ROLE_DISABLED', 'SYSTEM_ADMIN']);
export const B_GROUPS = Object.freeze(['ACTIVE_MATCH', 'ACTIVE_NONMATCH', 'UNKNOWN', 'NOT_ENROLLED', 'REVOKED',
  'DISABLED_USER', 'DISABLED_ROLE', 'SYSTEM_ADMIN_LEGACY_ACTIVE']);
export const PHASES = Object.freeze(['A-Pre', 'A-W1', 'A-W2', 'A-W3', 'A-W4', 'S2', 'B-Pre', 'B-W0',
  'B-W1', 'B-W2', 'B-W3', 'B-W4', 'B-W5', 'B-W6']);
const hex = /^[a-f0-9]{64}$/u;
const enumCode = /^[A-Z][A-Z0-9_]{0,63}$/u;
const visual = [422, 'NO_FACE'];
const unavailable = [503, 'FACE_SERVICE_UNAVAILABLE'];
const replay = [409, 'CHALLENGE_INVALID'];
const limited = [429, 'RATE_LIMITED'];
const deny = [401, 'FACE_AUTH_FAILED'];
const success = [200, null];
const matches = (result, [status, code]) => result?.status === status && (result.errorCode ?? null) === code;
const assertResult = (result, expected) => requireB2(matches(result, expected), 'R08B2_UNEXPECTED_RESPONSE');
const bucket = (scope, subject) => ({ scope, subject });
const pair = (operation, subject) => [bucket(`LOGIN_${operation}_IP`, 'loopback'), bucket(`LOGIN_${operation}_USER`, subject)];
const subject = (track, group) => `${track}-${group}`;
const duration = (sample) => Number.isSafeInteger(sample?.durationMs) && sample.durationMs >= 0 && sample.durationMs <= 120_000;

function timing(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { n: sorted.length, p50Ms: rank(0.5), p95Ms: rank(0.95), maxMs: rank(1) };
}

export function createTimingSamples() {
  const attempts = new Set();
  const samples = new Map(B_GROUPS.map((name) => [name, []]));
  const anomalies = [];
  return Object.freeze({
    add(group, round, result, endpoint = 'FAPI-07') {
      requireB2(samples.has(group) && Number.isInteger(round) && round >= 1 && round <= 10, 'R08B2_TIMING_SAMPLE_SLOT');
      const slot = `${group}/${round}`;
      requireB2(!attempts.has(slot), 'R08B2_TIMING_SAMPLE_REPLAY');
      attempts.add(slot);
      const expected = group === 'ACTIVE_MATCH' ? success : deny;
      if (endpoint === 'FAPI-07' && matches(result, expected) && duration(result) && !result.transportError) {
        samples.get(group).push(result.durationMs);
        return true;
      }
      // Retain the original status/error/elapsed receipt only; never serialize body, headers or exception text.
      anomalies.push(Object.freeze({ group, round, endpoint: endpoint === 'FAPI-06' ? endpoint : 'FAPI-07',
        status: Number.isInteger(result?.status) && result.status >= 100
        && result.status <= 599 ? result.status : null, errorCode: enumCode.test(result?.errorCode ?? '') ? result.errorCode : null,
      durationMs: duration(result) ? result.durationMs : null,
      transportError: ['TIMEOUT', 'DISCONNECT', 'UNKNOWN'].includes(result?.transportError) ? result.transportError : null }));
      return false;
    },
    summary() {
      const groups = Object.fromEntries([...samples].map(([key, values]) => [key, timing(values)]));
      const control = groups.ACTIVE_MATCH;
      const subtract = (a, b) => a === null || b === null ? null : a - b;
      const differences = Object.fromEntries(B_GROUPS.slice(1).map((key) => [key, {
        p50VsControlMs: subtract(groups[key].p50Ms, control.p50Ms), p95VsControlMs: subtract(groups[key].p95Ms, control.p95Ms),
      }]));
      return { attempted: attempts.size, complete: anomalies.length === 0 && Object.values(groups).every(({ n }) => n === 10),
        groups, differences, anomalies: [...anomalies] };
    },
  });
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
  async function challenge(track, group, round) {
    const label = subject(track, group);
    let result;
    try { result = await adapter.challenge({ track, group }); } catch { result = { transportError: 'UNKNOWN' }; }
    if (round !== undefined && (!matches(result, success) || result?.challenge == null || result.transportError)) {
      stats.add(group, round, result, 'FAPI-06');
      record({ phase, action: 'ANOMALY', ...stats.summary().anomalies.at(-1) });
      requireB2(false, 'R08B2_TIMING_ANOMALY');
    }
    assertResult(result, success);
    requireB2(result.challenge !== undefined && result.challenge !== null, 'R08B2_CHALLENGE_MISSING');
    windows.observe(pair('CHALLENGE', label), { status: result.status });
    return result.challenge;
  }
  async function submit(track, group, challengeRef, expected, { round, inWindowReplay = false } = {}) {
    const label = subject(track, group);
    let result;
    try { result = await adapter.login({ track, group, challenge: challengeRef, inWindowReplay }); }
    catch { result = { transportError: 'UNKNOWN' }; }
    if (round !== undefined) {
      const accepted = stats.add(group, round, result);
      if (!accepted) record({ phase, action: 'ANOMALY', ...stats.summary().anomalies.at(-1) });
      requireB2(accepted, 'R08B2_TIMING_ANOMALY');
    }
    assertResult(result, expected);
    const refs = pair('ATTEMPT', label);
    if (expected === limited) {
      const [ip, user] = refs;
      requireB2(windows.snapshot(ip).count < 20 && windows.snapshot(user).count === 5, 'R08B2_USER_LIMIT_ATTRIBUTION');
      const wait = retryAfterMs(result.retryAfter);
      requireB2(wait >= 60_000 && result.userBucketVerified === true, 'R08B2_USER_LIMIT_ATTRIBUTION');
      windows.observe(refs, { status: 429, limitedBy: user, retryAfterMs: wait });
    } else windows.observe(refs, { status: result.status });
    if (expected === success) requireB2(await adapter.logout(result) === true, 'R08B2_TIMING_LOGOUT');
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
      const ref = await attempt('A', group, visual);
      if (round === 1) {
        await expectChallenge(ref, 'CONSUMED', true);
        await submit('A', group, ref, replay, { inWindowReplay: true });
        await expectChallenge(ref, 'CONSUMED', true);
      }
    }
    done(); await rest();
    await enter('A-W2');
    for (const group of A_GROUPS) await attempt('A', group, visual);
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
      for (let sample = 0; sample < 5; sample++) await attempt('A', group, visual);
      await expectChallenge(await attempt('A', group, limited), 'ISSUED');
    }
    await attempt('A', 'REVOKED', visual); // A 429 here would refute the USER-only attribution.
    done(); await rest();
    await enter('A-W4');
    for (const group of ['UNKNOWN', 'NOT_ENROLLED']) await attempt('A', group, visual);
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
        await attempt('B', group, expected, round === 0 ? undefined : { round });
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
    done();
    return { completed, statistics: stats.summary() };
  } catch (error) {
    record({ phase, action: 'STOP', code: /^R08B2_[A-Z_]{1,60}$/u.test(error?.code ?? '') ? error.code : 'R08B2_STAGE_FAILED',
      statistics: stats.summary() });
    throw error;
  }
}
