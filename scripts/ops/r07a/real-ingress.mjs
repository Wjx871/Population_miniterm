/** R07-A2: isolated Windows HTTPS ingress using the unchanged R07-A1 single template. */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, readdirSync, watch } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { request as https } from 'node:https';
import { connect, createServer as createTcp } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { need, ps, psQuote, command, launch, until, bound, assertOwnedListener, isFree, fixedFreePorts } from './real-runtime.mjs';

const host = '127.0.0.1';
const base = 'D:/tmp/yixun-r07-nginx';
const nginx = `${base}/nginx-1.30.8/nginx.exe`;
const openssl = 'D:/Anaconda/Library/bin/openssl.exe';
const prohibited = new Set([...fixedFreePorts, 3306, 33060]);
const assetPins = [
  ['nginx-1.30.8.zip', 2775867, 'ccd0c03ff665d4534e6595e455624ededc9eeb11a81a6a128920fcc928be1151'],
  ['nginx-1.30.8.zip.asc', 898, '623d6d42c8739d19eb72fe5abfa3c5287edc1979c70c5016d2b0de37720cb798'],
  ['nginx-1.30.8/nginx.exe', 6622208, '4114597a00814c144de174f7d2a586a0233e9bda53c5d39cc7a19c26438b5fad'],
];
const slash = (path) => path.replaceAll('\\', '/');
const canonical = (path) => slash(path).toLowerCase();
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER']);
const logKeys = ['time', 'method', 'status', 'requestTime', 'traceId', 'upstream', 'upstreamStatus', 'upstreamTime'];
const sensitiveLog = /(?:\b(?:Authorization|Cookie|X-Face-Internal-Token|content-disposition)\s*:|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)/iu;

async function assetInfo(cwd) {
  const assets = [];
  for (const [name, size, pinned] of assetPins) {
    const path = join(base, name);
    const stat = await lstat(path);
    need(stat.isFile() && !stat.isSymbolicLink() && stat.size === size
      && canonical(await realpath(path)) === canonical(path), 'NGINX_ASSET_PATH_OR_SIZE');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    const sha256 = hash.digest('hex');
    need(sha256 === pinned, 'NGINX_ASSET_DIGEST');
    assets.push({ name, bytes: size, sha256 });
  }
  const nv = await command(nginx, ['-V'], { cwd });
  const sv = await command(openssl, ['version'], { cwd });
  const strings = nv.output + nv.diagnostic;
  need(nv.code === 0 && /nginx\/1\.30\.8\b/u.test(strings) && /OpenSSL 3\.5\.9\b/u.test(strings)
    && sv.code === 0 && /^OpenSSL 3\.6\.0\b/u.test(sv.output), 'NGINX_OR_OPENSSL_VERSION');
  return { assets, nginx: '1.30.8', nginxOpenSsl: '3.5.9', openssl: '3.6.0' };
}

async function generateCertificates(cwd) {
  await writeFile(join(cwd, 'req.cnf'), '[req]\ndistinguished_name=dn\n[dn]\ncommonName=Common Name\n', { flag: 'wx' });
  async function ssl(...args) {
    need((await command(openssl, args, { cwd })).code === 0, 'TEST_CERTIFICATE_GENERATION');
  }
  for (const label of ['ca', 'other']) {
    await ssl('req', '-config', 'req.cnf', '-x509', '-newkey', 'rsa:2048', '-noenc', '-sha256', '-days', '2',
      '-subj', `/CN=R07-A2 isolated ${label} ${randomBytes(5).toString('hex')}`,
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout', `${label}.key`, '-out', `${label}.crt`);
  }
  await ssl('req', '-config', 'req.cnf', '-newkey', 'rsa:2048', '-noenc', '-sha256', '-subj', '/CN=localhost',
    '-keyout', 'server.key', '-out', 'server.csr');
  const ext = 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n';
  await writeFile(join(cwd, 'leaf.cnf'), `[leaf]\n${ext}`, { flag: 'wx' });
  await ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1',
    '-sha256', '-extfile', 'leaf.cnf', '-extensions', 'leaf', '-out', 'server.crt');
  await mkdir(join(cwd, 'issued'));
  await writeFile(join(cwd, 'index'), '', { flag: 'wx' });
  await writeFile(join(cwd, 'serial'), '1000\n', { flag: 'wx' });
  await writeFile(join(cwd, 'ca.cnf'), `[ca]\ndefault_ca=issuer\n[issuer]\ncertificate=ca.crt\nprivate_key=ca.key\ndatabase=index\nserial=serial\nnew_certs_dir=issued\ndefault_md=sha256\npolicy=policy\nx509_extensions=leaf\n[policy]\ncommonName=supplied\n[leaf]\n${ext}`, { flag: 'wx' });
  await ssl('ca', '-batch', '-notext', '-config', 'ca.cnf', '-startdate', '200101000000Z', '-enddate', '200102000000Z',
    '-in', 'server.csr', '-out', 'expired.crt');
  return Object.fromEntries(await Promise.all(['ca.crt', 'other.crt', 'server.crt', 'server.key', 'expired.crt']
    .map(async (file) => [file, await readFile(join(cwd, file))])));
}

async function freePort(ports) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const server = createTcp();
    await new Promise((ok, fail) => server.once('error', fail).listen(0, host, ok));
    const { port } = server.address();
    await new Promise((ok, fail) => server.close((error) => error ? fail(error) : ok()));
    if (!prohibited.has(port) && !ports.has(port)) { ports.add(port); return port; }
  }
  need(false, 'NO_DISTINCT_LOOPBACK_PORT');
}

function reachable(port) {
  return new Promise((ok) => {
    const socket = connect({ host, port });
    socket.once('error', () => ok(false));
    socket.setTimeout(400, () => { socket.destroy(); ok(false); });
    socket.once('connect', () => { socket.destroy(); ok(true); });
  });
}

function observeTemp(dir) {
  const seen = new Set();
  let failed = false;
  function sample() {
    need(!failed, 'NGINX_TEMP_WATCH_FAILURE');
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isDirectory()) seen.add(join(entry.parentPath, entry.name));
    }
    return seen.size;
  }
  const watcher = watch(dir, { recursive: true, persistent: false }, (_, name) => {
    if (name) seen.add(join(dir, name));
    else failed = true;
  });
  watcher.on('error', () => { failed = true; });
  const poll = setInterval(() => { try { sample(); } catch { failed = true; } }, 15);
  poll.unref();
  return Object.freeze({ dir, sample, stop() { clearInterval(poll); watcher.close(); return sample(); } });
}

async function logText(file) {
  const stat = await lstat(file);
  need(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024, 'NGINX_LOG_FILE');
  const data = await readFile(file);
  need(data.length <= 1024 * 1024, 'NGINX_LOG_FILE');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  need(!sensitiveLog.test(text), 'NGINX_LOG_SENSITIVE_PATTERN');
  return text;
}

async function accessRows(dir, upstreamPort) {
  const path = join(dir, 'logs', 'access.log');
  let raw;
  await until(async () => { raw = await logText(path); return raw.length === 0 || raw.endsWith('\n'); }, 1500, 'NGINX_LOG_PARTIAL');
  await logText(join(dir, 'logs', 'error.log'));
  return raw.split(/\r?\n/u).filter(Boolean).map((line) => {
    const row = JSON.parse(line);
    const upstream = `${host}:${upstreamPort}`;
    need(row && Object.keys(row).length === logKeys.length && logKeys.every((key) => Object.hasOwn(row, key))
      && [...line.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length === logKeys.length, 'NGINX_ACCESS_SCHEMA');
    for (const field of ['upstream', 'upstreamStatus', 'upstreamTime']) {
      // The A1 JSON format emits an empty string for an uninitialized Nginx variable.
      if (row[field] === '') row[field] = '-';
    }
    need(typeof row.time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/u.test(row.time)
      && methods.has(row.method) && Number.isInteger(row.status) && row.status >= 100 && row.status <= 599
      && typeof row.requestTime === 'number' && Number.isFinite(row.requestTime) && row.requestTime >= 0
      && typeof row.traceId === 'string' && /^[a-f\d]{32}$/u.test(row.traceId)
      && (row.upstream === '-' || row.upstream === upstream)
      && typeof row.upstreamStatus === 'string' && /^(?:-|[1-5]\d\d)$/u.test(row.upstreamStatus)
      && typeof row.upstreamTime === 'string' && /^(?:-|\d+\.\d{3})$/u.test(row.upstreamTime)
      && (row.upstream !== '-' || (row.upstreamStatus === '-' && row.upstreamTime === '-')), 'NGINX_ACCESS_SCHEMA');
    return Object.freeze(row);
  });
}

function send(ca, port, { path = '/api/health', method = 'GET', headers = {}, body, transport = 'length', tls = {} } = {}) {
  need(['length', 'chunked', 'slow'].includes(transport) && typeof path === 'string' && path.startsWith('/')
    && !path.startsWith('//') && (body === undefined || Buffer.isBuffer(body) || typeof body === 'string'), 'HTTPS_REQUEST_OPTIONS');
  const payload = typeof body === 'string' ? Buffer.from(body) : body;
  const fields = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  need(fields['transfer-encoding'] === undefined, 'HTTPS_CALLER_TRANSFER_ENCODING');
  if (transport === 'length' && payload !== undefined) {
    need(fields['content-length'] === undefined || String(fields['content-length']) === String(payload.length), 'HTTPS_CONTENT_LENGTH');
    fields['content-length'] = String(payload.length);
  } else if (transport !== 'length') {
    need(payload?.length > 1 && fields['content-length'] === undefined, 'HTTPS_CHUNKED_BODY');
    fields['transfer-encoding'] = 'chunked';
  }
  return new Promise((ok, fail) => {
    const req = https({ hostname: host, port, path, method, headers: fields, agent: false,
      ca: tls.ca ?? ca, servername: tls.servername ?? 'localhost', minVersion: tls.minVersion ?? 'TLSv1.2',
      maxVersion: tls.maxVersion ?? 'TLSv1.3', rejectUnauthorized: true }, (res) => {
      const tlsProtocol = res.socket.getProtocol();
      const pieces = [];
      let length = 0;
      res.on('data', (part) => {
        length += part.length;
        if (length > 12 * 1024 * 1024) req.destroy(new Error('HTTPS_RESPONSE_LIMIT'));
        else pieces.push(part);
      });
      res.once('error', fail);
      res.once('end', () => {
        const response = Buffer.concat(pieces);
        let json = null;
        if (/^application\/json(?:\s*;|$)/iu.test(res.headers['content-type'] ?? '')) {
          try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response)); } catch { /* retain HTTP response */ }
        }
        ok({ status: res.statusCode, headers: res.headers, body: response, json, tlsProtocol });
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('HTTPS_REQUEST_TIMEOUT')), 16_000);
    req.once('close', () => clearTimeout(timer));
    req.once('error', fail);
    if (transport === 'length') { req.end(payload); return; }
    void (async () => {
      const partSize = Math.ceil(payload.length / 5);
      for (let offset = 0; offset < payload.length; offset += partSize) {
        if (req.destroyed) return;
        req.write(payload.subarray(offset, offset + partSize));
        if (offset + partSize < payload.length) await delay(transport === 'slow' ? 120 : 0);
      }
      if (!req.destroyed) req.end();
    })().catch((error) => req.destroy(error));
  });
}

export async function makeIngress({ repo, runDir, own, record, ports }) {
  need(process.platform === 'win32' && ports instanceof Set && typeof own === 'function' && typeof record === 'function', 'INGRESS_RUNTIME');
  const root = await realpath(runDir);
  need(canonical(root) === canonical(resolve(runDir)), 'INGRESS_RUN_DIR_REDIRECTED');
  await record('Approved portable Nginx and OpenSSL pins', await assetInfo(root));
  const work = join(root, 'certificate-work');
  await mkdir(work);
  let material;
  const certificateDirs = new Map([[work, () => true]]);
  own(async () => {
    material?.['server.key'].fill(0);
    for (const [path, canRecycle] of certificateDirs) {
      need(canRecycle(), 'NGINX_TLS_STILL_IN_USE');
      const actual = await realpath(path);
      need(canonical(actual) === canonical(path), 'NGINX_CERT_DIR_REDIRECTED');
      const quoted = psQuote(actual);
      need((await ps(`Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(${quoted},'OnlyErrorDialogs','SendToRecycleBin'); if (Test-Path -LiteralPath ${quoted}) { exit 1 }`, root)).code === 0,
        'NGINX_CERT_DIR_NOT_RECYCLED');
    }
  });
  material = await generateCertificates(work);
  const certs = Object.freeze(Object.fromEntries(['ca.crt', 'other.crt', 'server.crt', 'expired.crt'].map((key) => [key, Buffer.from(material[key])])));
  const template = await readFile(join(repo, 'config/nginx/face-auth-https-isolated.conf.template'), 'utf8');
  const active = new WeakSet();

  async function start(upstreamPort, name, certificate = 'server.crt') {
    need(Number.isInteger(upstreamPort) && upstreamPort > 0 && upstreamPort <= 65535 && !prohibited.has(upstreamPort)
      && typeof name === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(name)
      && ['server.crt', 'expired.crt'].includes(certificate), 'NGINX_INSTANCE_OPTIONS');
    const dir = join(root, name);
    await mkdir(dir);
    const tlsDir = join(dir, 'tls');
    await mkdir(tlsDir);
    let closed = false;
    let started = false;
    certificateDirs.set(tlsDir, () => !started || closed);
    await Promise.all([mkdir(join(dir, 'logs')), mkdir(join(dir, 'temp', 'client'), { recursive: true }),
      mkdir(join(dir, 'temp', 'proxy'), { recursive: true }),
      writeFile(join(tlsDir, 'server.crt'), material[certificate], { flag: 'wx', mode: 0o600 }),
      writeFile(join(tlsDir, 'server.key'), material['server.key'], { flag: 'wx', mode: 0o600 })]);
    const port = await freePort(ports);
    const config = template.replaceAll('@@HTTPS_PORT@@', String(port)).replaceAll('@@UPSTREAM_1_PORT@@', String(upstreamPort));
    need(config !== template && !config.includes('@@'), 'NGINX_SINGLE_TEMPLATE_PLACEHOLDERS');
    await writeFile(join(dir, 'nginx.conf'), config, { flag: 'wx' });
    const args = ['-p', `${slash(dir)}/`, '-c', 'nginx.conf'];
    need((await command(nginx, [...args, '-t'], { cwd: dir })).code === 0, 'NGINX_CONFIG_TEST');
    const clientTemp = observeTemp(join(dir, 'temp', 'client'));
    let proxyTemp;
    own(async () => { clientTemp.stop(); proxyTemp?.stop(); });
    proxyTemp = observeTemp(join(dir, 'temp', 'proxy'));
    const { child, done } = launch(nginx, [...args, '-g', 'daemon off;'], { cwd: dir, stdio: 'ignore' });
    started = true;
    const masterPid = child.pid;
    const pidFile = join(dir, 'nginx.pid');
    const readPid = async () => {
      try { return Number((await readFile(pidFile, 'ascii')).trim()); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };
    let workerPids = [];
    let front;
    async function workers() {
      const query = await ps(`Get-CimInstance Win32_Process -Filter ${psQuote(`ParentProcessId=${masterPid} AND Name='nginx.exe'`)} | Select-Object -ExpandProperty ProcessId`, dir);
      need(query.code === 0, 'NGINX_WORKER_ENUMERATION');
      const pids = query.output.trim().split(/\s+/u).filter(Boolean).map(Number);
      need(pids.every((pid) => Number.isSafeInteger(pid) && pid > 0 && pid !== masterPid), 'NGINX_WORKER_PID');
      return pids;
    }
    async function close() {
      if (closed) return;
      if (masterPid && child.exitCode === null && child.signalCode === null) {
        need(await readPid() === masterPid, 'NGINX_QUIT_PID_NOT_OWNED');
        if (!workerPids.length) workerPids = await workers();
        need((await command(nginx, [...args, '-s', 'quit'], { cwd: dir })).code === 0, 'NGINX_QUIT');
      }
      need(await bound(done, 20_000, 'NGINX_QUIT_TIMEOUT') === 0, 'NGINX_EXIT');
      await until(() => isFree(port), 5000, 'NGINX_PORT_NOT_RELEASED');
      const check = await ps(`Get-Process -Id ${[masterPid, ...workerPids].join(',')} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id; exit 0`, dir);
      need(check.code === 0 && !check.output.trim(), 'NGINX_PID_STILL_RUNNING');
      closed = true;
      if (front) active.delete(front);
    }
    own(close);
    need(Number.isSafeInteger(masterPid) && masterPid > 0, 'NGINX_MASTER_PID');
    await until(async () => await readPid() === masterPid && await reachable(port), 8000, 'NGINX_LISTEN_TIMEOUT');
    await until(async () => { workerPids = await workers(); return workerPids.length === 1; }, 5000, 'NGINX_WORKER_COUNT');
    const pids = Object.freeze([masterPid, ...workerPids]);
    async function verify() {
      need(!closed && child.exitCode === null && child.signalCode === null && await readPid() === masterPid, 'NGINX_MASTER_NOT_OWNED');
      return assertOwnedListener(port, pids);
    }
    const listener = await verify();
    const ownership = Object.freeze({ masterPid, workerPids: Object.freeze(workerPids), listenerPid: listener.pid, pids, verify });
    front = Object.freeze({ port, dir, clientTemp, proxyTemp, ownership, close, readLogs: () => accessRows(dir, upstreamPort) });
    active.add(front);
    await record('Owned HTTPS ingress', { name: basename(dir), port, upstreamPort, masterPid, workerPids, listenerPid: listener.pid });
    return front;
  }

  return Object.freeze({ start, certs, request(front, options) {
    need(active.has(front), 'HTTPS_TARGET_NOT_OWNED');
    return send(material['ca.crt'], front.port, options);
  } });
}

export async function runIsolatedProxyFaults({ ingress, own, ports, record }) {
  const count = { disconnect: 0, timeout: 0 };
  const testPath = '/api/me/face/reauth';
  const stub = createHttp((req, res) => {
    const fault = req.headers['x-r07a2-proxy-fault'];
    if (req.method !== 'POST' || req.url !== testPath || !Object.hasOwn(count, fault)) { res.writeHead(404).end(); return; }
    count[fault]++;
    req.resume();
    req.once('end', () => { if (fault === 'disconnect') req.socket.destroy(); });
  });
  const port = await freePort(ports);
  await new Promise((ok, fail) => stub.once('error', fail).listen(port, host, ok));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    const done = new Promise((ok, fail) => stub.close((error) => error ? fail(error) : ok()));
    stub.closeAllConnections();
    await bound(done, 3000, 'ISOLATED_PROXY_STUB_CLOSE');
    stopped = true;
  };
  own(stop);
  const front = await ingress.start(port, 'proxy-fault-isolated');
  for (const [fault, status] of [['disconnect', 502], ['timeout', 504]]) {
    const reply = await ingress.request(front, { path: testPath, method: 'POST', body: '', headers: { 'x-r07a2-proxy-fault': fault } });
    need(reply.status === status && reply.json === null && /^text\/html\b/iu.test(reply.headers['content-type'] ?? '')
      && count[fault] === 1, 'ISOLATED_PROXY_FAULT_RESULT');
    const trace = reply.headers['x-trace-id'];
    await until(async () => (await front.readLogs()).some((row) => row.traceId === trace && row.status === status
      && row.upstream === `${host}:${port}` && row.upstreamStatus === String(status)), 2500, 'ISOLATED_PROXY_FAULT_TRACE');
  }
  need(count.disconnect === 1 && count.timeout === 1 && front.clientTemp.sample() === 0 && front.proxyTemp.sample() === 0,
    'ISOLATED_PROXY_FAULT_COUNTS');
  await front.close();
  await stop();
  const result = { scope: 'ISOLATED_LOOPBACK_STUB', upstreamRequests: { 502: count.disconnect, 504: count.timeout }, json: false };
  await record('Non-JSON proxy 502 and 504, one upstream dispatch each', result);
  return result;
}
