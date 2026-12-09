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
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { rejectProxy } from '../p2-d2-guide-assets/run_p2_d2_verification.mjs';
import { startDiagnosticsBridge, validateLoopbackUpstream } from './diag-bridge-server.mjs';
import { DIAGNOSTIC_RULE_POSE, DIAGNOSTIC_RULE_STRICT } from './diag-stats.mjs';

const PYTHON_CWD = fileURLToPath(new URL('../../../services/face-auth/', import.meta.url));
const WINDOWS_VENV = 'D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe';

async function startFixture(token, diagnosticRuleVersion = DIAGNOSTIC_RULE_STRICT) {
  const python = process.env.FACE_DIAG_PYTHON ?? (existsSync(WINDOWS_VENV) ? WINDOWS_VENV : 'python');
  const child = spawn(python, ['-B', '-m', 'tools.p2_d4_diagnostics.diag_server', '--synthetic-fixture', '--port', '0',
    '--diagnostic-rule-version', diagnosticRuleVersion], {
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

// Vary only the synthetic client observation on the test-side upstream hop.
// The original browser JPEGs, gates, Python comparison and template store all run unchanged.
async function startPoseUpstream(fixture, token) {
  const uploads = [];
  const failures = [];
  let axes = [];
  const POST_ROUTES = new Set([
    '/diag/v1/analyze', '/diag/v1/liveness/analyze',
    '/diag/v1/identity/template/enroll', '/diag/v1/identity/template/verify',
  ]);
  const ROUTES = new Set([
    ...POST_ROUTES, '/diag/v1/health', '/diag/v1/identity/template/status', '/diag/v1/identity/template/clear',
  ]);
  const server = createServer(async (req, res) => {
    const requestUrl = new URL(req.url, fixture.url);
    const path = requestUrl.pathname;
    const allowedQuery = !requestUrl.search || (path === '/diag/v1/identity/template/status'
      && /^\?sessionId=[a-f\d-]{36}$/u.test(requestUrl.search));
    if (req.headers['x-face-diag-token'] !== token || requestUrl.origin !== fixture.url || !ROUTES.has(path) || !allowedQuery) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    try {
      const headers = { 'X-Face-Diag-Token': token };
      let body;
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks);
        headers['Content-Type'] = req.headers['content-type'];
        if (POST_ROUTES.has(path)) {
          const form = await new Response(body, { headers }).formData();
          const rows = JSON.parse(form.get('clientSummary'));
          const changed = [...axes];
          if (changed.length) {
            const middle = rows[2];
            assert.equal(rows.length, 6);
            assert.equal(middle.stageClass, 'TARGET_TURN');
            assert(middle.rawPose.yaw > 0);
            if (changed.includes('stageClass')) middle.stageClass = 'INTERMEDIATE';
            if (changed.includes('directionSign')) middle.rawPose.yaw = -middle.rawPose.yaw;
            form.set('clientSummary', JSON.stringify(rows));
            body = form;
            delete headers['Content-Type'];
          }
          uploads.push({ route: path, axes: changed, frameCount: rows.length });
        }
      }
      const upstream = await fetch(requestUrl, { method: req.method, headers, body, redirect: 'error' });
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      failures.push(error);
      res.writeHead(500, { 'Content-Type': 'application/json' }).end('{}');
    }
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`, uploads, failures,
    vary(...selectedAxes) { axes = selectedAxes; },
    close() {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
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
  let poseFixture;
  let poseUpstream;
  let poseBridge;
  let mismatchBridge;
  let bridge;
  let r03Bridge;
  let r01ReviewBridge;
  let r01CaptureBridge;
  let padSafetyBridge;
  let identitySafetyBridge;
  let cameraScopeBridge;
  let mockHealthServer;
  let proxy;
  let browser;
  const screenshots = [];

  try {
    bridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    poseFixture = await startFixture(token, DIAGNOSTIC_RULE_POSE);
    poseUpstream = await startPoseUpstream(poseFixture, token);
    poseBridge = await startDiagnosticsBridge({
      port: 0, upstream: poseUpstream.url, token, mode: 'exploratory', diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE,
    });
    mismatchBridge = await startDiagnosticsBridge({
      port: 0, upstream: fixture.url, token, mode: 'exploratory', diagnosticRuleVersion: DIAGNOSTIC_RULE_POSE,
    });
    r03Bridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    r01ReviewBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    r01CaptureBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    padSafetyBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    identitySafetyBridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    // Exercise the real-input UI controls with a fake health endpoint and a
    // programmatic preview stream; this server never accepts an image upload.
    let unexpectedCameraUpstreamRequests = 0;
    mockHealthServer = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers['x-face-diag-token'] !== token) {
        res.writeHead(401).end('{}');
      } else if (req.method === 'GET' && req.url === '/diag/v1/health') {
        res.end(JSON.stringify({ status: 'UP', mode: 'ISOLATED_MODELS', diagnosticRuleVersion: DIAGNOSTIC_RULE_STRICT }));
      } else if (req.method === 'POST' && req.url === '/diag/v1/identity/template/clear') {
        req.resume();
        res.end('{"status":"NO_TEMPLATE"}');
      } else {
        unexpectedCameraUpstreamRequests++;
        res.writeHead(400).end('{}');
      }
    });
    await new Promise((done, reject) => {
      mockHealthServer.once('error', reject);
      mockHealthServer.listen(0, '127.0.0.1', done);
    });
    cameraScopeBridge = await startDiagnosticsBridge({
      port: 0,
      upstream: `http://127.0.0.1:${mockHealthServer.address().port}`,
      token,
      mode: 'exploratory',
      allowCamera: true,
    });
    proxy = await rejectProxy();
    const allowedHosts = [bridge, poseBridge, mismatchBridge, r03Bridge, r01ReviewBridge, r01CaptureBridge,
      padSafetyBridge, identitySafetyBridge, cameraScopeBridge]
      .map((b) => new URL(b.origin).host);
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
    await expect(page.locator('#session-controls')).toBeVisible();
    await expect(page.locator('#new-session')).toBeDisabled();
    await expect(page.locator('#mode-notice')).toContainText('不计入正式检查点');
    await expect(page.locator('#evidence')).toContainText('exploratory/p2-d4-exploratory-');
    assert(await page.locator('#camera').isDisabled());

    // 1. D remains a placeholder; B and C only open in exploratory mode.
    for (const [mod, expectedTitle] of [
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
    await page.locator('#history-test-filter').selectOption('ALL');
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(9);

    const c1 = 'C1_TEMPORARY_ENROLL';
    const c2 = 'C2_IDENTITY_VERIFY';
    const cCases = [];
    const cRequests = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/identity\/template\/(enroll|verify)$/u.test(new URL(request.url()).pathname)) {
        cRequests.push(request);
      }
    });
    await page.locator('.nav-tab[data-module="C_ENROLL_VERIFY"]').click();
    await expect(page.locator('#identity-test-type')).toBeVisible();
    async function identityTrial(type, sample, action, outcome, replacement = false) {
      await page.locator('#identity-test-type').selectOption(type);
      await page.locator('#scenario').selectOption(sample);
      if (replacement) {
        await expect(page.locator('#start')).toBeDisabled();
        await page.locator('#identity-replace').check();
      }
      await runSyntheticTrial(page, action, ['MATCH', 'ENROLL_SUCCESS'].includes(outcome) ? 'PASS' : 'REJECT');
      const result = await getSummary();
      const compared = ['MATCH', 'NO_MATCH'].includes(outcome);
      assert.equal(result.testType, type);
      assert.equal(result.identityOutcome, outcome);
      assert.equal(result.identityComparisonStatus, compared ? 'RAN' : 'NOT_RUN');
      assert.equal(result.fullAuthEligible, false);
      assert.equal(result.notProductionAuth, true);
      assert.equal(result.versions.modelVersion, 'fixture-bundle-1');
      assert.equal(result.versions.modelBundleVersion, 'fixture-bundle-1');
      assert.equal(result.workbenchTrial.identityOutcome, outcome);
      await expect(page.locator('#identity-outcome')).toContainText(outcome);
      await expect(page.locator('#identity-comparison-status')).toContainText(compared ? 'RAN' : 'NOT_RUN');
      if (outcome === 'LIVENESS_REJECTED') {
        assert.equal(result.fullLivenessChainCompleted, false);
        assert.equal(result.failureCategory, 'REVERSE_TURN');
      }
      const request = cRequests.at(-1);
      const parts = await new Request(request.url(), {
        method: 'POST', headers: { 'content-type': request.headers()['content-type'] }, body: request.postDataBuffer(),
      }).formData();
      assert.equal(parts.getAll('frames').length, 6);
      assert.equal(JSON.parse(parts.get('clientSummary')).length, 6);
      assert.deepEqual(new Set(parts.keys()), new Set(['expectedAction', 'frames', 'clientSummary']));
      assert.equal(parts.get('expectedAction'), action);
      assert.equal(request.headers()['x-d4-replace-existing'], type === c1 ? String(replacement) : undefined);
      cCases.push({ testType: type, outcome, comparisonStatus: result.identityComparisonStatus });
      return result;
    }
    await identityTrial(c2, 'identity-a', 'TURN_LEFT', 'NO_TEMPLATE');
    const a = await identityTrial(c1, 'identity-a', 'TURN_LEFT', 'ENROLL_SUCCESS');
    assert.match(a.templateId, /^[a-f0-9]{32}$/u);
    assert.equal((await identityTrial(c2, 'identity-a', 'TURN_LEFT', 'MATCH')).templateId, a.templateId);
    await identityTrial(c2, 'identity-b', 'TURN_LEFT', 'NO_MATCH');
    await identityTrial(c2, 'identity-a', 'TURN_RIGHT', 'LIVENESS_REJECTED');
    await identityTrial(c1, 'identity-b', 'TURN_RIGHT', 'LIVENESS_REJECTED', true);
    await expect(page.locator('#identity-template-status')).toHaveAttribute('data-status', 'TEMPLATE_ACTIVE');
    await expect(page.locator('#identity-template-meta')).toContainText(a.templateId);
    const b = await identityTrial(c1, 'identity-b', 'TURN_LEFT', 'ENROLL_SUCCESS', true);
    assert.notEqual(b.templateId, a.templateId);
    assert.equal((await identityTrial(c2, 'identity-b', 'TURN_LEFT', 'MATCH')).templateId, b.templateId);
    await identityTrial(c2, 'identity-a', 'TURN_LEFT', 'NO_MATCH');
    await page.locator('#history-test-filter').selectOption(c2);
    await page.locator('#history-identity-filter').selectOption('MATCH');
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(2);
    if (screenshotDir) screenshot = await page.screenshot({ fullPage: true });
    await page.locator('#history-identity-filter').selectOption('ALL');
    await page.locator('#history-test-filter').selectOption('ALL');
    const clearReceipt = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/bridge/diag/identity/template/clear');
    await page.locator('#identity-template-clear').click();
    assert((await clearReceipt).ok());
    await identityTrial(c2, 'identity-a', 'TURN_LEFT', 'NO_TEMPLATE');
    assert.equal(cRequests.length, 10);
    const history = await page.evaluate(() => fetch('/bridge/workbench/history').then((r) => r.json()));
    assert.equal(history.stats.decidedPassRate, null);
    const identity = history.stats.identityStats;
    assert.equal(identity.enrollTotal, 3);
    assert.equal(identity.enrollSuccessCount, 2);
    assert.equal(identity.enrollLivenessRejectedCount, 1);
    assert.equal(identity.verifyTotal, 7);
    assert.equal(identity.verifyComparedCount, 4);
    assert.equal(identity.verifyNotRunCount, 3);
    assert.equal(identity.matchCount, 2);
    assert.equal(identity.noMatchCount, 2);
    assert.equal(identity.livenessRejectedCount, 1);
    assert.equal(identity.noTemplateCount, 2);
    assert.equal(identity.verifyMatchRate, 0.5);
    assert.equal(identity.templateClearCount, 1);

    const r03PoseCases = [];
    {
      const [poseContext, p] = await openContext(poseBridge.origin);
      await p.goto(poseBridge.origin);
      await expect(p.locator('#meta-diagnostic-rule')).toHaveText(DIAGNOSTIC_RULE_POSE);
      await expect(p.locator('#diagnostic-rule-status')).toHaveAttribute('data-status', 'CONFIGURED');
      const health = p.waitForResponse((r) => new URL(r.url()).pathname === '/bridge/diag/health');
      await p.locator('#check-health').click();
      assert.equal((await (await health).json()).diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);

      async function poseTrial({ testType, stage, direction, overall, identityOutcome, sample }) {
        const module = testType === 'A_POSE_CAPTURE' ? testType : identityOutcome ? 'C_ENROLL_VERIFY' : 'B_LIVENESS';
        await p.locator(`.nav-tab[data-module="${module}"]`).click();
        if (identityOutcome) {
          await p.locator('#identity-test-type').selectOption(testType);
          await p.locator('#scenario').selectOption(sample);
        }
        const padOnly = testType === b2;
        poseUpstream.vary(...[...(stage ? ['stageClass'] : []), ...(direction ? ['directionSign'] : [])]);
        await runSyntheticTrial(p, padOnly ? 'NONE' : 'TURN_LEFT', overall, {
          testType: module === 'B_LIVENESS' ? testType : undefined, frameCount: padOnly ? 3 : 6,
        });
        const receipt = JSON.parse(await p.locator('#result').textContent());
        const trial = receipt.workbenchTrial;
        const strict = testType === 'A_POSE_CAPTURE';
        const warning = !strict && (stage || direction);
        const fullLiveness = ![b2, b3].includes(testType);
        assert.equal(trial.diagnosticRuleVersion, DIAGNOSTIC_RULE_POSE);
        assert.equal(trial.backendGateOutcome, 'PASS');
        assert.equal(trial.overallResult, overall);
        assert.equal(trial.comparison.faceCount.match, padOnly ? 3 : 6);
        if (!padOnly) {
          assert.equal(receipt.sameFrameComparison.frames[2].stageClassMatches, !stage);
          assert.equal(receipt.sameFrameComparison.frames[2].directionSignMatches, !direction);
        }
        assert.equal(trial.poseDiagnostic.hasWarning, Boolean(warning));
        if (strict) assert.equal(trial.outcome, 'SAME_FRAME_DISAGREEMENT');
        if (identityOutcome) {
          const compared = ['MATCH', 'NO_MATCH'].includes(identityOutcome) ? 'RAN' : 'NOT_RUN';
          assert.equal(receipt.identityOutcome, identityOutcome);
          assert.equal(trial.identityOutcome, identityOutcome);
          assert.equal(trial.identityComparisonStatus, compared);
          await expect(p.locator('#identity-outcome')).toHaveText(identityOutcome);
          await expect(p.locator('#identity-comparison-status')).toHaveText(compared);
        }
        const card = p.locator('#result-card');
        await expect(card.locator('.result-versions')).toContainText(trial.diagnosticRuleVersion);
        await expect(card.locator('.backend-outcome')).toHaveAttribute('data-gate-outcome', 'PASS');
        await expect(card.locator('.backend-outcome')).toHaveAttribute('data-full-liveness',
          fullLiveness ? 'COMPLETED' : 'NOT_APPLICABLE');
        await expect(card.locator('[data-axis="faceCount"]')).toHaveAttribute('data-status', 'MATCH');
        for (const [field, differs] of [['stageClass', stage], ['directionSign', direction]]) {
          await expect(card.locator(`[data-axis="${field}"]`)).toHaveAttribute('data-status',
            padOnly ? 'NOT_APPLICABLE' : differs ? strict ? 'BLOCK' : 'WARNING' : 'MATCH');
        }
        r03PoseCases.push({ testType, overall, poseWarning: Boolean(warning),
          ...(identityOutcome ? { identityOutcome, comparisonStatus: trial.identityComparisonStatus } : {}) });
        return trial;
      }

      await poseTrial({ testType: 'A_POSE_CAPTURE', stage: true, direction: true, overall: 'REJECT' });
      await poseTrial({ testType: b1, stage: true, direction: true, overall: 'PASS' });
      await poseTrial({ testType: b2, overall: 'PASS' });
      await poseTrial({ testType: b3, direction: true, overall: 'PASS' });
      const registered = await poseTrial({ testType: c1, stage: true, overall: 'PASS',
        identityOutcome: 'ENROLL_SUCCESS', sample: 'identity-a' });
      assert.match(registered.templateId, /^[a-f0-9]{32}$/u);
      const matched = await poseTrial({ testType: c2, stage: true, direction: true, overall: 'PASS',
        identityOutcome: 'MATCH', sample: 'identity-a' });
      assert.equal(matched.templateId, registered.templateId);
      await poseTrial({ testType: c2, stage: true, direction: true, overall: 'REJECT',
        identityOutcome: 'NO_MATCH', sample: 'identity-b' });
      assert.equal(poseUpstream.uploads.length, r03PoseCases.length);
      assert.deepEqual(poseUpstream.failures, []);

      await expect(p.locator('#history-tbody tr.history-row')).toHaveCount(r03PoseCases.length);
      await p.locator(`#history-tbody tr[data-trial-key="${registered.trialId}"]`).click();
      const detail = p.locator('#history-detail');
      await expect(detail.locator('.result-versions')).toContainText(DIAGNOSTIC_RULE_POSE);
      await expect(detail.locator('.backend-outcome')).toHaveAttribute('data-full-liveness', 'COMPLETED');
      await expect(detail.locator('[data-axis="stageClass"]')).toHaveAttribute('data-status', 'WARNING');
      await expect(detail.locator('[data-axis="directionSign"]')).toHaveAttribute('data-status', 'MATCH');
      await expect(detail.locator('.identity-outcome-grid')).toHaveAttribute('data-identity-outcome', 'ENROLL_SUCCESS');
      await expect(detail.locator('.identity-outcome-grid')).toHaveAttribute('data-comparison-status', 'NOT_RUN');
      await expect(p.locator('#identity-outcome')).toHaveText('NO_MATCH');
      await expect(p.locator('#identity-comparison-status')).toHaveText('RAN');
      await expect(p.locator('#stats-mixed-scopes')).toContainText('专项');
      await expect(p.locator('#stats-by-diagnostic-rule')).toContainText(DIAGNOSTIC_RULE_POSE);
      for (const [key, count] of Object.entries({
        poseDiagnosticWarningCount: 5, stageClassDisagreementCount: 4, directionSignDisagreementCount: 4,
        sameFrameDisagreementCount: 1, gateFailedCount: 0, identityNoMatchCount: 1,
        protocolErrorCount: 0, upstreamUnavailableCount: 0, unresolvedUnknownResultCount: 0,
      })) {
        await expect(p.locator(`#stats-diagnostic-counts [data-metric="${key}"] .kv-value`)).toHaveText(String(count));
      }
      await checkOnPageAudit(p);
      await poseContext.close();
    }
    {
      const [mismatchContext, p] = await openContext(mismatchBridge.origin);
      await p.goto(mismatchBridge.origin);
      await expect(p.locator('#meta-diagnostic-rule')).toHaveText(DIAGNOSTIC_RULE_POSE);
      const health = p.waitForResponse((r) => new URL(r.url()).pathname === '/bridge/diag/health');
      await p.locator('#check-health').click();
      assert.equal((await health).status(), 502);
      await expect(p.locator('#diagnostic-rule-status')).toHaveAttribute('data-status', 'MISMATCH');
      await expect(p.locator('#diagnostic-rule-status')).toContainText('DIAGNOSTIC_RULE_VERSION_MISMATCH');
      await checkOnPageAudit(p);
      await mismatchContext.close();
    }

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
      await expect(p.locator('#new-session')).toBeDisabled();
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
    for (const [captureBridge, specialty] of [[r01CaptureBridge, 'A'], [padSafetyBridge, 'B2'], [identitySafetyBridge, 'C']]) {
      const [ctx, p] = await openContext(captureBridge.origin);
      const uploadCalls = [];
      ctx.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin === captureBridge.origin && req.method() === 'POST' &&
            ['/bridge/diag/analyze', '/bridge/diag/liveness/analyze', '/bridge/diag/identity/template/enroll',
              '/bridge/diag/identity/template/verify'].includes(u.pathname)) uploadCalls.push(req.url());
      });
      await p.goto(captureBridge.origin);
      if (specialty === 'B2') {
        await p.locator('.nav-tab[data-module="B_LIVENESS"]').click();
        await p.locator('#test-type').selectOption(b2);
      }
      if (specialty === 'C') await p.locator('.nav-tab[data-module="C_ENROLL_VERIFY"]').click();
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
    assert.doesNotMatch(ledgerRaw, /rawPose|bbox|embedding|\/9j\/|"(?:score|similarity|distance|cosine|vector|plaintext|templateBytes)"/u);
    assert.equal(ledgerRows.filter((row) => row.kind === 'TEMPLATE_CLEARED').length, 1);
    assert(!ledgerRaw.includes(token));

    // A normal close can open a clean session without restarting the isolated Bridge.
    const oldConfig = await page.evaluate(() => fetch('/bridge/config').then((r) => r.json()));
    await page.locator('#session-ttl-min').fill('15');
    await page.locator('#session-max-trials').fill('10');
    const nextReceipt = waitWorkbenchReceipt(page, 'session/new');
    await page.locator('#new-session').click();
    assert((await nextReceipt).ok(), 'WORKBENCH_NEW_SESSION_NOT_RECORDED');
    await expect(page.locator('#session-status-badge')).toContainText('ACTIVE');
    await expect(page.locator('#history-tbody tr.history-row')).toHaveCount(0);
    await expect(page.locator('#new-session')).toBeDisabled();
    const newConfig = await page.evaluate(() => fetch('/bridge/config').then((r) => r.json()));
    assert.notEqual(newConfig.evidenceId, oldConfig.evidenceId);
    assert.notEqual(newConfig.workbench.sessionId, oldConfig.workbench.sessionId);
    assert.equal(newConfig.workbench.maxTrials, 10);
    assert.deepEqual(newConfig.workbench.trials, []);
    assert.equal((await readFile(join(tempEvidenceRoot, 'yixun', 'p2-d4-evidence', oldConfig.evidenceId), 'utf8')), ledgerRaw);
    await checkOnPageAudit(page);

    const [cameraContext, cameraPage] = await openContext(cameraScopeBridge.origin);
    await cameraPage.goto(cameraScopeBridge.origin);
    await expect(cameraPage.locator('#scope-self-only')).toBeVisible();
    await expect(cameraPage.locator('#open-preview')).toBeDisabled();
    await expect(cameraPage.locator('#start-camera-trial')).toBeDisabled();
    await checkOnPageAudit(cameraPage);
    await cameraPage.evaluate(() => {
      globalThis.fakePreview = { calls: 0, tracks: [] };
      navigator.mediaDevices.getUserMedia = () => {
        globalThis.fakePreview.calls++;
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 240;
        const stream = canvas.captureStream(30);
        const tracks = stream.getTracks();
        globalThis.fakePreview.tracks = tracks;
        const timer = setInterval(() => canvas.getContext('2d').fillRect(0, 0, 4, 4), 25);
        const track = tracks[0];
        const stop = track.stop.bind(track);
        track.stop = () => { clearInterval(timer); stop(); };
        return Promise.resolve(stream);
      };
    });
    await cameraPage.locator('#scope-self-only').check();
    const scopeReceipt = waitWorkbenchReceipt(cameraPage, 'session/confirm-scope');
    await cameraPage.locator('#confirm-scope').click();
    assert((await scopeReceipt).ok(), 'WORKBENCH_SCOPE_NOT_RECORDED');
    await expect(cameraPage.locator('#open-preview')).toBeEnabled();
    await expect(cameraPage.locator('#start-camera-trial')).toBeDisabled();
    await cameraPage.locator('#open-preview').evaluate((el) => el.click());
    assert.equal(await cameraPage.evaluate(() => globalThis.fakePreview.calls), 0, 'SYNTHETIC_CLICK_MUST_NOT_OPEN_PREVIEW');
    await cameraPage.locator('#open-preview').click();
    await expect(cameraPage.locator('#camera-preview-status')).toHaveAttribute('data-state', 'OPEN');
    await expect(cameraPage.locator('#start-camera-trial')).toBeEnabled();
    assert.equal(await cameraPage.evaluate(() => globalThis.fakePreview.calls), 1);
    await cameraPage.locator('#close-preview').click();
    await expect(cameraPage.locator('#camera-preview-status')).toHaveAttribute('data-state', 'CLOSED');
    assert(await cameraPage.evaluate(() => globalThis.fakePreview.tracks.every((track) => track.readyState === 'ended')));
    const cameraConfig = await cameraPage.evaluate(() => fetch('/bridge/config').then((r) => r.json()));
    assert.equal(cameraConfig.operatorScope.confirmed, true);
    assert.deepEqual(cameraConfig.workbench.trials, []);
    await cameraPage.locator('#open-preview').click();
    await expect(cameraPage.locator('#camera-preview-status')).toHaveAttribute('data-state', 'OPEN');
    await cameraScopeBridge.close();
    await expect(cameraPage.locator('#camera-preview-status')).toHaveAttribute('data-state', 'CLOSED', { timeout: 4500 });
    assert(await cameraPage.evaluate(() => globalThis.fakePreview.tracks.every((track) => track.readyState === 'ended')));
    assert.equal(await cameraPage.evaluate(() => globalThis.fakePreview.calls), 2);
    await expect(cameraPage.locator('#start-camera-trial')).toBeDisabled();
    assert.equal(unexpectedCameraUpstreamRequests, 0);
    await checkOnPageAudit(cameraPage);
    await cameraContext.close();
    assert.deepEqual(external, []);
    assert.deepEqual(sensitive, []);
    assert.deepEqual(pageErrors, []);

    if (screenshot) {
      await mkdir(screenshotDir, { recursive: true });
      const path = join(screenshotDir, 'p2-f-workbench-module-c-synthetic.png');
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
      moduleC: { trialsRecorded: cCases.length, cases: cCases, identityStats: identity, multiFaceLockedWithoutUpload: true },
      r03PoseDiagnostics: { cases: r03PoseCases, configurationMismatchVisible: true },
      modulesChecked: ['A_POSE_CAPTURE', 'B_LIVENESS', 'C_ENROLL_VERIFY', 'D_FULL_AUTH_FLOW'],
      reloadVerified: true,
      sessionCloseVerified: true,
      newSessionIsolationVerified: true,
      newSessionSafetyLockVerified: true,
      operatorScopeAndManualPreviewVerifiedWithProgrammaticStream: true,
      previewReleasedAfterBridgeDisconnect: true,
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
        try { await Promise.allSettled([bridge?.close(), poseBridge?.close(), mismatchBridge?.close(), r03Bridge?.close(),
          r01ReviewBridge?.close(), r01CaptureBridge?.close(), padSafetyBridge?.close(), identitySafetyBridge?.close(),
          cameraScopeBridge?.close()]); } finally {
          mockHealthServer?.closeAllConnections();
          if (mockHealthServer?.listening) await new Promise((r) => mockHealthServer.close(r));
          await Promise.allSettled([fixture.close(), poseUpstream?.close(), poseFixture?.close()]);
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
