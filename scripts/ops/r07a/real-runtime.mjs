/** R07-A2 process ownership, read-only observations, and fixed D2 database. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath, lstat } from 'node:fs/promises';
import { request as http } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const dbPort = 13328;
export const inferencePort = 18870;
export const dbUuid = 'da6700e2-f388-11f1-8000-080058000005';
export const configDigest = 'a4a593fe85c13c717db149fd5b4a46c0a4c6cd363dcb535f3378619f072b3c02';
export const versions = {
  modelBundleVersion: 'r02-bundle-v1', preprocessVersion: 'r02-bgr112-sface-minifas80-v1', policyVersion: 'r02-policy-v1',
};
export const fixedFreePorts = [8080, 8766, 8879, 10093, 13308, dbPort, inferencePort];
const databaseRoot = 'D:/tmp/yixun-d2-mysql84';
const mysqlDir = 'C:/Program Files/MySQL/MySQL Server 8.4';

export function need(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code: 'R07A2_' + code });
}
export const psQuote = (s) => "'" + s.replaceAll("'", "''") + "'";
export async function bound(promise, ms, code) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => { try { need(false, code); } catch (error) { reject(error); } }, ms);
    })]);
  } finally { clearTimeout(timer); }
}
export async function until(test, ms, code) {
  const end = Date.now() + ms;
  do { if (await test()) return; await delay(100); } while (Date.now() < end);
  need(false, code);
}
export function launch(program, args, options = {}) {
  const child = spawn(program, args, { windowsHide: true, ...options });
  const done = new Promise((ok) => {
    child.once('error', () => ok(-1));
    child.once('close', (code) => ok(code ?? -1));
  });
  child.stdin?.on('error', () => {});
  return { child, done };
}
export async function command(program, args, { cwd, env, input, timeout = 25_000 } = {}) {
  const { child, done } = launch(program, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let diagnostic = '';
  child.stdout.setEncoding('utf8').on('data', (data) => { if (output.length < 131072) output += data; });
  child.stderr.setEncoding('utf8').on('data', (data) => { if (diagnostic.length < 131072) diagnostic += data; });
  child.stdin.end(input);
  try { return { code: await bound(done, timeout, 'COMMAND_TIMEOUT'), output, diagnostic }; }
  catch (error) { if (child.exitCode === null && child.signalCode === null) child.kill(); await done; throw error; }
}
export function ps(source, cwd, timeout) {
  const script = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; " +
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' + source;
  return command('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { cwd, timeout });
}
export async function listeners() {
  const infos = await Promise.all(['TCP', 'TCPv6'].map((protocol) => command('netstat.exe', ['-ano', '-p', protocol])));
  need(infos.every((result) => result.code === 0), 'LISTENER_ENUMERATION');
  return infos.flatMap((info) => info.output.split(/\r?\n/u).flatMap((line) => {
    const v = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/iu.exec(line);
    return v ? [{ address: v[1], port: Number(v[2]), pid: Number(v[3]) }] : [];
  }));
}
export async function assertOwnedListener(port, pids) {
  const rows = (await listeners()).filter((row) => row.port === port);
  need(rows.length === 1 && rows[0].address === '127.0.0.1' && pids.includes(rows[0].pid),
    'LISTENER_NOT_OWNED_LOOPBACK_' + port);
  return rows[0];
}
export async function isFree(port) { return !(await listeners()).some((row) => row.port === port); }
export function direct(port, path, headers = {}) {
  return new Promise((ok, reject) => {
    const req = http({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      const parts = [];
      let length = 0;
      res.on('error', reject).on('data', (part) => {
        length += part.length;
        if (length > 32768) req.destroy(new Error('DIRECT_RESPONSE_LIMIT'));
        else parts.push(part);
      }).on('end', () => {
        const body = Buffer.concat(parts).toString('utf8');
        let json;
        try { json = JSON.parse(body); } catch { /* status-only endpoints */ }
        ok({ status: res.statusCode, body, json });
      });
    });
    req.on('error', reject).setTimeout(3500, () => req.destroy(new Error('DIRECT_TIMEOUT')));
    req.end();
  });
}
async function checkPhysical(path, kind) {
  const info = await lstat(path);
  const physical = await realpath(path);
  need(!info.isSymbolicLink() && (kind === 'dir' ? info.isDirectory() : info.isFile())
    && physical.toLowerCase() === resolve(path).toLowerCase(), 'UNEXPECTED_PHYSICAL_PATH');
}
export async function readD2Secrets() {
  need(Boolean(process.env.LOCALAPPDATA), 'LOCALAPPDATA_REQUIRED');
  const path = join(process.env.LOCALAPPDATA, 'yixun', 'd2-local-secrets', 'mysql-d2-creds.dpapi.json');
  await checkPhysical(path, 'file');
  const data = await ps("Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); " +
    '$cfg=[IO.File]::ReadAllText(' + psQuote(path) + ') | ConvertFrom-Json; $r=@{};\n' +
    "foreach ($k in @('rootPassword','appPassword','viewerPassword','adminPassword')) {" +
    "$s=ConvertTo-SecureString -String $cfg.$k; try { $r[$k]=[pscredential]::new('d2',$s).GetNetworkCredential().Password } finally { $s.Dispose() }" +
    '}; $r | ConvertTo-Json -Compress');
  need(data.code === 0, 'DPAPI_CREDENTIAL_READ');
  const secrets = JSON.parse(data.output);
  need(Object.keys(secrets).length === 4 && Object.values(secrets).every((v) => typeof v === 'string'
    && /^[!-~]{16,160}$/u.test(v)), 'DPAPI_CREDENTIAL_SHAPE');
  return secrets;
}

const mysqlBase = ['--no-defaults', '--no-login-paths', '--protocol=TCP', '--host=127.0.0.1',
  '--port=13328', '--connect-timeout=4'];
const tables = ['face_challenge', 'face_consent_record', 'face_rate_limit', 'face_template',
  'jwt_revocation', 'jwt_revocation_checkpoint', 'operation_log', 'sys_role', 'sys_user'];
const expectedGrant = "GRANT SELECT, INSERT, UPDATE, DELETE ON \u0060face\\_d2\\_app\u0060.* TO \u0060face_d2_app\u0060@\u0060127.0.0.1\u0060";
const templateQuery = 'SELECT status,row_version,CAST(revoked_at AS CHAR),' +
  ' (embedding_ciphertext IS NULL AND aes_nonce IS NULL AND aes_tag IS NULL) FROM face_template ORDER BY template_id;' +
  " SELECT COUNT(*) FROM jwt_revocation WHERE revocation_reason='LOGOUT';";
const serverQuery = 'SELECT @@version,@@port,@@bind_address,@@server_uuid,@@datadir,@@transaction_isolation,' +
  '@@time_zone,@@read_only,@@super_read_only,@@global.partial_revokes,@@max_connections,' +
  '@@global.general_log,@@global.slow_query_log,@@global.log_bin;';
const schemaQuery = 'SELECT CURRENT_USER(),DATABASE(); SHOW GRANTS FOR CURRENT_USER(); ' +
  "SELECT CONCAT(table_name,':',engine) FROM information_schema.tables WHERE table_schema=DATABASE()" +
  ' AND table_name IN (' + tables.map((v) => "'" + v + "'").join(',') + ') ORDER BY table_name; ' +
  "SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='face_template'" +
  " AND index_name='uk_face_template_active_user' AND non_unique=0 AND seq_in_index=1 AND column_name='active_user_id'; " +
  "SELECT COUNT(*) FROM information_schema.table_constraints WHERE constraint_schema=DATABASE() AND table_name='face_challenge'" +
  " AND constraint_name='ck_face_challenge_bindings' AND constraint_type='CHECK' AND enforced='YES'; " +
  "SELECT checkpoint_status,min_valid_iat_epoch_ms,(checkpoint_status='READY' AND min_valid_iat_epoch_ms>0" +
  " AND UNIX_TIMESTAMP()*1000>=min_valid_iat_epoch_ms AND activated_at IS NOT NULL)" +
  " FROM jwt_revocation_checkpoint WHERE checkpoint_key='GLOBAL_JWT_CUTOFF'; " +
  "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='population_miniterm';";
export async function startDatabase(secrets, own, record) {
  await checkPhysical(databaseRoot, 'dir');
  for (const name of ['data', 'tmp', 'log', 'run', 'evidence']) await checkPhysical(join(databaseRoot, name), 'dir');
  const auto = await readFile(join(databaseRoot, 'data', 'auto.cnf'), 'ascii');
  need(/^server-uuid=([a-f0-9-]+)\r?$/mu.exec(auto)?.[1] === dbUuid && await isFree(dbPort), 'D2_PRESTART_IDENTITY');
  const pidFile = join(databaseRoot, 'run', 'mysqld.pid');
  need(await lstat(pidFile).then(() => false, (e) => e.code === 'ENOENT'), 'D2_PID_FILE_ALREADY_EXISTS');
  const child = launch(join(mysqlDir, 'bin', 'mysqld.exe'), [
    '--no-defaults', '--basedir=' + mysqlDir, '--datadir=' + databaseRoot + '/data', '--tmpdir=' + databaseRoot + '/tmp',
    '--log-error=' + databaseRoot + '/log/mysqld.err', '--pid-file=' + pidFile, '--bind-address=127.0.0.1', '--port=13328',
    '--mysqlx=OFF', '--skip-log-bin', '--default-time-zone=+00:00', '--no-monitor',
  ], { cwd: databaseRoot, stdio: 'ignore' });
  const childPid = child.child.pid;
  const assertPid = async () => {
    need(child.child.exitCode === null && child.child.signalCode === null && Number.isInteger(childPid)
      && Number((await readFile(pidFile, 'ascii')).trim()) === childPid, 'D2_PID_CHANGED');
    await assertOwnedListener(dbPort, [childPid]);
  };
  const sanitizedEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^MYSQL/iu.test(k)));
  async function mysql(sql, root = false) {
    need(sql.trimEnd().endsWith(';') && sql.split(';').filter((s) => s.trim()).every((s) => /^\s*(?:SELECT|SHOW GRANTS)\b/iu.test(s)),
      'D2_READ_ONLY_QUERY_REQUIRED');
    await assertPid();
    const result = await command(join(mysqlDir, 'bin', 'mysql.exe'), [...mysqlBase,
      '--user=' + (root ? 'root' : 'face_d2_app'), '--database=face_d2_app', '--batch', '--raw', '--skip-column-names'],
    { input: sql + '\n', env: { ...sanitizedEnv, MYSQL_PWD: root ? secrets.rootPassword : secrets.appPassword }, timeout: 8000 });
    need(result.code === 0, 'D2_QUERY_FAILED');
    return result.output.trimEnd().split(/\r?\n/u).filter(Boolean);
  }
  own(async () => {
    if (child.child.exitCode !== null) { need(await isFree(dbPort), 'D2_UNOWNED_LISTENER'); return; }
    await assertPid();
    const rows = await mysql("SELECT COUNT(*) FROM information_schema.processlist WHERE id<>CONNECTION_ID()" +
      " AND (db='face_d2_app' OR user='face_d2_app'); SELECT COUNT(*) FROM information_schema.innodb_trx;", true);
    need(rows.join(',') === '0,0', 'D2_ACTIVE_SESSIONS_OR_TRANSACTIONS');
    const shutdown = await command(join(mysqlDir, 'bin', 'mysqladmin.exe'), [...mysqlBase, '--user=root', 'shutdown'],
      { env: { ...sanitizedEnv, MYSQL_PWD: secrets.rootPassword }, timeout: 25000 });
    need(shutdown.code === 0 && await bound(child.done, 25000, 'D2_SHUTDOWN_WAIT') === 0, 'D2_SHUTDOWN_EXIT');
    await until(() => isFree(dbPort), 6000, 'D2_PORT_REMAINED');
    record('MySQL graceful shutdown', { pid: childPid, exit: 0, activeSessions: 0, innodbTransactions: 0 });
  });
  await Promise.race([until(() => assertPid().then(() => true, () => false), 25000, 'D2_DATABASE_NOT_READY'),
    child.done.then(() => need(false, 'D2_DATABASE_EARLY_EXIT'))]);
  const [server] = await mysql(serverQuery);
  const [version, port, bind, uuid, datadir, isolation, timeZone, ro, sro, partial, pool, general, slow, bin] = server.split('\t');
  need(version === '8.4.8' && port === String(dbPort) && bind === '127.0.0.1' && uuid === dbUuid
    && datadir.replaceAll('\\', '/').replace(/\/$/u, '').toLowerCase() === databaseRoot.toLowerCase() + '/data'
    && isolation === 'REPEATABLE-READ' && timeZone === '+00:00' && ro === '0' && sro === '0' && partial === '0'
    && Number(pool) >= 12 && general === '0' && slow === '0' && bin === '0', 'D2_FINGERPRINT');
  const got = await mysql(schemaQuery);
  const expected = ['face_d2_app@127.0.0.1\tface_d2_app',
    'GRANT USAGE ON *.* TO \u0060face_d2_app\u0060@\u0060127.0.0.1\u0060', expectedGrant,
    ...tables.map((name) => name + ':InnoDB'), '1', '1', 'READY\t1796790659000\t1', '0'];
  need(got.join('\n') === expected.join('\n'), 'D2_GRANTS_SCHEMA_OR_WATERMARK');
  async function observe({ challengeId } = {}) {
    let suffix = '';
    if (challengeId !== undefined) {
      need(/^[A-Za-z0-9_-]{43}$/u.test(challengeId), 'CHALLENGE_FORMAT');
      const hash = createHash('sha256').update(challengeId, 'ascii').digest('hex');
      suffix = " SELECT status FROM face_challenge WHERE challenge_id_hash=UNHEX('" + hash + "');";
    }
    const rows = await mysql(templateQuery + suffix);
    need(rows.length >= 2 && rows.length <= (challengeId ? 3 : 2)
      && rows[0].startsWith('REVOKED\t2\t') && /^\d+$/u.test(rows[1]), 'D2_TEMPLATE_BASELINE_MOVED');
    const [status, rowVersion, revokedAt, payload] = rows[0].split('\t');
    need(revokedAt === '2026-12-09 05:46:43.847' && payload === '1', 'D2_REVOKED_PAYLOAD_OR_HISTORY_MOVED');
    return { template: [{ status, rowVersion: Number(rowVersion), revokedAt, payloadAllNull: true }],
      revocations: Number(rows[1]), challengeStatus: rows[2] ?? null };
  }
  const before = await observe();
  const accounts = await mysql("SELECT CONCAT(u.username,':',r.role_code) FROM sys_user u" +
    " JOIN sys_role r ON u.role_id=r.role_id WHERE u.status='ENABLED' ORDER BY u.username;");
  need(accounts.join(',') === 'd2_admin:SYSTEM_ADMIN,d2_viewer:QUERY_VIEWER', 'D2_ENABLED_ACCOUNTS_CHANGED');
  record('MySQL fingerprint, grants, schema and baseline', { pid: childPid, version, port: Number(port), bind, uuid,
    isolation, timeZone, readOnly: false, partialRevokes: false, maxConnections: Number(pool), generalSlowBinlogDisabled: true,
    grants: ['USAGE', 'SELECT/INSERT/UPDATE/DELETE only on face_d2_app'], tables, activeTemplateUniqueIndex: true,
    bindingsCheckEnforced: true, checkpoint: { status: 'READY', cutoff: 1796790659000, readinessVerified: 1 },
    existingTemplate: before.template, revokedTokensBefore: before.revocations, enabledRoleCodes: ['SYSTEM_ADMIN', 'QUERY_VIEWER'] });
  async function materials() {
    const rows = await mysql("SELECT COUNT(*) FROM business_application a JOIN sys_user u ON u.user_id=a.applicant_user_id" +
      " WHERE u.status='ENABLED' AND u.username IN ('d2_viewer','d2_admin') AND a.status IN ('DRAFT','RETURNED');" +
      " SELECT COUNT(DISTINCT u.user_id) FROM sys_user u JOIN sys_role r ON r.role_id=u.role_id" +
      " JOIN sys_permission p ON p.permission_code='material:upload' AND p.status='ENABLED'" +
      " LEFT JOIN sys_role_permission rp ON rp.role_id=u.role_id AND rp.permission_id=p.permission_id" +
      " WHERE u.status='ENABLED' AND u.username IN ('d2_viewer','d2_admin')" +
      " AND (r.role_code='SYSTEM_ADMIN' OR rp.permission_id IS NOT NULL);");
    need(rows.length === 2 && rows.every((value) => /^\d+$/u.test(value)), 'D2_MATERIALS_PREFLIGHT');
    need(Number(rows[0]) === 0 || Number(rows[1]) === 0, 'MATERIALS_FIXTURE_REQUIRES_SEPARATE_TEST_PATH');
    return { status: 'NOT_RUN', eligibleDrafts: Number(rows[0]), enabledUploadRoles: Number(rows[1]), reference: 'R07-A1 H2 4 MiB returned 201' };
  }
  return { datadir, observe, materials };
}
