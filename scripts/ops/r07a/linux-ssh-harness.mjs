/** Opt-in Windows driver support. Importing this module starts no process or connection. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const RUNTIME_ROOT = 'D:/tmp/yixun-r07-nginx';
export const HOST_PORT = 18443;
const OPENSSL = 'D:/Anaconda/Library/bin/openssl.exe';
const RESERVED_PORTS = new Set([8080, 8766, 8879, 13308, 13328, 18870, HOST_PORT, 3306, 33060]);
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'";
const shQuote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function launch(program, args, { cwd, input, outputLimit = 1024 * 1024 } = {}) {
  const child = spawn(program, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let bytes = 0;
  let overflow = false;
  const out = [];
  const done = new Promise((resolve) => {
    child.once('error', () => resolve({ code: -1, stdout: '', overflow }));
    child.once('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), overflow }));
  });
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes <= outputLimit) out.push(chunk);
    else { overflow = true; child.kill(); }
  });
  child.stderr.resume(); // Do not preserve potentially sensitive child diagnostics.
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  return { child, done };
}

export async function run(program, args, options = {}) {
  const { child, done } = launch(program, args, options);
  let timer;
  try {
    return await Promise.race([done, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('R07A3_COMMAND_TIMEOUT')), options.timeout ?? 30_000);
    })]);
  } catch (error) {
    child.kill();
    await done;
    throw error;
  } finally { clearTimeout(timer); }
}

export async function powershell(script, options) {
  return run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from("[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; " +
      script, 'utf16le').toString('base64')], options);
}

export async function issueCertificates(dir) {
  const openssl = process.platform === 'win32' ? OPENSSL : 'openssl';
  const cwd = join(dir, 'certificate-work');
  await mkdir(cwd, { mode: 0o700 });
  const ssl = async (...args) => {
    const result = await run(openssl, args, { cwd });
    assert.equal(result.code, 0, 'OPENSSL_COMMAND_FAILED');
    return result.stdout;
  };
  if (process.platform === 'win32') assert.match(await ssl('version'), /^OpenSSL 3\.6\.0\b/u);
  await writeFile(join(cwd, 'req.cnf'), '[req]\ndistinguished_name = dn\n[dn]\ncommonName = Common Name\n');
  for (const ca of ['ca', 'other']) {
    await ssl('req', '-config', 'req.cnf', '-x509', '-newkey', 'rsa:2048', '-noenc', '-sha256', '-days', '2',
      '-subj', '/CN=R07-A3 disposable ' + randomBytes(8).toString('hex'),
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout', ca + '.key', '-out', ca + '.crt');
  }
  await ssl('req', '-config', 'req.cnf', '-newkey', 'rsa:2048', '-noenc', '-sha256',
    '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  const leaf = '[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n' +
    'extendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n';
  await writeFile(join(cwd, 'leaf.cnf'), leaf);
  await ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '1', '-sha256', '-extfile', 'leaf.cnf', '-extensions', 'leaf', '-out', 'server.crt');
  await mkdir(join(cwd, 'issued'));
  await writeFile(join(cwd, 'index'), '');
  await writeFile(join(cwd, 'serial'), '1000\n');
  await writeFile(join(cwd, 'ca.cnf'), '[ca]\ndefault_ca=issuer\n[issuer]\ncertificate=ca.crt\nprivate_key=ca.key\n' +
    'database=index\nserial=serial\nnew_certs_dir=issued\ndefault_md=sha256\npolicy=policy\nx509_extensions=leaf\n' +
    '[policy]\ncommonName=supplied\n' + leaf);
  await ssl('ca', '-batch', '-notext', '-config', 'ca.cnf', '-startdate', '200101000000Z', '-enddate', '200102000000Z',
    '-in', 'server.csr', '-out', 'expired.crt');
  return Object.fromEntries(await Promise.all(['ca.crt', 'other.crt', 'server.crt', 'server.key', 'expired.crt']
    .map(async (name) => [name, await readFile(join(cwd, name), 'utf8')])));
}

export async function recycleRunChild(root, name) {
  assert.match(name, /^[a-zA-Z0-9._-]+$/u);
  assert(name !== '.' && name !== '..', 'INVALID_RECYCLE_TARGET');
  const parent = await realpath(root);
  const target = join(parent, name);
  const actual = await realpath(target).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (actual === null) return;
  assert.equal(actual.toLowerCase(), target.toLowerCase(), 'RUNTIME_CLEANUP_PATH_REDIRECTED');
  const result = await powershell('Add-Type -AssemblyName Microsoft.VisualBasic; ' +
    '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(' + psQuote(actual) +
    ",'OnlyErrorDialogs','SendToRecycleBin'); if (Test-Path -LiteralPath " + psQuote(actual) + ') { exit 1 }');
  assert.equal(result.code, 0, 'RUN_DIRECTORY_NOT_RECYCLED');
}

async function getIdentity(repo) {
  const helper = join(repo, 'scripts/windows/get-walker-azure-ssh.ps1');
  const result = await powershell('& ' + psQuote(helper) + ' -UserName azureuser | ConvertTo-Json -Compress');
  assert.equal(result.code, 0, 'PINNED_SSH_IDENTITY_UNAVAILABLE');
  const identity = JSON.parse(result.stdout);
  assert.equal(identity.Address, '100.105.79.96');
  assert.equal(identity.Target, 'azureuser@100.105.79.96');
  for (const option of ['StrictHostKeyChecking=yes', 'HostKeyAlgorithms=ssh-ed25519', 'HostKeyAlias=20.247.49.90',
    'BatchMode=yes', 'IdentitiesOnly=yes', 'UpdateHostKeys=no']) assert(identity.Options.includes(option));
  return identity;
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('error', () => resolve(false));
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.setTimeout(450, () => { socket.destroy(); resolve(false); });
  });
}

async function allocateLoopbackPort() {
  for (let n = 0; n < 5; n++) {
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (!RESERVED_PORTS.has(port)) return port;
  }
  throw new Error('LOOPBACK_PORT_UNAVAILABLE');
}

export async function waitUntil(fn, timeout, errorCode) {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(75);
  } while (Date.now() < end);
  throw new Error(errorCode);
}

export async function createSshHarness(repo) {
  const { Ssh, Options, Target } = await getIdentity(repo);
  const agent = await readFile(join(repo, 'scripts/ops/r07a/linux-remote-agent.py'));
  assert(agent.length <= 256 * 1024);
  const loader = 'import sys;s=sys.stdin.buffer.read(int(sys.stdin.buffer.readline(12)));' +
    'exec(compile(s,"<r07a3>","exec"),{"__name__":"__main__","AGENT_SOURCE":s})';
  return {
    async call(action, runId, payload = {}) {
      assert(['preflight', 'pull', 'start', 'snapshot', 'stop', 'cleanup'].includes(action));
      assert.match(runId, /^[a-f0-9]{16}$/u);
      const input = Buffer.concat([Buffer.from(String(agent.length) + '\n'), agent, Buffer.from(JSON.stringify(payload))]);
      const result = await run(Ssh, [...Options, '-T', Target,
        'python3 -B -c ' + shQuote(loader) + ' ' + action + ' ' + runId], {
        input, timeout: action === 'pull' || action === 'start' ? 180_000 : 60_000,
      });
      assert(!result.overflow, 'R07A3_REMOTE_RESPONSE_TOO_LARGE');
      let response;
      try { response = JSON.parse(result.stdout); } catch { throw new Error('R07A3_REMOTE_PROTOCOL_ERROR_' + action); }
      if (result.code !== 0 || response?.ok !== true) {
        const code = typeof response?.error === 'string' && /^[A-Z0-9_]{1,64}$/u.test(response.error)
          ? response.error : 'R07A3_REMOTE_ACTION_FAILED';
        throw Object.assign(new Error(code), { code, action });
      }
      return response;
    },
    async openTunnel() {
      const port = await allocateLoopbackPort();
      const proc = launch(Ssh, [...Options, '-T', '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3', '-L', '127.0.0.1:' + port + ':127.0.0.1:' + HOST_PORT, Target]);
      let closed = false;
      const close = async () => {
        if (!closed) { closed = true; proc.child.kill(); }
        await proc.done;
        await waitUntil(async () => !await canConnect(port), 3000, 'SSH_LOOPBACK_PORT_NOT_RELEASED');
      };
      try {
        await waitUntil(async () => {
          if (proc.child.exitCode !== null || !proc.child.pid) throw new Error('SSH_TUNNEL_NOT_OWNED');
          const result = await powershell('$listeners=@(Get-NetTCPConnection -State Listen -LocalPort ' + port +
            ' -ErrorAction SilentlyContinue); if ($listeners.Count -eq 1 -and $listeners[0].LocalAddress -eq ' +
            "'127.0.0.1' -and $listeners[0].OwningProcess -eq " + proc.child.pid + ') { Write-Output OWNED }');
          return result.code === 0 && result.stdout.trim() === 'OWNED';
        }, 10_000, 'SSH_TUNNEL_BIND_NOT_VERIFIED');
        return { port, pid: proc.child.pid, close };
      } catch (error) { await close(); throw error; }
    },
  };
}

export function openHttps({ port, ca, path, method = 'GET', headers = {}, tlsVersion, servername = 'localhost' }) {
  let protocol;
  const { promise, resolve, reject } = Promise.withResolvers();
  const req = httpsRequest({ hostname: '127.0.0.1', port, path, method, headers, agent: false,
    servername, ca, rejectUnauthorized: true, minVersion: tlsVersion, maxVersion: tlsVersion }, (res) => {
    const chunks = [];
    let length = 0;
    res.on('error', reject);
    res.on('data', (chunk) => {
      length += chunk.length;
      if (length > 5 * 1024 * 1024) req.destroy(new Error('PROBE_RESPONSE_CAP_EXCEEDED'));
      else chunks.push(chunk);
    });
    res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, protocol, body: Buffer.concat(chunks) }));
  });
  req.once('socket', (socket) => socket.once('secureConnect', () => { protocol = socket.getProtocol(); }));
  req.once('error', reject);
  req.setTimeout(75_000, () => req.destroy(new Error('PROBE_HTTP_TIMEOUT')));
  void promise.catch(() => {});
  return { req, response: promise };
}

export function buildMultipart(parts, boundary = 'r07a3-' + randomBytes(12).toString('hex')) {
  assert.match(boundary, /^[a-zA-Z0-9-]{12,64}$/u);
  const blocks = [];
  for (const { name, data, filename, mime } of parts) {
    assert.match(name, /^[a-zA-Z0-9_]+$/u);
    assert(!filename || /^[a-zA-Z0-9_.-]+$/u.test(filename));
    assert(!filename || ['image/jpeg', 'application/octet-stream'].includes(mime));
    const disposition = 'Content-Disposition: form-data; name="' + name + '"' +
      (filename ? '; filename="' + filename + '"\r\nContent-Type: ' + mime : '');
    blocks.push(Buffer.from('--' + boundary + '\r\n' + disposition + '\r\n\r\n'), Buffer.from(data), Buffer.from('\r\n'));
  }
  blocks.push(Buffer.from('--' + boundary + '--\r\n'));
  return { body: Buffer.concat(blocks), type: 'multipart/form-data; boundary=' + boundary };
}
