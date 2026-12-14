/** P2-D1 browser acceptance: real Java HTTP and disposable H2, synthetic frames only. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { rejectProxy } from '../p2-d2-guide-assets/run_p2_d2_verification.mjs';
import { startDiagnosticsBridge } from './diag-bridge-server.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const prefix = '/bridge/business';
const rule = 'p2-d4-strict-same-frame-v1';
const jwt = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u;
const redacted = '[REDACTED_IN_BRIDGE]';
const stepIds = Array.from({ length: 14 }, (_, i) => `D-${String(i + 1).padStart(2, '0')}`);
const windows = process.platform === 'win32';
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";
const asPowerShell = (text) => Buffer.from(text, 'utf16le').toString('base64');

function exited(child) {
  return new Promise((done) => {
    child.once('error', () => done(-1));
    child.once('close', (code) => done(code));
  });
}

async function waitFor(promise, ms, failure) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(failure)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function powershell(script, options) {
  return spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    asPowerShell(script)], { ...options, windowsHide: true, stdio: 'ignore' });
}

async function classpath(temp) {
  const path = join(temp, 'classpath.txt');
  const args = ['-o', '-q', '-DskipTests', 'test-compile', 'dependency:build-classpath',
    '-DincludeScope=test', `-Dmdep.outputFile=${path}`];
  const child = windows
    ? powershell(`& mvn.cmd ${args.map(psQuote).join(' ')}; exit $LASTEXITCODE`, { cwd: repo })
    : spawn('mvn', args, { cwd: repo, stdio: 'ignore' });
  assert.equal(await exited(child), 0, 'D1_OFFLINE_MAVEN_CLASSPATH_FAILED');
  const dependencies = (await readFile(path, 'utf8')).trim();
  assert(dependencies.length > 0, 'D1_EMPTY_CLASSPATH');
  return [resolve(repo, 'target/test-classes'), resolve(repo, 'target/classes'), dependencies].join(delimiter);
}

/** Start Java directly so there is no orphan Maven/Java process on stdin shutdown. */
async function startJava(temp, classPath, password, identitySecret) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|SPRING_|SERVER_|LOGGING_|DB_|REPLICA_|REDIS_|FACE_|JWT_)/iu.test(key)));
  const javaHome = process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', windows ? 'java.exe' : 'java');
  const child = spawn(javaHome && existsSync(javaHome) ? javaHome : 'java', ['-Djdk.httpclient.disableRetryConnect=true', '-cp', classPath,
    'com.wjx871.population.faceauth.IsolatedBusinessHarnessMain'], {
    cwd: temp, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = exited(child);
  const lines = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  let startupError = 'D1_JAVA_EXIT_BEFORE_READY';
  stderr.on('line', (line) => {
    if (line === 'P2_D1_HARNESS_REQUIRES_NO_ARGUMENTS_AND_NO_CONNECT_RETRY') startupError = 'D1_JAVA_ARGUMENTS_REJECTED';
    if (line.startsWith('Error: Could not find or load main class ')) startupError = 'D1_JAVA_MAIN_CLASS_MISSING';
    if (line.includes('NoClassDefFoundError')) startupError = 'D1_JAVA_DEPENDENCY_MISSING';
    const failure = /^P2_D1_HARNESS_STARTUP_OR_IO_FAILED ([A-Za-z]+Exception)$/u.exec(line);
    if (failure) startupError = `D1_JAVA_STARTUP_${failure[1].toUpperCase()}`;
  });
  child.stdin.on('error', () => {});
  const ready = new Promise((accept, reject) => {
    lines.on('line', (line) => {
      if (!line.startsWith('{')) return;
      try {
        const parsed = JSON.parse(line);
        if (parsed.status === 'READY') accept(parsed);
      } catch { /* Ignore ordinary application output. */ }
    });
    void done.then(() => reject(new Error(startupError)));
  });
  child.stdin.write(`${password}\n${identitySecret}\n`);
  async function close() {
    child.stdin.end();
    try {
      assert.equal(await waitFor(done, 12_000, 'D1_JAVA_STOP_TIMEOUT'), 0, 'D1_JAVA_EXIT_NONZERO');
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await waitFor(done, 5000, 'D1_JAVA_FORCE_STOP_TIMEOUT');
      throw error;
    } finally { lines.close(); stderr.close(); }
  }
  try {
    const info = await waitFor(ready, 60_000, 'D1_JAVA_START_TIMEOUT');
    assert.equal(info.profile, 'ISOLATED_H2', 'D1_UNEXPECTED_PROFILE');
    assert.equal(Number.isSafeInteger(info.pid) && info.pid > 0 && info.pid === child.pid, true, 'D1_UNEXPECTED_PID');
    assert.equal(typeof info.instanceId === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u.test(info.instanceId),
      true, 'D1_INVALID_INSTANCE_ID');
    for (const port of [info.port, info.inferencePort]) assert(Number.isInteger(port) && port > 0 && port <= 65535);
    assert.notEqual(info.port, info.inferencePort);
    return { origin: `http://127.0.0.1:${info.port}`, ports: [info.port, info.inferencePort],
      identity: { secret: identitySecret, instanceId: info.instanceId, pid: info.pid }, close };
  } catch (error) { await close().catch(() => {}); throw error; }
}

/** Only exposes fixture health for A/B/C transport; never receives a business request. */
async function startDiagnosticHealth(token, credentialPatterns) {
  const unexpected = [];
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/diag/v1/health' || req.headers.authorization
      || req.headers['x-face-diag-token'] !== token || credentialPatterns.test(req.url)) {
      unexpected.push(true);
      return res.writeHead(400).end();
    }
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      status: 'UP', mode: 'SYNTHETIC_FIXTURE', diagnosticRuleVersion: rule,
    }));
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const port = server.address().port;
  return { origin: `http://127.0.0.1:${port}`, port, unexpected,
    close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }) };
}

async function assertClosed(port) {
  await new Promise((done, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(2000).once('timeout', () => { socket.destroy(); reject(new Error('D1_PORT_PROBE_TIMEOUT')); });
    socket.once('connect', () => { socket.destroy(); reject(new Error('D1_PORT_STILL_LISTENING')); });
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') done();
      else reject(new Error('D1_PORT_RELEASE_UNVERIFIED'));
    });
  });
}

async function recycleTemp(parent, temp) {
  assert.equal(await realpath(temp), temp, 'D1_TEMP_PATH_CHANGED');
  assert.match(relative(parent, temp), /^p2-d1-business-[A-Za-z0-9]+$/u, 'D1_TEMP_OUTSIDE_OWNED_PATH');
  if (!windows) return false;
  const script = `Add-Type -AssemblyName Microsoft.VisualBasic; `
    + `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(${psQuote(temp)}, `
    + `'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')`;
  assert.equal(await exited(powershell(`$ErrorActionPreference='Stop'; ${script}`)), 0, 'D1_TEMP_RECYCLE_FAILED');
  return true;
}

const find = (list, path, status) => list.find((row) => row.path === path && row.status === status);
const errorCode = (response) => response?.body?.data?.errorCode ?? response?.body?.publicErrorCode;

/** Exercise both possible Java challenge directions without relying on random actions. */
async function checkSyntheticFrames(page) {
  return page.evaluate(async () => {
    const { renderBusinessSyntheticFrame } = await import('/diag-business-app.mjs');
    const { createMediaPipeWorkerAdapter, encodeFrozenFrameJpeg, JPEG_LIMITS } = await import('/core/index.js');
    const adapter = createMediaPipeWorkerAdapter();
    const result = [];
    try {
      await adapter.ready();
      for (const identity of ['identity-a', 'identity-b']) {
        for (const action of [null, 'TURN_LEFT', 'TURN_RIGHT']) {
          const source = await renderBusinessSyntheticFrame(identity, 5, action);
          const frameId = result.length + 1;
          const now = performance.now();
          const { faceCount, quality } = await adapter.analyze(
            { source, frameId, epoch: 1, mediaTimeMs: now, timestampMs: now });
          const blob = await encodeFrozenFrameJpeg({ source, frameId, width: source.width, height: source.height, mirrored: false },
            { maxWidth: JPEG_LIMITS.width, maxHeight: JPEG_LIMITS.height, maxFrameBytes: JPEG_LIMITS.frameBytes });
          const decoded = await createImageBitmap(blob);
          let chroma;
          try {
            const { width, height } = decoded;
            const ctx = new OffscreenCanvas(width, height).getContext('2d');
            ctx.drawImage(decoded, 0, 0);
            const { data } = ctx.getImageData(0, 0, width, height);
            let sum = 0;
            for (let i = 0; i < data.length; i += 4) sum += data[i + 2] - data[i];
            // Mirror the synthetic Java fixture's integer mean after JPEG decoding.
            chroma = Math.trunc(sum / (width * height));
          } finally { decoded.close(); }
          result.push({ identity, pose: action ?? 'FRONT', faceCount, qualityCode: quality.code, chroma });
        }
      }
    } finally { await adapter.dispose(); }
    return result;
  });
}

async function verify(report) {
  const parent = await realpath(tmpdir());
  const checkout = await realpath(repo);
  const inside = relative(checkout, parent);
  assert(inside === '..' || inside.startsWith(windows ? '..\\' : '../') || isAbsolute(inside), 'D1_TEMP_INSIDE_REPO');
  const temp = await mkdtemp(join(parent, 'p2-d1-business-'));
  const previous = process.env.LOCALAPPDATA;
  const password = randomBytes(28).toString('base64url');
  const diagToken = randomBytes(32).toString('base64url');
  const identitySecret = randomBytes(32).toString('base64url');
  const secretValues = [password, diagToken, identitySecret];
  const secret = (value) => secretValues.some((item) => value.includes(item)) || jwt.test(value);
  process.env.LOCALAPPDATA = temp;
  let java;
  let diagnostic;
  let bridge;
  let denyProxy;
  let browser;
  const errors = [];
  const requests = [];
  const responses = [];
  const observation = [];
  const challenges = new Set();
  const uploadPaths = new Set(['/face/enroll', '/face/template/update', '/face/login']);
  try {
    report.phase = 'offline-classpath';
    const cp = await classpath(temp);
    report.phase = 'java';
    java = await startJava(temp, cp, password, identitySecret);
    secretValues.push(java.identity.instanceId);
    diagnostic = await startDiagnosticHealth(diagToken, jwt);
    report.phase = 'bridge';
    bridge = await startDiagnosticsBridge({ port: 0, mode: 'exploratory', token: diagToken,
      upstream: diagnostic.origin, businessUpstream: java.origin, businessProfile: 'ISOLATED_H2', businessIdentity: java.identity });
    denyProxy = await rejectProxy();
    report.phase = 'chrome';
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
      `--proxy-server=${denyProxy.origin}`, `--proxy-bypass-list=<-loopback>;${new URL(bridge.origin).host}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-quic',
    ] });
    report.chrome = browser.version();
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === bridge.origin
      ? route.continue() : route.abort('blockedbyclient'));
    await context.addInitScript(() => {
      globalThis.d1Audit = { camera: 0, csp: 0 };
      addEventListener('securitypolicyviolation', () => { globalThis.d1Audit.csp++; });
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = () => {
        globalThis.d1Audit.camera++;
        return Promise.reject(new Error('D1_CAMERA_FORBIDDEN'));
      };
    });
    context.on('request', (req) => {
      const url = new URL(req.url());
      if (url.origin !== bridge.origin && !['blob:', 'data:'].includes(url.protocol)) errors.push('D1_EXTERNAL');
      if (req.headers().authorization || req.headers()['x-face-diag-token']
        || Object.keys(req.headers()).some((name) => name.startsWith('x-d1-')) || url.pathname.includes('/_d1/')
        || secret(req.url())) errors.push('D1_BROWSER_CREDENTIAL');
      if (url.origin !== bridge.origin || !url.pathname.startsWith(`${prefix}/`)) return;
      const path = url.pathname.slice(prefix.length);
      requests.push({ path, mode: req.headers()['x-business-auth-mode'] ?? 'ACTIVE', page: req.headers()['x-d4-page'] });
      if (uploadPaths.has(path)) {
        const body = req.postDataBuffer();
        if (!body || /name="(?:clientSummary|expectedAction|testType|frames\[\])"/u.test(body.toString('latin1'))) errors.push('D1_DIAGNOSTIC_FIELD');
      }
    });
    context.on('response', (response) => {
      const url = new URL(response.url());
      if (url.origin !== bridge.origin || !url.pathname.startsWith(`${prefix}/`)) return;
      observation.push((async () => {
        const path = url.pathname.slice(prefix.length);
        const raw = await response.text();
        if (secret(raw)) errors.push('D1_SENSITIVE_RESPONSE');
        const body = JSON.parse(raw);
        if (['/face/reauth', '/face/challenge'].includes(path) && typeof body?.data?.challengeId === 'string') {
          challenges.add(body.data.challengeId);
        }
        responses.push({ path, status: response.status(), body, raw });
      })().catch(() => { errors.push('D1_NON_JSON_RESPONSE'); }));
    });

    const page = await context.newPage();
    page.on('pageerror', () => errors.push('D1_PAGE_ERROR'));
    page.on('crash', () => errors.push('D1_PAGE_CRASH'));
    await page.goto(bridge.origin);
    await page.locator('.nav-tab[data-module="D_FULL_AUTH_FLOW"]').click();
    await expect(page.locator('#module-d-panel')).toBeVisible();
    report.phase = 'synthetic-frame-matrix';
    report.syntheticFrames = await checkSyntheticFrames(page);
    assert.equal(report.syntheticFrames.length, 6, 'D1_SYNTHETIC_MATRIX_INCOMPLETE');
    for (const { identity, faceCount, qualityCode, chroma } of report.syntheticFrames) {
      assert.equal(faceCount, 1, 'D1_SYNTHETIC_FACE_COUNT');
      assert.equal(qualityCode, 'OK', 'D1_SYNTHETIC_FRAME_QUALITY');
      // Java classifies B at >12. Keep fresh JPEGs at least 12 units away on either side.
      assert(identity === 'identity-a' ? chroma <= 0 : chroma >= 24, 'D1_SYNTHETIC_CHROMA_MARGIN');
    }
    await page.locator('#business-health').click();
    await expect(page.locator('#business-status')).toHaveAttribute('data-status', 'PASS');
    await page.locator('#business-username').fill('viewer');
    await page.locator('#business-password').fill(password);
    await page.locator('#business-consent').check();
    report.phase = 'D-01..D-14';
    await page.locator('#business-run-all').click();
    await expect(page.locator('#business-status')).toHaveAttribute('data-status', 'PASS', { timeout: 80_000 });
    for (const id of stepIds) await expect(page.locator(`tr[data-step="${id}"]`)).toHaveAttribute('data-state', 'PASS');
    await Promise.all(observation);

    const health = find(responses, '/health', 200)?.body?.data;
    assert.equal(health?.database, 'UP', 'D1_DB_NOT_UP');
    assert(typeof health.revocationStoreStatus === 'string' && typeof health.revocationMode === 'string');
    for (const path of ['/auth/login', '/face/login']) {
      assert.equal(find(responses, path, 200)?.body?.data?.token, redacted, 'D1_TOKEN_MISSING_OR_EXPOSED');
    }
    assert.equal(errorCode(find(responses, '/face/login', 401)), 'FACE_AUTH_FAILED');
    for (const [path, status] of [['/face/status', 200], ['/face/reauth', 200], ['/face/enroll', 200],
      ['/face/template/update', 200], ['/face/challenge', 200], ['/auth/me', 200], ['/rbac/persons', 200],
      ['/rbac/approvals-pending', 403], ['/rbac/persons', 401], ['/face/revoke', 200],
      ['/auth/logout', 200], ['/auth/me', 401]]) assert(find(responses, path, status), `D1_EXPECTED_HTTP_${path}_${status}`);
    const activeStatuses = responses.filter(({ path, body }) => path === '/face/status' && body?.data?.status === 'ACTIVE');
    assert(activeStatuses.length >= 2, 'D1_MISSING_TEMPLATE_STATE');
    assert.notEqual(activeStatuses[0].body.data.templateVersion, activeStatuses.at(-1).body.data.templateVersion);
    assert.equal(activeStatuses[0].body.data.enrolledAt, activeStatuses.at(-1).body.data.enrolledAt);
    assert(responses.some(({ path, body }) => path === '/face/status' && body?.data?.status === 'REVOKED'));
    assert(requests.some(({ path, mode }) => path === '/auth/me' && mode === 'REVOKED'));
    assert(requests.some(({ path, mode }) => path === '/rbac/persons' && mode === 'NONE'));
    const owner = requests.find(({ page: id }) => id)?.page;
    assert.match(owner ?? '', /^[a-f\d-]{36}$/u, 'D1_PAGE_OWNER_MISSING');
    report.steps = 14;
    report.revocationMode = health.revocationMode;

    const getExport = (p) => p.evaluate(async ({ root, owner }) => {
      const response = await fetch(`${root}/export`, { headers: { 'X-D4-Page': owner } });
      return { status: response.status, payload: await response.json() };
    }, { root: prefix, owner });
    report.phase = 'export';
    const exported = await getExport(page);
    assert.equal(exported.status, 200, 'D1_EXPORT_FAILED');
    for (const id of stepIds) assert(JSON.stringify(exported.payload).includes(id), `D1_EXPORT_${id}_MISSING`);

    report.phase = 'different-identity';
    await page.locator('#business-username').fill('population');
    await page.locator('#business-password').fill(password);
    async function step(id, path, status) {
      report.phase = `different-identity-${id}`;
      const before = responses.length;
      await page.locator(`button[data-business-step="${id}"]`).click();
      await expect(page.locator('#business-status')).not.toHaveAttribute('data-status', 'BUSY', { timeout: 20_000 });
      await Promise.all(observation);
      const observed = responses.slice(before).filter((reply) => reply.path === path);
      const result = find(observed, path, status);
      if (!result || (await page.locator('#business-status').getAttribute('data-status')) !== 'PASS') {
        report.stepHTTP = observed.map((entry) => entry.status);
        const message = (await page.locator('#business-status').textContent()) ?? '';
        report.stepError = /\bBUSINESS_[A-Z_]+\b/u.exec(message)?.[0] ?? null;
        throw new Error('D1_MANUAL_STEP_NOT_AS_EXPECTED');
      }
      return result.body;
    }
    await step('D-01', '/auth/login', 200);
    await step('D-02', '/face/status', 200);
    await page.locator('#business-password').fill(password);
    await page.locator('#business-consent').check();
    await step('D-03', '/face/reauth', 200);
    await step('D-04', '/face/enroll', 200);
    await page.locator('#business-identity').selectOption('identity-b');
    await step('D-07', '/face/challenge', 200);
    const wrong = await step('D-08', '/face/login', 401);
    assert.equal(wrong.data?.errorCode, 'FACE_AUTH_FAILED', 'D1_WRONG_IDENTITY_CODE');
    const preserved = await step('D-09', '/auth/me', 200);
    assert.equal(preserved.data?.username, 'population', 'D1_EXISTING_LOGIN_LOST');
    report.differentIdentity = { http: 401, code: 'FACE_AUTH_FAILED', existingSessionHttp: 200 };

    report.phase = 'browser-response-loss';
    // Forward one real isolated password login, then drop only its browser-facing response.
    // The separate workbench fixture tests upstream response loss while a Java operation is pending.
    let dropped = 0;
    await page.route(`${bridge.origin}${prefix}/auth/login`, async (route) => {
      try {
        const actual = await route.fetch({ maxRedirects: 0, timeout: 8000 });
        const raw = await actual.text();
        if (actual.status() === 200 && !secret(raw) && JSON.parse(raw)?.data?.token === redacted) dropped++;
        else errors.push('D1_DROPPED_RESPONSE_NOT_CONFIRMED');
        await actual.dispose();
      } catch { errors.push('D1_DROPPED_RESPONSE_NOT_CONFIRMED'); }
      await route.abort('failed');
    }, { times: 1 });
    const loginButton = page.locator('button[data-business-step="D-01"]');
    const runAllButton = page.locator('#business-run-all');
    const resetButton = page.locator('#business-reset');
    const refreshState = page.locator('#business-state-refresh');
    const recover = page.locator('#business-recover');
    const uncertain = page.locator('#business-recovery');
    const exactResponse = (path) => (response) => response.url() === `${bridge.origin}${prefix}${path}`;
    const beforeLoss = requests.filter(({ path }) => path === '/auth/login').length;
    await page.locator('#business-password').fill(password);
    await loginButton.click();
    await expect(uncertain).toHaveAttribute('data-state', 'UNKNOWN');
    await expect(page.locator('#business-status')).toHaveAttribute('data-status', 'UNKNOWN');
    await expect(loginButton).toBeDisabled();
    await expect(runAllButton).toBeDisabled();
    await expect(resetButton).toBeDisabled();
    await expect(page.locator('#business-password')).toHaveValue('');
    assert.equal(dropped, 1, 'D1_DROP_WAS_NOT_BROWSER_LEG_ONLY');

    const refreshed = page.waitForResponse(exactResponse('/state'));
    await refreshState.click();
    assert.equal((await refreshed).status(), 200, 'D1_UNKNOWN_STATE_REFRESH_FAILED');
    await expect(page.locator('#business-status')).toHaveAttribute('data-status', 'OBSERVATION');
    await expect(uncertain).toHaveAttribute('data-state', 'UNKNOWN');
    await expect(runAllButton).toBeDisabled();
    await expect(resetButton).toBeDisabled();
    await expect(recover).toBeEnabled();
    const recovered = page.waitForResponse(exactResponse('/session/recover'));
    await recover.click();
    assert.equal((await recovered).status(), 200, 'D1_BROWSER_RECOVERY_FAILED');
    await expect(recover).toBeHidden();
    await expect(loginButton).toBeEnabled();
    await expect(runAllButton).toBeEnabled();
    await expect(resetButton).toBeEnabled();
    await expect(page.locator('tr[data-step="D-01"]')).toHaveAttribute('data-state', 'UNKNOWN');
    assert.equal(requests.filter(({ path }) => path === '/auth/login').length, beforeLoss + 1, 'D1_BROWSER_REPLAYED_LOGIN');
    report.browserResponseLoss = { responseDropped: dropped, refreshStayedLocked: true, explicitRecoveryUnlocked: true };

    report.phase = 'boundary';
    const boundary = [
      ['/auth/me?target=forbidden', {}], ['/arbitrary', {}], ['/auth/me', { Authorization: 'Bearer probe' }],
      ['/auth/me', { 'X-Face-Diag-Token': 'probe' }], ['/auth/me', { Origin: 'http://127.0.0.1:1' }],
    ];
    for (const [path, headers] of boundary) {
      const response = await fetch(`${bridge.origin}${prefix}${path}`, { redirect: 'error', headers: {
        Origin: bridge.origin, 'Sec-Fetch-Site': 'same-origin', 'X-D4-Page': owner, ...headers,
      } });
      assert([400, 403, 404, 409].includes(response.status), 'D1_BOUNDARY_NOT_REJECTED');
      await response.body?.cancel();
    }
    report.boundaryCases = boundary.length;
    await Promise.all(observation);
    for (const row of responses) {
      if (!['/face/reauth', '/face/challenge'].includes(row.path)) {
        for (const id of challenges) assert(!row.raw.includes(id), 'D1_CHALLENGE_IN_PUBLIC_HISTORY');
      }
    }
    const html = await page.content();
    assert(!secret(html) && [...challenges].every((id) => !html.includes(id)), 'D1_SECRET_IN_DOM');
    const audit = await page.evaluate(() => ({ ...globalThis.d1Audit, local: localStorage.length,
      session: sessionStorage.length, cookie: document.cookie.length }));
    assert.deepEqual(audit, { camera: 0, csp: 0, local: 0, session: 0, cookie: 0 });
    assert.deepEqual(errors, [], 'D1_BROWSER_AUDIT_FAILED');
    assert.deepEqual(diagnostic.unexpected, [], 'D1_CROSS_MODULE_REQUEST');
    report.audit = { externalRequests: 0, cameraCalls: 0, tokenLeaks: 0, pageErrors: 0,
      diagnosticFieldsInUploads: 0, browserStorageEntries: 0 };
    report.phase = 'cleanup';
  } finally {
    const ports = [...(java?.ports ?? []), diagnostic?.port, bridge && Number(new URL(bridge.origin).port),
      denyProxy && Number(new URL(denyProxy.origin).port)].filter(Boolean);
    const cleanupErrors = [];
    for (const resource of [browser, bridge, denyProxy, diagnostic, java]) {
      if (resource) await resource.close().catch(() => { cleanupErrors.push('D1_RESOURCE_CLOSE_FAILED'); });
    }
    for (const port of ports) await assertClosed(port).catch(() => { cleanupErrors.push('D1_PORT_RELEASE_FAILED'); });
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await recycleTemp(parent, temp).catch(() => { cleanupErrors.push('D1_TEMP_RECYCLE_FAILED'); });
    report.cleanup = { checkedPorts: ports.length, failures: cleanupErrors.length };
    assert.deepEqual(cleanupErrors, [], 'D1_CLEANUP_FAILED');
  }
}

const report = { profile: 'ISOLATED_H2', phase: 'preflight' };
verify(report).then(() => {
  console.log(JSON.stringify({ ...report, status: 'PASS' }));
}).catch((error) => {
  // Playwright assertion errors may include DOM or response details; print only approved codes.
  const code = /^D1_[A-Z_0-9]+$/u.test(error?.message) ? error.message : 'D1_ASSERTION_FAILED';
  console.error(JSON.stringify({ ...report, status: 'FAIL', code }));
  process.exitCode = 1;
});
