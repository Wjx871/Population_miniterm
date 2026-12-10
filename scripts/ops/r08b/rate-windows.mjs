import { setTimeout as delay } from 'node:timers/promises';

export const LIMITS = Object.freeze({ LOGIN_CHALLENGE_IP: 30, LOGIN_CHALLENGE_USER: 10,
  LOGIN_ATTEMPT_IP: 20, LOGIN_ATTEMPT_USER: 5, REAUTH_USER: 5, REVOKE_USER: 5 });
export const WINDOW_MS = 60_000;
export const COOLDOWN_MS = 60_000;
export const SAFETY_MARGIN_MS = 2_000;
export const requireB2 = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }); };

export function verifyUserWindow(before, after, status, errorCode) {
  const elapsed = Date.parse(after?.dbNow ?? '') - Date.parse(before?.dbNow ?? '');
  requireB2(Number.isFinite(elapsed) && elapsed >= 0, 'R08B2_A_W3_DATABASE_CLOCK');
  requireB2(before.attemptCount === 5 && !before.locked && before.remainingWindowMs > 0
    && before.ipAttemptCount < LIMITS.LOGIN_ATTEMPT_IP && !before.ipLocked,
  'R08B2_A_W3_WINDOW_PRECONDITION');
  if (status === 422 && errorCode === 'NO_FACE') {
    // The actual database reservation happened between these two database observations.
    requireB2(elapsed >= before.remainingWindowMs, 'R08B2_PRODUCTION_USER_RATE_LIMIT_MISSING');
    throw Object.assign(new Error('R08B2_A_W3_WINDOW_EXPIRED'), { code: 'R08B2_A_W3_WINDOW_EXPIRED' });
  }
  requireB2(status === 429 && errorCode === 'RATE_LIMITED' && after.attemptCount === 5 && after.locked
    && before.ipAttemptCount === after.ipAttemptCount && !after.ipLocked, 'R08B2_USER_LIMIT_ATTRIBUTION');
}
const bucketKey = ({ scope, subject }) => {
  requireB2(Object.hasOwn(LIMITS, scope) && typeof subject === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/u.test(subject),
    'R08B2_INVALID_BUCKET');
  return `${scope}/${subject}`;
};

/** Client-side accounting. The response and database remain authoritative. Use logical, non-secret subjects. */
export function createRateWindows({ nowMs = () => performance.now(), sleepMs = delay } = {}) {
  const buckets = new Map();
  let last = -Infinity;
  function clock() {
    const now = nowMs();
    requireB2(Number.isFinite(now) && now >= 0 && now >= last, 'R08B2_CLOCK_INVALID');
    last = now;
    return now;
  }
  function snapshot(ref, now) {
    const entry = buckets.get(bucketKey(ref));
    const active = entry && now < Math.max(entry.windowEndsAt, entry.lockedUntil);
    return active ? { ...entry } : { count: 0, windowEndsAt: 0, lockedUntil: 0 };
  }
  function refs(values) {
    const unique = new Map(values.map((ref) => [bucketKey(ref), ref]));
    requireB2(unique.size === values.length, 'R08B2_DUPLICATE_BUCKET');
    return unique;
  }
  return Object.freeze({
    snapshot(ref) { return snapshot(ref, clock()); },
    observe(values, { status, retryAfterMs, limitedBy } = {}) {
      const now = clock();
      const unique = refs(values);
      requireB2(Number.isInteger(status) && status >= 100 && status <= 599, 'R08B2_RATE_RECEIPT');
      if (status === 429) {
        const key = bucketKey(limitedBy ?? {});
        requireB2(unique.has(key) && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0,
          'R08B2_RETRY_AFTER_REQUIRED');
        const entry = snapshot(limitedBy, now);
        entry.lockedUntil = Math.max(entry.windowEndsAt, entry.lockedUntil, now + retryAfterMs);
        buckets.set(key, entry);
        return;
      }
      const updates = [...unique].map(([key, ref]) => {
        const entry = snapshot(ref, now);
        requireB2(entry.count < LIMITS[ref.scope] && now >= entry.lockedUntil, 'R08B2_RATE_BUDGET_MISMATCH');
        // Start at receipt time, conservatively no earlier than the server reservation.
        return [key, { count: entry.count + 1, windowEndsAt: entry.windowEndsAt || now + WINDOW_MS, lockedUntil: 0 }];
      });
      for (const [key, entry] of updates) buckets.set(key, entry);
    },
    async wait(label) {
      const decidedAt = clock();
      const relevant = [...buckets].map(([bucket, entry]) => ({ bucket, ...entry,
        readyAt: Math.max(entry.windowEndsAt, entry.lockedUntil) + SAFETY_MARGIN_MS }))
        .filter((entry) => entry.readyAt > decidedAt);
      const resumeAt = Math.max(decidedAt, ...relevant.map((entry) => entry.readyAt));
      for (let now = decidedAt; now < resumeAt;) {
        await sleepMs(Math.ceil(resumeAt - now));
        const next = clock();
        requireB2(next > now, 'R08B2_CLOCK_STALLED');
        now = next;
      }
      return { label, decidedAt, resumeAt, waitedMs: clock() - decidedAt, buckets: relevant };
    },
  });
}

export function retryAfterMs(raw) {
  const seconds = typeof raw === 'string' && /^[1-9]\d{0,5}$/u.test(raw) ? Number(raw) : 0;
  requireB2(seconds > 0, 'R08B2_RETRY_AFTER_REQUIRED');
  return seconds * 1000;
}
