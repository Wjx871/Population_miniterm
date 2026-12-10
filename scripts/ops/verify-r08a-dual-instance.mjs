import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { assertPinnedImage, assertResourceBudget, assertSharedInstanceConfig, describeTransport, INFERENCE_IMAGE_ID,
  NGINX_IMAGE, PYTHON_IMAGE, renderR08Config, TARGET_SCHEMA, UPSTREAMS, VERSIONS } from './r08a/r08-config.mjs';
import { createOfflineRecoveryModel, RECOVERY_DIRECTORY, RECOVERY_NAME } from './r08a/dual-recovery.mjs';

function offlineCheck() {
  const active = renderR08Config();
  const backup = renderR08Config({ mode: 'active-backup', workerProcesses: 2 });
  for (const config of [active, backup]) {
    assert.equal([...config.matchAll(/location = \/api\/(?:auth|me)\/face\//gu)].length, 7);
    assert.equal([...config.matchAll(/client_max_body_size 3m;/gu)].length, 3);
    assert(!config.includes('@@'));
  }
  assert(active.includes(`${UPSTREAMS[1]} max_fails=0;`));
  assert(backup.includes(`${UPSTREAMS[1]} max_fails=0 backup;`));
  const imagePins = [NGINX_IMAGE, PYTHON_IMAGE, INFERENCE_IMAGE_ID].map(assertPinnedImage);
  // Recorded sizing inputs for plan validation only; these are not live host measurements.
  const sizing = assertResourceBudget({ availableMemoryBytes: 3444510720, availableDiskBytes: 18 * 1024 ** 3, swapTotalBytes: 0 });
  const shared = { expectedSchema: TARGET_SCHEMA, expectedServerUuid: randomUUID(), expectedDatadir: 'D:/synthetic/r08',
    jwtSecret: randomBytes(48).toString('base64url'), templateKeyVersion: 'fixture-v1',
    templateMasterKey: randomBytes(32).toString('base64'), templatePreviousKeys: '', rateLimitKey: randomBytes(32).toString('base64'),
    consentVersion: 'face-consent-v0.2', hikariMaxPoolSize: 12, revocationMode: 'DURABLE_DB_REQUIRED', redisEnabled: false,
    ...VERSIONS };
  const candidate = (i) => ({ ...shared, instanceId: randomUUID(), nodeId: `fixture-${i}`, pid: 100 + i,
    businessPort: 19080 + i, proofKey: randomBytes(32).toString('base64url'), configDigest: 'a'.repeat(64) });
  const nodes = [candidate(1), candidate(2)];
  const { requiredPoolSize } = assertSharedInstanceConfig(...nodes);
  assert.throws(() => assertSharedInstanceConfig(nodes[0], { ...nodes[1], expectedSchema: 'face_d2_app' }));

  const recovery = createOfflineRecoveryModel();
  const operation = recovery.begin({ route: 'PROXIED_DUAL', path: '/api/auth/face/login', step: 'D-08', nodes });
  assert.equal(recovery.status(), 'UNKNOWN');
  assert.throws(() => recovery.begin({}), { code: 'R08_RECOVERY_STATE_UNKNOWN' });
  assert.throws(() => recovery.reconcile(operation, { targetSchema: TARGET_SCHEMA, readOnlyStateVerified: true,
    dbStateVerified: true }), { code: 'R08_RECOVERY_DUAL_COMPLETION_UNVERIFIED' });
  assert.equal(recovery.status(), 'UNKNOWN');
  const transport = { runId: '0123456789abcdef', javaAPort: nodes[0].businessPort, javaBPort: nodes[1].businessPort };
  const schemeA = describeTransport(transport);
  const schemeB = describeTransport({ ...transport, scheme: 'B', streamLocalUnsupported: true });
  assert.equal(schemeA.bridge, null);
  assert.equal(schemeB.bridge.persistentBuffering, false);
  return {
    stage: 'R08-A1', evidenceLevel: 'E0', result: 'PASS', liveRun: 'NOT_RUN',
    checks: { templateModes: ['active-active', 'active-backup'], imagePins, sizing,
      sharedConfiguration: { schema: TARGET_SCHEMA, poolSize: requiredPoolSize, versions: VERSIONS },
      recovery: { path: `%LOCALAPPDATA%\\yixun\\${RECOVERY_DIRECTORY}\\${RECOVERY_NAME}`, unknownBlocksWrite: true,
        unverifiedCompletionStillLocked: true, fixture: 'IN_MEMORY' }, workerTopology: { schemeA, schemeB } },
  };
}

const args = process.argv.slice(2);
if (!args.length) {
  try { console.log(JSON.stringify(offlineCheck(), null, 2)); }
  catch { console.error(JSON.stringify({ result: 'FAIL', code: 'R08_OFFLINE_SELF_CHECK_FAILED', liveRun: 'NOT_RUN' })); process.exitCode = 1; }
} else {
  const reportBlocked = (code) => {
    console.error(JSON.stringify({ result: 'BLOCKED', code, liveRun: 'NOT_RUN' }));
    process.exitCode = 1;
  };
  if (process.env.R08_A2_AUTHORIZED !== '1') {
    reportBlocked('R08A2_AUTHORIZATION_REQUIRED');
  } else if (args.length !== 1 || !['--init-r08-db', '--run-stage-a', '--run-stage-b'].includes(args[0])) {
    reportBlocked('R08A2_EXPLICIT_STAGE_REQUIRED');
  } else if (!/^[a-f0-9]{40}$/u.test(process.env.R08_A2_FROZEN_SHA ?? '')) {
    reportBlocked('R08A2_FROZEN_SHA_REQUIRED');
  } else {
    try {
      const { runAuthorized } = await import('./r08a/r08-stage-b.mjs');
      process.exitCode = await runAuthorized(args[0]);
    } catch (error) {
      reportBlocked(/^R08[A-Z0-9_]{1,70}$/u.test(error?.code ?? '') ? error.code : 'R08A2_PREFLIGHT_FAILED');
    }
  }
}
