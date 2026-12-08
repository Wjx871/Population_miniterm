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
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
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

async function runSyntheticTrial(page, action, expectedResult) {
  await page.locator(action === 'TURN_LEFT' ? '#dir-left' : '#dir-right').click();
  await page.locator('#start').click();
  await waitState(page, 'CONFIRM');
  assert.equal(await page.locator('#progress').getAttribute('data-count'), '6');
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
  let proxy;
  let browser;
  const screenshots = [];

  try {
    bridge = await startDiagnosticsBridge({ port: 0, upstream: fixture.url, token, mode: 'exploratory', allowCamera: false });
    proxy = await rejectProxy();
    const loopback = new URL(bridge.origin);
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: [
        `--proxy-server=${proxy.origin}`,
        `--proxy-bypass-list=<-loopback>;${loopback.host}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-background-networking',
        '--disable-quic',
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1080 },
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    const external = [];
    const sensitive = [];
    context.on('request', (req) => {
      const url = new URL(req.url());
      if (url.origin !== bridge.origin && !['blob:', 'data:'].includes(url.protocol)) external.push(url.origin);
      if (req.headers()['x-face-diag-token'] || req.headers().authorization || req.url().includes(token)) sensitive.push('TOKEN');
    });
    await context.route('**/*', (route) => (
      new URL(route.request().url()).origin === bridge.origin ? route.continue() : route.abort('blockedbyclient')
    ));
    await context.addInitScript(() => {
      globalThis.workbenchAudit = { cameraCalls: 0, csp: [] };
      addEventListener('securitypolicyviolation', (e) => globalThis.workbenchAudit.csp.push(e.effectiveDirective));
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = () => {
          globalThis.workbenchAudit.cameraCalls++;
          return Promise.reject(new Error('CAMERA_FORBIDDEN'));
        };
      }
    });

    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('crash', () => pageErrors.push('PAGE_CRASH'));

    await page.goto(bridge.origin);
    await expect(page.locator('#mode-badge')).toContainText('EXPLORATORY');
    await expect(page.locator('#mode-notice')).toContainText('不计入正式检查点');
    await expect(page.locator('#evidence')).toContainText('exploratory/p2-d4-exploratory-');
    assert(await page.locator('#camera').isDisabled());

    // 1. Verify module navigation A / B / C / D (B/C/D must clearly indicate 待开发 with no fake controls)
    for (const [mod, expectedTitle] of [
      ['B_LIVENESS', '模块 B：主动与被动活体检测'],
      ['C_ENROLL_VERIFY', '模块 C：人脸登记与 1:1 身份核验'],
      ['D_FULL_AUTH_FLOW', '模块 D：完整认证业务链路测试'],
    ]) {
      await page.locator(`.nav-tab[data-module="${mod}"]`).click();
      await expect(page.locator('#module-placeholder-panel')).toBeVisible();
      await expect(page.locator('#module-placeholder-panel')).toContainText(expectedTitle);
      await expect(page.locator('#module-placeholder-panel')).toContainText('待开发');
      if (mod === 'B_LIVENESS' && screenshotDir) {
        await mkdir(screenshotDir, { recursive: true });
        const path = join(screenshotDir, 'p2-d4-workbench-module-b-placeholder.png');
        await page.screenshot({ path, fullPage: true });
        screenshots.push(path);
      }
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

    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
      const path = join(screenshotDir, 'p2-d4-workbench-module-a-exploratory.png');
      await page.screenshot({ path, fullPage: true });
      screenshots.push(path);
    }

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

    // 6. Verify explicit session close disables starting new trials
    await page.locator('#close-session').click();
    await expect(page.locator('#session-status-badge')).toContainText('CLOSED');
    assert(await page.locator('#start').isDisabled());

    // 7. Zero storage / zero camera / zero external / zero token exposure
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

    const ledgerRaw = await readFile(join(tempEvidenceRoot, 'yixun', 'p2-d4-evidence', bridge.evidenceId), 'utf8');
    const ledgerRows = ledgerRaw.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(ledgerRows[0].kind, 'SESSION_OPENED');
    assert.equal(ledgerRows.at(-1).kind, 'SESSION_CLOSED');
    assert.doesNotMatch(ledgerRaw, /rawPose|bbox|embedding|\/9j\//u);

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
      modulesChecked: ['A_POSE_CAPTURE', 'B_LIVENESS', 'C_ENROLL_VERIFY', 'D_FULL_AUTH_FLOW'],
      reloadVerified: true,
      sessionCloseVerified: true,
      storage,
      externalRequests: 0,
      pageErrors: 0,
      screenshots,
    };
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    try { await browser?.close(); } finally {
      try { await proxy?.close(); } finally {
        try { await bridge?.close(); } finally {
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
