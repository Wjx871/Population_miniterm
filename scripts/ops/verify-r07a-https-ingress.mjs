/** R07-A1: offline Windows loopback acceptance. Run from any cwd with Node 24. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { connect, createServer } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runEdgeMatrix } from './r07a/edge-matrix.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const base = 'D:/tmp/yixun-r07-nginx';
const nginxExe = `${base}/nginx-1.30.8/nginx.exe`;
const openssl = 'D:/Anaconda/Library/bin/openssl.exe';
const prohibitedPorts = new Set([8080, 8766, 8879, 13308, 13328, 18870, 3306, 33060]);
const assetPins = [
  ['nginx-1.30.8.zip', 'ccd0c03ff665d4534e6595e455624edeDC9eeb11a81a6a128920fcc928be1151', 2775867],
  ['nginx-1.30.8.zip.asc', '623d6d42c8739d19eb72fe5abfa3c5287edc1979c70c5016d2b0de37720cb798', 898],
  ['nginx-1.30.8/nginx.exe', '4114597a00814c144de174f7d2a586a0233e9bda53c5d39cc7a19c26438b5fad', 6622208],
];
const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;
const slash = (path) => path.replaceAll('\\', '/');
const live = [];
const runs = [];
const ownedPorts = new Set();
const ownedPids = new Set();
const credentials = new Set();
const results = [];
let defaultPort;
let certificates;
let runDir;
const failureSite = (error) => /(?:verify-r07a-https-ingress|edge-matrix|java-matrix)\.mjs:\d+:\d+/u.exec(error.stack ?? '')?.[0] ?? null;

async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function launch(program, args, options = {}) {
  const process = spawn(program, args, { windowsHide: true, ...options });
  const done = new Promise((ok) => {
    process.once('error', () => ok(-1));
    process.once('close', (code) => ok(code ?? -1));
  });
  return { process, done };
}

async function command(program, args, cwd, timeout = 30_000) {
  const { process, done } = launch(program, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  process.stdout.on('data', (data) => { if (stdout.length < 65536) stdout += data.toString(); });
  process.stderr.on('data', (data) => { if (stderr.length < 65536) stderr += data.toString(); });
  try { return { code: await within(done, timeout, 'CHILD_COMMAND_TIMEOUT'), stdout, stderr }; }
  catch (error) { process.kill(); await done; throw error; }
}

async function powershell(source, cwd = runDir, timeout) {
  const result = await command('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`$ProgressPreference='SilentlyContinue'; ${source}`, 'utf16le').toString('base64')], cwd, timeout);
  return { ...result, output: result.stdout };
}

async function check(label, fn) {
  const start = Date.now();
  try {
    const metrics = await fn();
    results.push({ name: label, status: 'PASS', durationMs: Date.now() - start, ...(metrics == null ? {} : { metrics }) });
    console.log(`[PASS] ${label}`);
    return metrics;
  } catch (error) {
    // Assertion messages can embed uploaded data and credentials. Persist only the failure class/status.
    results.push({ name: label, status: 'FAIL', durationMs: Date.now() - start, code: error.code ?? error.name, site: failureSite(error) });
    console.error(`[FAIL] ${label}: ${error.code ?? error.name} (${failureSite(error) ?? 'external'})`);
    throw error;
  }
}

function secret(value) {
  if ((typeof value === 'string' || Buffer.isBuffer(value)) && value.length >= 12) credentials.add(value);
}

async function sha256(path) {
  const digest = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) { digest.update(chunk); size += chunk.length; }
  return { bytes: size, sha256: digest.digest('hex') };
}

async function versionPins() {
  const assets = [];
  for (const [name, sha, size] of assetPins) {
    const info = await sha256(join(base, name));
    assert.equal(info.sha256, sha.toLowerCase());
    assert.equal(info.bytes, size);
    assets.push({ name, ...info });
  }
  const nginx = await command(nginxExe, ['-V'], runDir);
  const ssl = await command(openssl, ['version'], runDir);
  assert.equal(nginx.code, 0);
  assert.equal(ssl.code, 0);
  const nginxVersion = `${nginx.stdout}${nginx.stderr}`.trim();
  assert.match(nginxVersion, /nginx\/1\.30\.8\b/);
  assert.match(nginxVersion, /OpenSSL 3\.5\.9\b/);
  assert.match(ssl.stdout, /OpenSSL 3\.6\.0\b/);
  return { assets, nginx: nginxVersion, openssl: ssl.stdout.trim() };
}

async function makeCertificates() {
  const cwd = join(runDir, 'certificate-work');
  await mkdir(cwd);
  // The portable Windows OpenSSL's compiled OPENSSLDIR need not have an openssl.cnf.
  await writeFile(join(cwd, 'req.cnf'), '[req]\ndistinguished_name = dn\n[dn]\ncommonName = Common Name\n');
  async function ssl(...args) {
    const result = await command(openssl, args, cwd);
    if (result.code !== 0) {
      // These commands have no secret input or argument; their output is still not retained.
      console.error(`OpenSSL ${args[0]} failed (exit ${result.code})`);
      assert.equal(result.code, 0);
    }
  }
  for (const name of ['ca', 'other']) {
    await ssl('req', '-config', 'req.cnf', '-x509', '-newkey', 'rsa:2048', '-noenc', '-sha256', '-days', '2',
      '-subj', `/CN=R07-A1 disposable ${name} ${randomBytes(5).toString('hex')}`,
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout', `${name}.key`, '-out', `${name}.crt`);
  }
  await ssl('req', '-config', 'req.cnf', '-newkey', 'rsa:2048', '-noenc', '-sha256', '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  const ext = 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n';
  await writeFile(join(cwd, 'leaf.cnf'), `[leaf]\n${ext}`);
  await ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '1', '-sha256', '-extfile', 'leaf.cnf', '-extensions', 'leaf', '-out', 'server.crt');
  await mkdir(join(cwd, 'issued'));
  await writeFile(join(cwd, 'index'), '');
  await writeFile(join(cwd, 'serial'), '1000\n');
  await writeFile(join(cwd, 'ca.cnf'), `[ca]\ndefault_ca=issuer\n[issuer]\ncertificate=ca.crt\nprivate_key=ca.key\ndatabase=index\nserial=serial\nnew_certs_dir=issued\ndefault_md=sha256\npolicy=policy\nx509_extensions=leaf\n[policy]\ncommonName=supplied\n[leaf]\n${ext}`);
  await ssl('ca', '-batch', '-notext', '-config', 'ca.cnf', '-startdate', '200101000000Z', '-enddate', '200102000000Z',
    '-in', 'server.csr', '-out', 'expired.crt');
  return Object.fromEntries(await Promise.all(['ca.crt', 'other.crt', 'server.crt', 'server.key', 'expired.crt']
    .map(async (name) => [name, await readFile(join(cwd, name))])));
}

async function loopbackPort() {
  for (let n = 0; n < 10; n++) {
    const server = createServer();
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const { port } = server.address();
    await new Promise((ok) => server.close(ok));
    if (!prohibitedPorts.has(port) && !ownedPorts.has(port)) { ownedPorts.add(port); return port; }
  }
  throw new Error('NO_FREE_LOOPBACK_PORT');
}

function canConnect(port) {
  return new Promise((ok) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('error', () => ok(false));
    socket.setTimeout(400, () => { socket.destroy(); ok(false); });
    socket.once('connect', () => { socket.destroy(); ok(true); });
  });
}

async function waitUntil(fn, ms, error) {
  const end = Date.now() + ms;
  do { if (await fn()) return; await delay(35); } while (Date.now() < end);
  throw new Error(error);
}

function watchDir(dir) {
  const seen = new Set();
  let error = false;
  function scan(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const item = join(path, entry.name);
      if (entry.isDirectory()) scan(item);
      else seen.add(item);
    }
  }
  function sample() {
    try { scan(dir); } catch (problem) { if (problem.code !== 'ENOENT') error = true; }
    assert(!error, 'TEMP_WATCH_FAILED');
    return seen.size;
  }
  const watcher = watch(dir, { persistent: false, recursive: true }, (_, name) => {
    // These dedicated temp directories use depth zero. A rename can be a create or delete.
    if (name) seen.add(join(dir, name));
  });
  watcher.on('error', () => { error = true; });
  const poll = setInterval(() => { try { sample(); } catch { error = true; } }, 15);
  poll.unref();
  function stop() { clearInterval(poll); watcher.close(); return sample(); }
  return { seen, sample, stop };
}

/** All callers use HTTPS with an explicit CA; no redirect following or permissive TLS option. */
function beginRequest({ port = defaultPort, path = '/api/health', method = 'GET', headers = {}, tls = {}, timeout = 16_000 }) {
  let req;
  const response = new Promise((ok, fail) => {
    req = httpsRequest({ hostname: '127.0.0.1', port, path, method, headers, agent: false,
      ca: tls.ca ?? certificates['ca.crt'], servername: tls.servername ?? 'localhost',
      minVersion: tls.minVersion ?? 'TLSv1.2', maxVersion: tls.maxVersion ?? 'TLSv1.3',
      rejectUnauthorized: true }, (res) => {
      const chunks = [];
      let size = 0;
      const tlsProtocol = res.socket.getProtocol();
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 12 * 1024 * 1024) req.destroy(new Error('RESPONSE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        let json = null;
        if (/\bapplication\/json\b/i.test(res.headers['content-type'] ?? '')) {
          try { json = JSON.parse(body.toString('utf8')); } catch { /* preserve raw HTTP response */ }
        }
        ok({ status: res.statusCode, headers: res.headers, body, json, tlsProtocol });
      });
    });
    req.once('error', fail);
    req.setTimeout(timeout, () => req.destroy(new Error('CLIENT_IDLE_TIMEOUT')));
  });
  // Callers can wait for upstream receipt of the first chunk before awaiting the HTTP result.
  void response.catch(() => {});
  return { req, response };
}

async function request(options = {}) {
  const { body, ...remaining } = options;
  const { req, response } = beginRequest(remaining);
  req.end(body);
  return response;
}

async function nginxFor({ upstream1, upstream2, name = 'java', certificate = 'server.crt', control = false }) {
  assert(!prohibitedPorts.has(upstream1) && (!upstream2 || !prohibitedPorts.has(upstream2)));
  const dir = join(runDir, name);
  await mkdir(dir);
  for (const part of ['tls', 'logs', 'temp/client', 'temp/proxy']) await mkdir(join(dir, part), { recursive: true });
  for (const [target, source] of [['server.crt', certificate], ['server.key', 'server.key']]) {
    await writeFile(join(dir, 'tls', target), certificates[source], { mode: 0o600 });
  }
  const port = await loopbackPort();
  let config = await readFile(join(repo, 'config/nginx',
    `face-auth-https-${upstream2 ? 'dual-' : ''}isolated.conf.template`), 'utf8');
  config = config.replaceAll('@@HTTPS_PORT@@', String(port)).replaceAll('@@UPSTREAM_1_PORT@@', String(upstream1))
    .replaceAll('@@UPSTREAM_2_PORT@@', String(upstream2 ?? ''));
  assert(!config.includes('@@'));
  if (control) config = config.replaceAll('proxy_request_buffering off;', 'proxy_request_buffering on;')
    .replaceAll('client_body_buffer_size 3m;', 'client_body_buffer_size 8k;');
  await writeFile(join(dir, 'nginx.conf'), config);
  const args = ['-p', `${slash(dir)}/`, '-c', 'nginx.conf'];
  const syntax = await command(nginxExe, [...args, '-t'], dir);
  assert.equal(syntax.code, 0, `nginx -t ${name}`);
  const handle = launch(nginxExe, [...args, '-g', 'daemon off;'], { cwd: dir, stdio: 'ignore' });
  const prefixPid = join(dir, 'nginx.pid');
  const item = { name, dir, port };
  async function close() {
    if (item.closed) return;
    if (await canConnect(port) || existsSync(prefixPid)) {
      const signal = await command(nginxExe, [...args, '-s', 'quit'], dir);
      assert.equal(signal.code, 0, `nginx quit ${name}`);
    }
    assert.equal(await within(handle.done, 20_000, 'NGINX_QUIT_TIMEOUT'), 0, `nginx exit ${name}`);
    await waitUntil(async () => !await canConnect(port), 5000, 'NGINX_PORT_NOT_RELEASED');
    item.closed = true;
  }
  live.push(close);
  runs.push(item);
  if (handle.process.pid) ownedPids.add(handle.process.pid);
  await waitUntil(async () => existsSync(prefixPid) && await canConnect(port), 10_000, 'NGINX_LISTEN_TIMEOUT');
  const masterPid = Number((await readFile(prefixPid, 'ascii')).trim());
  assert.equal(masterPid, handle.process.pid, 'NGINX_MASTER_PID_NOT_OWNED');
  const workers = await powershell(`Get-CimInstance Win32_Process -Filter ${psQuote(`ParentProcessId=${masterPid} AND Name='nginx.exe'`)} | Select-Object -ExpandProperty ProcessId`);
  assert.equal(workers.code, 0);
  const workerPids = workers.output.trim().split(/\s+/u).filter(Boolean).map(Number);
  for (const pid of workerPids) { assert(Number.isSafeInteger(pid)); ownedPids.add(pid); }
  const nginxPids = new Set([masterPid, ...workerPids]);
  const ownership = await powershell(`Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object { '{0}:{1}' -f $_.LocalAddress,$_.OwningProcess }`);
  const listeners = ownership.output.trim().split(/\r?\n/u);
  assert.equal(ownership.code, 0);
  assert(listeners.length && listeners.every((row) => /^127\.0\.0\.1:[0-9]+$/u.test(row)
    && nginxPids.has(Number(row.split(':')[1]))), 'NGINX_LISTENER_NOT_LOOPBACK_OWNED');
  defaultPort = port;
  return { port, dir, close, pid: masterPid, workerPids };
}

async function existingSyntax() {
  const cwd = join(runDir, 'legacy-syntax');
  await mkdir(cwd);
  await mkdir(join(cwd, 'logs'));
  await mkdir(join(cwd, 'html'));
  await mkdir(join(cwd, 'temp'));
  const port = await loopbackPort();
  const files = ['population.container.conf', 'population.dual.conf'];
  let cases = 0;
  for (const file of files) {
    const original = await readFile(join(repo, 'config/nginx', file), 'utf8');
    for (const strategy of file.includes('dual') ? ['round-robin', 'least-conn', 'ip-hash'] : [null]) {
      const strategies = readdirSync(join(repo, 'config/nginx/strategies'));
      const source = strategy && strategies.find((name) => name.replaceAll('_', '-').includes(strategy));
      if (strategy) assert(source, `Cannot locate ${strategy}`);
      if (source) await writeFile(join(cwd, 'strategy.conf'), await readFile(join(repo, 'config/nginx/strategies', source)));
      const copy = original.replaceAll('backend2:8080', '127.0.0.1:28982').replaceAll('backend:8080', '127.0.0.1:28981')
        .replace('listen 80;', `listen 127.0.0.1:${port};`).replace('/usr/share/nginx/html', 'html')
        .replace('/var/log/nginx/access.log', 'logs/access.log').replace('/etc/nginx/upstream/population-strategy.conf', 'strategy.conf');
      await writeFile(join(cwd, 'legacy.conf'), `events {}\nhttp {\n${copy}\n}\n`);
      const tested = await command(nginxExe, ['-p', `${slash(cwd)}/`, '-c', 'legacy.conf', '-t'], cwd);
      assert.equal(tested.code, 0, `legacy syntax ${file} ${strategy}`);
      cases++;
    }
  }
  return { configurations: cases, adaptation: 'temporary loopback ports, local paths/includes, container DNS replaced' };
}

async function prepareJava() {
  const path = join(runDir, 'classpath.txt');
  const args = ['-o', '-q', '-DskipTests', 'test-compile', 'dependency:build-classpath', '-DincludeScope=test', `-Dmdep.outputFile=${path}`];
  const maven = await powershell(`& mvn.cmd ${args.map(psQuote).join(' ')}; exit $LASTEXITCODE`, repo, 180_000);
  assert.equal(maven.code, 0, 'OFFLINE_MAVEN_CLASSPATH_FAILED');
  const dependencies = (await readFile(path, 'utf8')).trim();
  assert(dependencies.includes('h2-'), 'H2_TEST_CLASSPATH_REQUIRED');
  assert(existsSync(join(repo, 'target/test-classes/com/wjx871/population/faceauth/IsolatedBusinessHarnessMain.class')));
  assert(!existsSync(join(repo, 'target/classes/com/wjx871/population/faceauth/IsolatedBusinessHarnessMain.class')));
  return [resolve(repo, 'target/test-classes'), resolve(repo, 'target/classes'), dependencies].join(delimiter);
}

async function startJava() {
  const classpath = await prepareJava();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|SPRING_|SERVER_|LOGGING_|DB_|REPLICA_|REDIS_|FACE_|JWT_|R07A_)/iu.test(key)));
  env.R07A_HARNESS_RUN_DIR = runDir;
  const javaHome = process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'java.exe');
  const java = launch(javaHome && existsSync(javaHome) ? javaHome : 'java.exe',
    ['-Djdk.httpclient.disableRetryConnect=true', '-cp', classpath, 'com.wjx871.population.faceauth.IsolatedBusinessHarnessMain'],
    { cwd: runDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const child = java.process;
  if (child.pid) ownedPids.add(child.pid);
  let pending;
  let readyResolve;
  const ready = new Promise((ok) => { readyResolve = ok; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (!line.startsWith('{')) return;
    let parsed;
    try { parsed = JSON.parse(line); } catch { return; }
    if (parsed.status === 'READY') readyResolve(parsed);
    if (parsed.status === 'R07A_CONTROL') pending?.(parsed);
  });
  child.stderr.resume(); // Test-side application logging is never copied into persistent evidence.
  child.stdin.on('error', () => {});
  live.push(async () => {
    child.stdin.end();
    try { assert.equal(await within(java.done, 18_000, 'JAVA_SHUTDOWN_TIMEOUT'), 0, 'JAVA_EXIT_NONZERO'); }
    catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await within(java.done, 5000, 'JAVA_FORCE_SHUTDOWN_TIMEOUT');
      throw error;
    } finally { lines.close(); }
  });
  const password = `R07a_${randomBytes(20).toString('hex')}`;
  const proof = randomBytes(32).toString('base64url');
  secret(password);
  secret(proof);
  child.stdin.write(`${password}\n${proof}\n`);
  const info = await within(Promise.race([ready, java.done.then(() => { throw new Error('JAVA_EXIT_BEFORE_READY'); })]),
    65_000, 'JAVA_START_TIMEOUT');
  assert.equal(info.profile, 'ISOLATED_H2');
  assert.equal(info.pid, child.pid);
  assert.notEqual(info.port, info.inferencePort);
  for (const port of [info.port, info.inferencePort]) {
    assert(Number.isSafeInteger(port) && port > 1023 && port <= 65535 && !prohibitedPorts.has(port) && !ownedPorts.has(port));
    ownedPorts.add(port);
    const owner = await powershell(`Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object { '{0}:{1}' -f $_.LocalAddress,$_.OwningProcess }`);
    assert.equal(owner.code, 0);
    assert.equal(owner.output.trim(), `127.0.0.1:${child.pid}`, 'JAVA_LISTENER_NOT_LOOPBACK_OWNED');
  }
  async function control(payload) {
    assert(!pending, 'JAVA_CONTROL_ALREADY_PENDING');
    const encoded = JSON.stringify(payload);
    assert(encoded.length < 4096);
    const reply = new Promise((ok) => { pending = ok; });
    try { child.stdin.write(`${encoded}\n`); return await within(reply, 5000, 'JAVA_CONTROL_TIMEOUT'); }
    finally { pending = undefined; }
  }
  return { ...info, password, control };
}

async function logScan() {
  let logFiles = 0;
  let bytes = 0;
  let accessRows = 0;
  const sensitive = /(?:\b(?:Authorization|Cookie|X-Face-Internal-Token|content-disposition)\s*:|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)/iu;
  for (const { dir } of runs) {
    for (const file of ['access.log', 'error.log']) {
      const path = join(dir, 'logs', file);
      if (!existsSync(path)) continue;
      const data = await readFile(path);
      assert(!sensitive.test(data.toString('utf8')), 'SENSITIVE_LOG_PATTERN');
      for (const value of credentials) assert(!data.includes(value), 'SENSITIVE_LOG_VALUE');
      if (file === 'access.log') for (const line of data.toString('utf8').trim().split(/\r?\n/u).filter(Boolean)) {
        const row = JSON.parse(line);
        assert(Object.values(row).every((value) => !String(value).includes('?')), 'ACCESS_QUERY_LOGGED');
        accessRows++;
      }
      logFiles++;
      bytes += data.length;
    }
  }
  assert(accessRows > 0, 'NO_NGINX_ACCESS_ROWS');
  return { logFiles, bytes, accessRows, sensitiveMatches: 0 };
}

async function resourceSample() {
  const ids = [...ownedPids].join(',');
  assert(ids);
  const sampled = await powershell(`@(Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{pid=$_.Id;process=$_.ProcessName;workingSetBytes=$_.WorkingSet64;privateBytes=$_.PrivateMemorySize64;handles=$_.HandleCount} }) | ConvertTo-Json -Compress`);
  assert.equal(sampled.code, 0);
  const data = JSON.parse(sampled.output.trim());
  return Array.isArray(data) ? data : [data];
}

async function retireCertificateFiles() {
  const root = await realpath(runDir);
  for (const path of [join(root, 'certificate-work'), ...runs.map(({ name }) => join(root, name, 'tls'))]) {
    if (!existsSync(path)) continue;
    const actual = await realpath(path);
    assert.equal(actual.toLowerCase(), path.toLowerCase(), 'CERTIFICATE_CLEANUP_PATH_MISMATCH');
    const moved = await powershell(`Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(${psQuote(actual)},'OnlyErrorDialogs','SendToRecycleBin'); if (Test-Path -LiteralPath ${psQuote(actual)}) { exit 1 }`, root);
    assert.equal(moved.code, 0, 'TEST_CERTIFICATES_NOT_RECYCLED');
  }
}

async function main() {
  assert(process.platform === 'win32', 'THIS_RUNNER_REQUIRES_WINDOWS');
  const mode = process.argv[2] ?? 'full';
  assert(process.argv.length <= 3 && ['full', '--edge-only', '--java-only'].includes(mode), 'INVALID_ARGUMENTS');
  const root = await realpath(base);
  assert(slash(root).toLowerCase() === base.toLowerCase(), 'RUNTIME_ROOT_REDIRECTED');
  runDir = await mkdtemp(join(root, `run-${new Date().toISOString().replace(/[:.]/gu, '-')}-`));
  console.log(`Evidence directory: ${runDir}`);
  let failed = false;
  try {
    await check('Approved portable binaries and archive pins', versionPins);
    await check('Issue independent CA, server SAN and expired certificate', async () => { certificates = await makeCertificates(); });
    await check('Existing container and dual strategies: read-only Windows syntax wrappers', existingSyntax);
    const ctx = { runDir, check, nginxFor, loopbackPort, request, beginRequest, watchDir, waitUntil, secret, resourceSample,
      ownPort: (port) => ownedPorts.add(port), cleanup: (fn) => live.push(fn), untrustedCA: certificates['other.crt'], startJava };
    if (mode === '--edge-only') results.push({ name: 'Java H2 business matrix', status: 'SKIP' });
    else {
      const { runJavaMatrix } = await import('./r07a/java-matrix.mjs');
      const javaIngress = await runJavaMatrix(ctx);
      ctx.javaHealth = async () => (await request({ port: javaIngress, path: '/api/health' })).status;
    }
    if (mode === '--java-only') results.push({ name: 'Nginx edge matrix', status: 'SKIP' });
    else await runEdgeMatrix(ctx);
  } catch (error) {
    failed = true;
    if (!results.some(({ status }) => status === 'FAIL')) {
      results.push({ name: 'Matrix execution', status: 'FAIL', code: error.code ?? error.name, site: failureSite(error) });
      console.error(`[FAIL] Matrix execution: ${error.code ?? error.name} (${failureSite(error) ?? 'external'})`);
    }
  } finally {
    let cleanupErrors = 0;
    for (const close of live.reverse()) {
      try { await close(); } catch (error) { cleanupErrors++; console.error(`Cleanup error (${failureSite(error) ?? 'external'})`); }
    }
    for (const [label, fn] of [
      ['Graceful shutdown; zero owned listener/process residual', async () => {
        assert.equal(cleanupErrors, 0, 'CHILD_CLEANUP_FAILURE');
        assert((await Promise.all([...ownedPorts].map(canConnect))).every((up) => !up), 'OWNED_PORT_STILL_LISTENING');
        if (ownedPids.size) {
          const pids = await powershell(`Get-Process -Id ${[...ownedPids].join(',')} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id; exit 0`);
          assert.equal(pids.code, 0);
          assert.equal(pids.output.trim(), '', 'OWNED_PID_STILL_RUNNING');
        }
        return { closedPorts: [...ownedPorts].sort((a, b) => a - b), exitedPids: [...ownedPids] };
      }],
      ['Nginx access/error log scan', logScan],
      ['Temporary test certificates and keys moved to Recycle Bin', retireCertificateFiles],
    ]) {
      try { await check(label, fn); } catch { failed = true; }
    }
    const report = { evidenceLevel: 'E1_WINDOWS_LOOPBACK_SYNTHETIC', results,
      passed: results.filter(({ status }) => status === 'PASS').length,
      failed: results.filter(({ status }) => status === 'FAIL').length,
      skipped: results.filter(({ status }) => status === 'SKIP').length };
    const json = JSON.stringify(report, null, 2);
    for (const value of credentials) assert(!Buffer.from(json).includes(value), 'SENSITIVE_REPORT_VALUE');
    await writeFile(join(runDir, 'summary.json'), `${json}\n`);
    console.log(`R07-A1: ${report.passed} passed / ${report.failed} failed / ${report.skipped} skipped`);
    if (failed) process.exitCode = 1;
  }
}

main().catch((error) => { console.error(`R07-A1 stopped: ${error.code ?? error.name}`); process.exitCode = 1; });
