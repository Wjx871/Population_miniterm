/**
 * Isolated synthetic-only headless Chrome verification for the P2-D.4 Face Auth
 * Development Test Console (EXPLORATORY mode).
 *
 * - Never opens a real camera (getUserMedia is hard-blocked and asserted 0 calls).
 * - Never connects to Azure or any external origin (loopback + rejectProxy only).
 * - Uses a temporary LOCALAPPDATA directory so real local evidence is never polluted.
 * - Optionally captures synthetic-only UI screenshots when --screenshot-dir <dir> is passed.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { rejectProxy } from '../p2-d2-guide-assets/run_p2_d2_verification.mjs';
import { startDiagnosticsBridge, validateLoopbackUpstream } from './diag-bridge-server.mjs';

const PYTHON_CWD = fileURLToPath(new URL('../../../services/face-auth/', import.meta.url));
const WINDOWS_VENV = 'D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe';

async function startFixture(token) {
  const python = process.env.FACE_DIAG_PYTHON ?? (existsSync(WINDOWS_VENV) ? WINDOWS_VENV : 'python');
  const child = spawn(python, ['-B', '-m', 'tools.p2_d4_diagnostics.diag_server', '--synthetic-fixture', '--port', '0'], {
    cwd: PYTHON_CWD,
    env: { ...process.env, FACE_DIAG_TOKEN: token, PYTHONUNBUFFERED: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  let stopped = false;
  const exited = new Promise((r) => child.once('close', () => { stopped = true; r(); }));
  async function close() {
    if (!stopped) child.kill();
    let timer;
    try {
      await Promise.race([exited, new Promise((r) => { timer = setTimeout(r, 3000); })]);
      if (!stopped) { child.kill('SIGKILL'); await exited; }
    } finally { clearTimeout(timer); }
  }
  try {
    const url = await new Promise((resolveUrl, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('D4_FIXTURE_START_TIMEOUT')), 15_000);
      child.on('error', () => { clearTimeout(timeout); reject(new Error('D4_FIXTURE_SPAWN_FAILED')); });
      child.once('close', () => { clearTimeout(timeout); reject(new Error('D4_FIXTURE_EXITED')); });
      child.stdout.on('data', (chunk) => {
        output += chunk.toString('utf8');
        const match = /(?:^|\r?\n)(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\r?\n/u.exec(output);
        if (match) { clearTimeout(timeout); child.stdout.removeAllListeners('data'); child.stdout.resume(); resolveUrl(match[1]); }
      });
    });
    validateLoopbackUpstream(url);
    return { url, close };
  } catch (error) { await close(); throw error; }
}

async function waitState(page, expected) {
  const event = await page.waitForFunction((target) => {
    const actual = document.querySelector('#state')?.textContent;
    return (actual === target || ['ERROR', 'TIMEOUT'].includes(actual)) && { actual, hint: document.querySelector('#hint')?.dataset.code };
  }, expected, { timeout: 28_000 });
  const result = await event.jsonValue();
  assert.equal(result.actual, expected, `WORKBENCH_STATE_${result.actual}_${result.hint}_INSTEAD_OF_${expected}`);
}

function waitWorkbenchReceipt(page, action, timeout = 5000) {
  return page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === `/bridge/workbench/${action}`, { timeout });
}

async function runSyntheticTrial(page, action, expectedResult, { testType, frameCount = 6 } = {}) {
  if (testType) await page.locator('#test-type').selectOption(testType);
  if (action !== 'NONE') await page.locator(action === 'TURN_LEFT' ? '#dir-left' : '#dir-right').click();
  await page.locator('#start').click();
  await waitState(page, 'CONFIRM');
  assert.equal(await page.locator('#progress').getAttribute('data-count'), String(frameCount));
  if (testType) {
    await expect(page.locator('#test-type')).toBeDisabled();
    await expect(page.locator('.nav-tab[data-module="A_POSE_CAPTURE"]')).toBeDisabled();
  }
  assert.match(await page.locator('#preview').getAttribute('src'), /^blob:/u);
  await page.locator('#confirm').click();
  await waitState(page, 'RESULT');
  await expect(page.locator('#result-overall-badge')).toContainText(expectedResult);
  await expect.poll(() => page.workers().length, { timeout: 2000 }).toBe(0);
}

async function verify(screenshotDir) {
  const tempEvidenceRoot = await mkdtemp(join(tmpdir(), 'p2-d4-workbench-e2e-'));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tempEvidenceRoot;

  const token = randomBytes(32).toString('base64url');
  const fixture = await startFixture(token);
  let bridge;
  let r03Bridge;
  let r01ReviewBridge;
  let r01CaptureBridge;
  let padSafetyBridge;
  let proxy;
  let browser;
  const screenshots = [];

  try {
    bridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    r03Bridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    r01ReviewBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    r01CaptureBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    padSafetyBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    proxy = await rejectProxy();
    const allowedHosts = [bridge, r03Bridge, r01ReviewBridge, r01CaptureBridge, padSafetyBridge].map((b) => new URL(b.origin).host);
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: [
        `--proxy-server=${proxy.origin}`,
        `--proxy-bypass-list=<-loopback>;${allowedHosts.join(';')}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-background-networking',
        '--disable-quic',
      ],
    });
    const external = [];
    const sensitive = [];
    const pageErrors = [];
    async function openContext(origin) {
      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 1080 },
        serviceWorkers: 'block',
        acceptDownloads: false,
      });
      ctx.on('request', (req) => {
        const url = new URL(req.url());
        if (url.origin !== origin && !['blob:', 'data:'].includes(url.protocol)) external.push('NON_BRIDGE_REQUEST');
        if (req.headers()['x-face-diag-token'] || req.headers().authorization || req.url().includes(token)) sensitive.push('TOKEN');
      });
      await ctx.route('**/*', (route) => (
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient')
      ));
      await ctx.addInitScript(() => {
        globalThis.workbenchAudit = { cameraCalls: 0, csp: [] };
        addEventListener('securitypolicyviolation', (e) => globalThis.workbenchAudit.csp.push(e.effectiveDirective));
        if (navigator.mediaDevices) {
          navigator.mediaDevices.getUserMedia = () => {
            globalThis.workbenchAudit.cameraCalls++;
            return Promise.reject(new Error('CAMERA_FORBIDDEN'));
          };
        }
      });
      const p = await ctx.newPage();
      p.on('pageerror', () => pageErrors.push('UNHANDLED_PAGE_ERROR'));
      p.on('crash', () => pageErrors.push('PAGE_CRASH'));
      return [ctx, p];
    }
    const checkOnPageAudit = async (p) => {
      assert.deepEqual(await p.evaluate(() => globalThis.workbenchAudit), { cameraCalls: 0, csp: [] });
      assert(!(await p.content()).includes(token), 'WORKBENCH_TOKEN_IN_PAGE');
    };
    const [context, page] = await openContext(bridge.origin);

    await page.goto(bridge.origin);
    await expect(page.locator('#mode-badge')).toContainText('EXPLORATORY');
    await expect(page.locator('#mode-notice')).toContainText('不计入正式检查点');
    await expect(page.locator('#evidence')).toContainText('exploratory/p2-d4-exploratory-');
    assert(await page.locator('#camera').isDisabled());

    // 1. C and D remain placeholders; B is functional in this mode.
    for (const [mod, expectedTitle] of [
      ['C_ENROLL_VERIFY', '模块 C：人脸登记与 1:1 身份核验'],
      ['D_FULL_AUTH_FLOW', '模块 D：完整认证业务链路测试'],
    ]) {
      await page.locator(`.nav-tab[data-module="${mod}"]`).click();
      await expect(page.locator('#module-placeholder-panel')).toBeVisible();
      await expect(page.locator('#module-placeholder-panel')).toContainText(expectedTitle);
      await expect(page.locator('#module-placeholder-panel')).toContainText('待开发');
    }
    await page.locator('.nav-tab[data-module="A_POSE_CAPTURE"]').click();
    await expect(page.locator('#module-a-panel')).toBeVisible();

    // 2. Exploratory flow:
    //    #1 TURN_RIGHT (REJECT in synthetic fixture)
    //    #2 TURN_RIGHT operator-aborted (ABORTED, must not lock session)
    //    #3 TURN_LEFT (PASS)
    //    #4 TURN_LEFT (PASS, exceeding the old 2-submission preregistered cap)
    await runSyntheticTrial(page, 'TURN_RIGHT', 'REJECT');

    await page.locator('#dir-right').click();
    await page.locator('#start').click();
    await page.waitForFunction(() => document.querySelector('#trial-state')?.textContent === 'CAPTURING', null, { timeout: 15_000 });
    await page.locator('#cancel').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(2);

    await runSyntheticTrial(page, 'TURN_LEFT', 'PASS');
    await runSyntheticTrial(page, 'TURN_LEFT', 'PASS');
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(4);

    // 3. Verify structured result cards (latest #4 PASS), stats with explicit denominators, filtering, and row #1 (REJECT) detail drawer
    await expect(page.locator('#stats-card')).toContainText('66.7% (2 / 3)');
    await expect(page.locator('#stats-card')).toContainText('50.0% (2 / 4)');
    await expect(page.locator('#stats-card')).toContainText('不代表模型真实准确率');

    // Click the bottom row (#1 REJECT) so latest PASS card and historical REJECT detail are both visible in one screenshot
    await page.locator('#history-tbody tr.history-row').last().click();
    await expect(page.locator('#history-detail')).toBeVisible();
    await expect(page.locator('#history-detail')).toContainText('历史试次 #1 脱敏详情');

    // Verify filters
    await page.locator('#history-filters .filter-btn[data-filter="TURN_LEFT"]').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(2);
    await page.locator('#history-filters .filter-btn[data-filter="TURN_RIGHT"]').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(2);
    await page.locator('#history-filters .filter-btn[data-filter="PASS"]').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(2);
    await page.locator('#history-filters .filter-btn[data-filter="REJECT"]').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(1);
    await page.locator('#history-filters .filter-btn[data-filter="UNFINISHED"]').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(1);
    await page.locator('#history-filters .filter-btn[data-filter="ALL"]').click();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(4);

    // 5. Verify reload preserves history without resuming any trial
    await page.reload();
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(4);
    await expect(page.locator('#trial-state')).toHaveText('IDLE');

    // Same exploratory ledger contains A and all three B test types. Check scopes and all skipped gates.
    await page.locator('.nav-tab[data-module="B_LIVENESS"]').click();
    const getSummary = async () => JSON.parse(await page.locator('#result').textContent());
    const uploadCounts = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/bridge/diag/liveness/analyze') {
        uploadCounts.push(req);
      }
    });
    const b1 = 'B1_FULL_LIVENESS';
    const b2 = 'B2_PASSIVE_PAD_ONLY';
    const b3 = 'B3_ACTIVE_CONTINUITY';
    const scopes = {
      [b1]: 'FULL_LIVENESS_DIAGNOSTIC',
      [b2]: 'PAD_ONLY_DIAGNOSTIC',
      [b3]: 'ACTIVE_CONTINUITY_ONLY_DIAGNOSTIC',
    };
    await page.locator('#test-type').selectOption(b2);
    await expect(page.locator('#direction-controls')).toBeHidden();
    await expect(page.locator('#progress')).toHaveText('0 / 3');
    await expect(page.locator('#scenario')).toHaveValue('frontal-normal');
    let screenshot;
    const bCases = [];
    for (const [testType, action, status, frameCount] of [
      [b1, 'TURN_LEFT', 'PASS', 6], [b1, 'TURN_RIGHT', 'REJECT', 6],
      [b3, 'TURN_LEFT', 'PASS', 6], [b3, 'TURN_RIGHT', 'REJECT', 6],
      [b2, 'NONE', 'PASS', 3],
    ]) {
      await runSyntheticTrial(page, action, status, { testType, frameCount });
      const result = await getSummary();
      assert.equal(result.testType, testType);
      assert.equal(result.resultScope, scopes[testType]);
      assert.equal(result.fullLivenessChainCompleted, testType === b1 && status === 'PASS');
      assert.equal(result.fullAuthEligible, false);
      assert.equal(result.notProductionAuth, true);
      assert.equal(result.sampleMode, 'SYNTHETIC_FIXTURE');
      assert.equal(result.failureCategory, status === 'PASS' ? 'NONE' : 'REVERSE_TURN');
      const request = uploadCounts.at(-1);
      const parts = await new Request(request.url(), {
        method: 'POST', headers: { 'content-type': request.headers()['content-type'] }, body: request.postDataBuffer(),
      }).formData();
      assert.equal(parts.get('expectedAction'), action);
      assert.equal(parts.get('testType'), testType);
      assert.equal(parts.getAll('frames').length, frameCount);
      assert.equal(JSON.parse(parts.get('clientSummary')).length, frameCount);
      const skipped = testType === b2 ? ['directionAndAction', 'continuity', 'alignmentAndEmbedding']
        : testType === b3 ? ['passivePad', 'alignmentAndEmbedding'] : [];
      for (const gate of skipped) {
        assert.deepEqual(result.gates[gate], { status: 'NOT_RUN', notApplicable: true });
        await expect(page.locator(`.gate-card[data-gate="${gate}"]`)).toContainText('本专项未执行');
      }
      if (testType !== b1) await expect(page.locator('#result-scope')).toContainText('不等');
      if (testType !== b3 && status === 'PASS') {
        for (const model of ['fusion', 'minifasnetV1se', 'minifasnetV2']) {
          assert.deepEqual(result.gates.passivePad[model], { status: 'PASS', passedCount: frameCount, evaluatedCount: frameCount });
        }
        await expect(page.locator('#pad-model-summary')).toContainText('MiniFASNet V1SE');
        await expect(page.locator('#pad-model-summary')).toContainText('MiniFASNet V2');
      }
      bCases.push({ testType, action, status, frameCount, failureCategory: result.failureCategory, skipped });
    }
    assert.equal(uploadCounts.length, 5);
    await expect(page.locator('#stats-card')).toContainText(/不.{0,4}混合/u);
    await expect(page.locator('#history-test-filter')).toBeVisible();
    await page.locator('#history-test-filter').selectOption(b2);
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(1);
    await page.locator('#history-tbody tr.history-row').click();
    await expect(page.locator('#history-detail')).toContainText('MiniFASNet V1SE');
    if (screenshotDir) screenshot = await page.screenshot({ fullPage: true });
    await page.locator('#history-test-filter').selectOption('ALL');
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(9);

    // 6. Verify explicit session close disables starting new trials
    const closeReceipt = waitWorkbenchReceipt(page, 'session/close');
    await page.locator('#close-session').click();
    await expect(page.locator('#session-status-badge')).toContainText('CLOSED');
    assert(await page.locator('#start').isDisabled());
    assert((await closeReceipt).ok(), 'WORKBENCH_CLOSE_NOT_RECORDED');

    // 7. Additional targeted browser regressions for R01 / R03-2 / R03-3 on fresh isolated sessions
    // 7a. R03-2 + R03-3: cancel-then-immediate-start (stale abort/config immune) + pre-upload review failure (ABORTED, not UNKNOWN_RESULT)
    let r03Results;
    {
      const [r03Context, p] = await openContext(r03Bridge.origin);
      const r03AnalyzeCalls = [];
      r03Context.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin === r03Bridge.origin && req.method() === 'POST' && u.pathname === '/bridge/diag/analyze') {
          r03AnalyzeCalls.push(req.url());
        }
      });
      await p.goto(r03Bridge.origin);

      // R03-2: Hold first trial/abort response briefly while user cancels and immediately clicks start
      let delayedOnce = false;
      await p.route('**/bridge/workbench/trial/abort', async (route) => {
        if (!delayedOnce) {
          delayedOnce = true;
          await new Promise((r) => setTimeout(r, 250));
        }
        await route.continue();
      });
      await p.locator('#dir-left').click();
      await p.locator('#start').click();
      await p.waitForFunction(() => document.querySelector('#trial-state')?.textContent === 'CAPTURING', null, { timeout: 15_000 });
      await p.locator('#cancel').click();
      // Immediately start next trial before delayed abort response arrives
      await p.locator('#start').click();
      await waitState(p, 'CONFIRM');
      await p.locator('#confirm').click();
      await waitState(p, 'RESULT');
      await expect(p.locator('#result-overall-badge')).toContainText('PASS');
      await expect(p.locator('#history-tbody tr.history-row')).toHaveCount(2);

      // R03-3: Inject pre-upload review failure (createImageBitmap throws during REVIEWING)
      await p.locator('#dir-left').click();
      await p.locator('#start').click();
      await waitState(p, 'CONFIRM');
      const analyzeCountBeforeReviewFail = r03AnalyzeCalls.length;
      await p.evaluate(() => {
        const real = globalThis.createImageBitmap;
        globalThis.__restoreBitmap = () => { globalThis.createImageBitmap = real; };
        globalThis.createImageBitmap = async () => { throw new Error('INJECTED_REVIEW_DECODE_FAILURE'); };
      });
      await p.locator('#confirm').click();
      await expect(p.locator('#history-tbody tr.history-row')).toHaveCount(3);
      await expect(p.locator('#result-overall-badge')).toContainText('ABORTED');
      await expect(p.locator('#result-card')).toContainText('CLIENT_REVIEW_FAILED');
      assert.equal(r03AnalyzeCalls.length, analyzeCountBeforeReviewFail, 'R03_REVIEW_FAILURE_MUST_NOT_UPLOAD');

      // Restore decode and confirm Bridge trial lock was cleanly released -> next trial succeeds
      await p.evaluate(() => globalThis.__restoreBitmap());
      await runSyntheticTrial(p, 'TURN_LEFT', 'PASS');
      await expect(p.locator('#history-tbody tr.history-row')).toHaveCount(4);

      const r03Ledger = await readFile(join(tempEvidenceRoot, 'yixun', 'p2-d4-evidence', r03Bridge.evidenceId), 'utf8');
      const r03Rows = r03Ledger.trim().split('\n').map((l) => JSON.parse(l));
      assert(r03Rows.some((r) => r.kind === 'TRIAL_ABORTED' && r.stopReason === 'CLIENT_REVIEW_FAILED' && r.submitted === false && r.overallResult === 'ABORTED'));
      r03Results = { cancelThenImmediateStartPass: true, preUploadReviewFailureAbortedCleanly: true, nextTrialAfterReviewFailPass: true };
      await checkOnPageAudit(p);
      await r03Context.close();
    }

    // 7b. R01-a: Multi-face detected during post-encode JPEG review refuses upload and security-locks session
    {
      const [ctx, p] = await openContext(r01ReviewBridge.origin);
      const uploadCalls = [];
      ctx.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin === r01ReviewBridge.origin && req.method() === 'POST' && u.pathname === '/bridge/diag/analyze') uploadCalls.push(req.url());
      });
      await p.goto(r01ReviewBridge.origin);
      await p.locator('#dir-left').click();
      await p.locator('#start').click();
      await waitState(p, 'CONFIRM');

      // Hook newly created review Worker so its detect response reports faceCount: 2
      await p.evaluate(() => {
        const OrigWorker = globalThis.Worker;
        globalThis.Worker = class HookedWorker extends OrigWorker {
          set onmessage(fn) {
            if (typeof fn !== 'function') { super.onmessage = fn; return; }
            super.onmessage = (event) => {
              if (event?.data?.value && typeof event.data.value.faceCount === 'number') {
                const patched = {
                  ...event.data,
                  value: { faceCount: 2, bbox: null, rawPose: null, quality: { ok: false, code: 'MULTI_FACE' } },
                };
                fn({ data: patched });
                return;
              }
              fn(event);
            };
          }
          get onmessage() { return super.onmessage; }
        };
      });
      const reviewLockReceipt = waitWorkbenchReceipt(p, 'trial/abort', 20_000);
      await p.locator('#confirm').click();
      await expect(p.locator('#session-status-badge')).toContainText('LOCKED');
      await expect(p.locator('#session-status')).toContainText('BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
      assert(await p.locator('#start').isDisabled());
      assert.equal(uploadCalls.length, 0, 'R01_REVIEW_MULTIFACE_MUST_NOT_UPLOAD');
      assert((await reviewLockReceipt).ok(), 'R01_REVIEW_LOCK_NOT_RECORDED');
      const revLedger = await readFile(join(tempEvidenceRoot, 'yixun', 'p2-d4-evidence', r01ReviewBridge.evidenceId), 'utf8');
      const revRows = revLedger.trim().split('\n').map((l) => JSON.parse(l));
      assert(revRows.some((r) => r.kind === 'TRIAL_ABORTED' && r.stopReason === 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT' && r.stopPhase === 'REVIEWING'));
      assert(revRows.some((r) => r.kind === 'SESSION_CLOSED' && r.status === 'LOCKED' && r.reason === 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT'));
      await checkOnPageAudit(p);
      await ctx.close();
    }

    // Same R01 capture safety path for both the original A and the new PAD-only machine.
    for (const [captureBridge, padOnly] of [[r01CaptureBridge, false], [padSafetyBridge, true]]) {
      const [ctx, p] = await openContext(captureBridge.origin);
      const uploadCalls = [];
      ctx.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin === captureBridge.origin && req.method() === 'POST' &&
            ['/bridge/diag/analyze', '/bridge/diag/liveness/analyze'].includes(u.pathname)) uploadCalls.push(req.url());
      });
      await p.goto(captureBridge.origin);
      if (padOnly) {
        await p.locator('.nav-tab[data-module="B_LIVENESS"]').click();
        await p.locator('#test-type').selectOption(b2);
      }
      await p.locator('#scenario').selectOption('multi-face');
      const captureLockReceipt = waitWorkbenchReceipt(p, 'trial/abort', 20_000);
      await p.locator('#start').click();
      await expect(p.locator('#session-status-badge')).toContainText('LOCKED', { timeout: 20_000 });
      await expect(p.locator('#session-status')).toContainText('BYSTANDER_OR_UNAUTHORIZED_SUBJECT');
      assert(await p.locator('#start').isDisabled());
      assert.equal(uploadCalls.length, 0, 'R01_CAPTURE_MULTIFACE_MUST_NOT_UPLOAD');
      await expect.poll(() => p.workers().length, { timeout: 2000 }).toBe(0);
      assert((await captureLockReceipt).ok(), 'R01_CAPTURE_LOCK_NOT_RECORDED');
      const capLedger = await readFile(join(tempEvidenceRoot, 'yixun', 'p2-d4-evidence', captureBridge.evidenceId), 'utf8');
      const capRows = capLedger.trim().split('\n').map((l) => JSON.parse(l));
      assert(capRows.some((r) => r.kind === 'TRIAL_ABORTED' && r.stopReason === 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT'));
      assert(capRows.some((r) => r.kind === 'SESSION_CLOSED' && r.status === 'LOCKED' && r.reason === 'BYSTANDER_OR_UNAUTHORIZED_SUBJECT'));
      await checkOnPageAudit(p);
      await ctx.close();
    }

    // 8. Zero storage / zero camera / zero external / zero token exposure
    const storage = await page.evaluate(async () => ({
      localStorage: localStorage.length,
      sessionStorage: sessionStorage.length,
      indexedDB: (await indexedDB.databases()).length,
      cacheStorage: (await caches.keys()).length,
      cameraCalls: globalThis.workbenchAudit.cameraCalls,
      cspViolations: globalThis.workbenchAudit.csp,
    }));
    assert.deepEqual(storage, {
      localStorage: 0, sessionStorage: 0, indexedDB: 0, cacheStorage: 0, cameraCalls: 0, cspViolations: [],
    });
    assert.deepEqual(await context.cookies(), []);
    assert.deepEqual(external, []);
    assert.deepEqual(sensitive, []);
    assert.deepEqual(pageErrors, []);
    await checkOnPageAudit(page);

    const ledgerRaw = await readFile(join(tempEvidenceRoot, 'yixun', 'p2-d4-evidence', bridge.evidenceId), 'utf8');
    const ledgerRows = ledgerRaw.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(ledgerRows[0].kind, 'SESSION_OPENED');
    assert.equal(ledgerRows.at(-1).kind, 'SESSION_CLOSED');
    assert.doesNotMatch(ledgerRaw, /rawPose|bbox|embedding|\/9j\//u);
    assert(!ledgerRaw.includes(token));

    if (screenshot) {
      await mkdir(screenshotDir, { recursive: true });
      const path = join(screenshotDir, 'p2-e-workbench-module-b-synthetic.png');
      await writeFile(path, screenshot);
      screenshots.push(path);
    }

    await context.close();
    return {
      status: 'PASS',
      mode: 'EXPLORATORY',
      browser: browser.version(),
      trialsRecorded: 4,
      passCount: 2,
      rejectCount: 1,
      abortedCount: 1,
      decidedPassRate: '2 / 3 (66.7%)',
      overallSuccessRatio: '2 / 4 (50.0%)',
      moduleB: { trialsRecorded: bCases.length, cases: bCases, pooledRateSuppressed: true, padOnlyMultiFaceLockedWithoutUpload: true },
      modulesChecked: ['A_POSE_CAPTURE', 'B_LIVENESS', 'C_ENROLL_VERIFY', 'D_FULL_AUTH_FLOW'],
      reloadVerified: true,
      sessionCloseVerified: true,
      targetedRegressions: {
        ...r03Results,
        r01PostEncodeReviewMultiFaceLock: true,
        r01LiveCaptureMultiFaceAutoLock: true,
      },
      storage,
      externalRequests: 0,
      browserTokenExposures: 0,
      pageErrors: 0,
      screenshots,
    };
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    try { await browser?.close(); } finally {
      try { await proxy?.close(); } finally {
        try { await Promise.allSettled([bridge?.close(), r03Bridge?.close(), r01ReviewBridge?.close(), r01CaptureBridge?.close(), padSafetyBridge?.close()]); } finally {
          await fixture.close();
          await rm(tempEvidenceRoot, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }
}

let screenshotDir = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--screenshot-dir' && args[i + 1]) screenshotDir = resolve(args[++i]);
}

try {
  console.log(JSON.stringify(await verify(screenshotDir), null, 2));
} catch (error) {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
}
