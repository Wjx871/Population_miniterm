import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeR08B2Attempt, r08bRateScopeKey } from '../r08a/r08-mysql.mjs';

test('R08-B reads full production-compatible bucket keys and refuses non-fixture subjects', () => {
  const fixture = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
  const subject = 'r08b_a_0123456789abcdef_unknown';
  assert.equal(r08bRateScopeKey(fixture, 'LOGIN_ATTEMPT_IP', '127.0.0.1') ===
    'de0c5cc178411bfc428522dabf125c30b588b1ddf73d0230e2c847b46d6667e8', true);
  assert.equal(r08bRateScopeKey(fixture, 'LOGIN_ATTEMPT_USER', subject) ===
    '4c05e26e493a8acfe0d71732010a31aa60784361855ee8f378367904d76a2a92', true);
  assert.equal(r08bRateScopeKey(fixture, 'LOGIN_ATTEMPT_USER', subject) !==
    r08bRateScopeKey(fixture, 'LOGIN_CHALLENGE_USER', subject), true);
  for (const [scope, value] of [['LOGIN_ATTEMPT_IP', '127.0.0.2'], ['LOGIN_ATTEMPT_USER', 'population'],
    ['LOGIN_CHALLENGE_USER', subject + '_extra'], ['LOGIN_CHALLENGE_USER', ' ' + subject],
    ['REAUTH_USER', subject], ['LOGIN', subject]]) {
    assert.throws(() => r08bRateScopeKey(fixture, scope, value), { code: 'R08B2_RATE_SUBJECT_SCOPE' });
  }
  fixture.fill(0);
});

test('R08-B attempt snapshots require the registered isolated database handle', async () => {
  const forged = { mysql() { assert.fail('a caller-supplied database client was used'); } };
  await assert.rejects(observeR08B2Attempt(forged, {
    keyMaterial: Buffer.alloc(32, 1).toString('base64'), username: 'r08b_a_0123456789abcdef_unknown',
  }), { code: 'R08_DATABASE_HANDLE_REQUIRED' });
});
