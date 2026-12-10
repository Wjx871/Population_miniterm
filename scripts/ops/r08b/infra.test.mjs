import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TARGET_SCHEMA, VERSIONS, assertSharedInstanceConfig } from '../r08a/r08-config.mjs';
import { startNode } from '../r08a/r08-stage-b.mjs';

const key = Buffer.alloc(32, 1).toString('base64');
const shared = {
  expectedSchema: TARGET_SCHEMA, expectedServerUuid: '00000000-0000-0000-0000-000000000001',
  expectedDatadir: 'D:/r08-offline-fixture', jwtSecret: 'offline-test-fixture-credential-only',
  templateKeyVersion: 'test-v1', templateMasterKey: key, templatePreviousKeys: '', rateLimitKey: key,
  consentVersion: 'face-consent-v0.2', revocationMode: 'DURABLE_DB_REQUIRED', redisEnabled: false,
  hikariMaxPoolSize: 12, ...VERSIONS,
};
const [a, b] = [1, 2].map((i) => ({ ...shared, instanceId: `00000000-0000-0000-0000-00000000000${i}`,
  nodeId: `node-${i}`, proofKey: Buffer.alloc(32, i).toString('base64url'), businessPort: 19080 + i, pid: 1200 + i }));

test('shared config includes an explicit, equal feature state and retains the legacy receipt shape', () => {
  assert(!Object.hasOwn(assertSharedInstanceConfig(a, b), 'faceAuthEnabled'));
  for (const value of [false, true]) {
    const receipt = assertSharedInstanceConfig({ ...a, faceAuthEnabled: value }, { ...b, faceAuthEnabled: value });
    assert.equal(receipt.faceAuthEnabled, value);
    assert(!JSON.stringify(receipt).includes(a.proofKey));
  }
  assert.throws(() => assertSharedInstanceConfig(a, { ...b, faceAuthEnabled: false }), /INVALID_R08_SHARED_CONFIG/u);
  assert.throws(() => assertSharedInstanceConfig({ ...a, faceAuthEnabled: true }, { ...b, faceAuthEnabled: false }),
    /R08_SHARED_CONFIG_MISMATCH/u);
  for (const value of [undefined, null, 'false', 0]) {
    assert.throws(() => assertSharedInstanceConfig({ ...a, faceAuthEnabled: value }, { ...b, faceAuthEnabled: value }),
      /INVALID_R08_SHARED_CONFIG/u);
  }
});

test('node launch options reject malformed requirements before creating resources', async () => {
  for (const options of [{ expectedInferencePort: '18870' }, { expectedInferencePort: 0 }, { expectedInferencePort: 65536 },
    { expectedFaceAuthEnabled: 'false' }, { requireHeapDumpDisabled: 1 }, { extraJvmFlags: '-XX:-HeapDumpOnOutOfMemoryError' },
    { extraJvmFlags: [null] }]) {
    await assert.rejects(startNode(options), { code: 'R08A2_JVM_START_OPTIONS' });
  }
});
