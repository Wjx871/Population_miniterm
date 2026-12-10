/** R08's isolated MySQL runtime. Importing this module performs no I/O. */
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assertOwnedListener, bound, command, dbPort, dbUuid, isFree, launch, ps, psQuote, until } from '../r07a/real-runtime.mjs';
import { TARGET_SCHEMA } from './r08-config.mjs';

export const R08_MYSQL = Object.freeze({
  schema: TARGET_SCHEMA, host: '127.0.0.1', port: dbPort, uuid: dbUuid,
  datadir: 'D:/tmp/yixun-d2-mysql84/data', migrator: 'face_d2_r08_mig',
  app: 'face_d2_r08', observer: 'face_d2_r08_obs',
});

const { schema, host, port, uuid, datadir, migrator, app, observer } = R08_MYSQL;
const schemaGrant = schema.replaceAll('_', '\\_');
const d2Root = 'D:/tmp/yixun-d2-mysql84';
const mysqlDir = 'C:/Program Files/MySQL/MySQL Server 8.4';
const databaseFiles = new URL('../../../doc/database/', import.meta.url);
const stageB = Object.freeze([
  { key: 'viewer', user: 'r08b_viewer', role: 'QUERY_VIEWER', department: 'QUERY', secret: 'stageBViewerPassword' },
  { key: 'admin', user: 'r08b_admin', role: 'SYSTEM_ADMIN', department: 'SYSTEM', secret: 'stageBAdminPassword' },
]);
const accounts = Object.freeze([
  { name: migrator, secret: 'migratorPassword', grants: [
    'SELECT', 'INSERT', 'UPDATE', 'CREATE', 'REFERENCES', 'INDEX', 'ALTER',
    'EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE',
  ] },
  { name: app, secret: 'appPassword', grants: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
  { name: observer, secret: 'observerPassword', grants: ['SELECT'], global: 'PROCESS' },
]);
const secretKeys = [...accounts, ...stageB].map(({ secret }) => secret);
const requiredTables = ['face_challenge', 'face_consent_record', 'face_rate_limit', 'face_template',
  'jwt_revocation', 'jwt_revocation_checkpoint', 'operation_log', 'sys_role', 'sys_user'];
const oldUse = /^[ \t]*USE[ \t]+population_miniterm[ \t]*;[ \t]*(?:\r?\n|$)/gimu;
const olderMigrationsWithUse = new Set([1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 16, 17, 18, 19]);
const immutableSql = [
  ['population_miniterm.sql', 'c32528683981b4e54ca340a54bf43fbb3ff244ac'],
  ['V4_001_system_auth_rbac.sql', 'f3b44af69d4a8dc51d59e9fa117e73c5f9cefe08'],
  ['V4_002_business_application_approval.sql', '9fca9f53cb63654a653d457e5961931f7fff3cb7'],
  ['V4_003_household_migration_archive.sql', '20e560b416d72aa63f47354a1041a2dfc76a6899'],
  ['V4_004_cancellation_and_household_archive.sql', 'dcec38b402f36bdfe9be9fe4cd15d8381855bc0f'],
  ['V4_005_floating_population_residence_permit.sql', 'bd27b0190dde725400030e3a99a291777ed28a47'],
  ['V4_006_export_audit_permission.sql', 'ef3c8cc24453167ae6a8782bb9b7418000dd8643'],
  ['V4_007_household_master_data.sql', 'e3e2482d17b589ea46ae086da927327d400963f6'],
  ['V4_008_reference_data_certificate.sql', '3592ad1d8d8820a349a6ebe10d476c6ab55cd59e'],
  ['V4_009_key_population.sql', 'c8e7f29f2f2f2858efde7ee48ee5ca6ea032da54'],
  ['V4_010_query_statistics.sql', 'd26bd502a136c256711fc4e62a137e5a4bd3e601'],
  ['V4_011_application_return.sql', '74528bb360a34e22c7309f5f50129b0ba74fcefa'],
  ['V4_012_dashboard_viewer_scope.sql', 'ed22607cb3818614cd1ddf86677f1ffcbf116cff'],
  ['V4_013_person_idcard_image.sql', '26083054c15eabe4b01c85dafcad387c66a293f7'],
  ['V4_014_person_initial_scope.sql', 'edb76bc7efe78a58dcf5ada2d488522b0648c0b3'],
  ['V4_015_ai_precheck_async.sql', '07409cefe654b24dd2683547d825657bdca54236'],
  ['V4_016_s4a_entity_resolution.sql', 'd1102f497eb9c2aa3c798e262fcd8aa6f5e17447'],
  ['V4_017_s4a_resolution_retention_indexes.sql', '3e4b73e22731e4b9ed7a02c82bdf04f9069c9490'],
  ['V4_018_s4b_confirm_draft_binding.sql', '20d5957fb7f3929b79048ab8fa33ee8b65a4fb5b'],
  ['V4_019_migration_batch_reuse.sql', '9f55046aea92b8930a3d820f64bc72503d0a5222'],
  ['V4_020_jwt_revocation.sql', '9d88abd85bb06ceb756171a42bec76ed94da08c8'],
  ['V4_021_floating_statistics_index.sql', '16fe1aeae1cc78fad27bd3da93de0737a18f44b2'],
  ['V4_022_face_auth_core.sql', 'ecdc242cab53a5632ab8a766eb3d0af7f2dde887'],
  ['activate_jwt_revocation_checkpoint.sql', '818b98c647279bfc3a337e0f87f5f196d549bacb'],
];

function requireValue(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
const ident = (value) => '`' + value + '`';
const principal = (user) => ident(user) + '@' + ident(host);
const parsedInteger = (v) => typeof v === 'string' && /^\d+$/u.test(v) && Number.isSafeInteger(Number(v));

/** Apply only the approved baseline projection and historical USE removal. */
export function projectR08Sql(source, sequence) {
  requireValue(typeof source === 'string' && source.length > 0
    && (sequence === 'activate' || Number.isInteger(sequence) && sequence >= 0 && sequence <= 22),
  'R08_INVALID_FROZEN_SQL');
  let sql = source;
  if (sequence === 0) {
    const cut = '-- Phase 03 final household migration shape (fresh initialization only).';
    requireValue(sql.split(cut).length === 2, 'R08_INVALID_BASELINE_BOUNDARY');
    sql = sql.split(cut)[0];
    const create = /^CREATE DATABASE IF NOT EXISTS population_miniterm\r?\n[ \t]+DEFAULT CHARACTER SET utf8mb4\r?\n[ \t]+DEFAULT COLLATE utf8mb4_unicode_ci;\r?\n/u;
    requireValue(create.test(sql), 'R08_INVALID_BASELINE_SCHEMA');
    sql = sql.replace(create, '');
    for (const line of [
      /^[ \t]+initial_scope_user_id BIGINT NULL,\r?\n/gmu,
      /^[ \t]+initial_scope_department_id BIGINT NULL,\r?\n/gmu,
      /^[ \t]+initial_scope_region_code VARCHAR\(20\) NULL,\r?\n/gmu,
      /^[ \t]+KEY idx_person_initial_scope_user \(initial_scope_user_id\),\r?\n/gmu,
      /^[ \t]+KEY idx_person_initial_scope_department \(initial_scope_department_id\),\r?\n/gmu,
      /^[ \t]+KEY idx_person_initial_scope_region \(initial_scope_region_code\)\r?\n/gmu,
    ]) {
      requireValue([...sql.matchAll(line)].length === 1, 'R08_INVALID_BASELINE_INITIAL_SCOPE');
      sql = sql.replace(line, '');
    }
    sql = sql.replace(/(UNIQUE KEY uk_person_id_card \(id_card\)),(?=\r?\n\))/u, '$1');
    requireValue(!sql.includes('initial_scope_'), 'R08_INVALID_BASELINE_SCOPE_PROJECTION');
  }
  requireValue([...sql.matchAll(oldUse)].length === (sequence === 0 || olderMigrationsWithUse.has(sequence) ? 1 : 0),
    'R08_INVALID_HISTORICAL_DATABASE_STATEMENT');
  sql = sql.replace(oldUse, '');
  requireValue(!/^[ \t]*(?:USE\b|(?:CREATE|ALTER|DROP)[ \t]+(?:SCHEMA|DATABASE)\b)/imu.test(sql),
    'R08_UNEXPECTED_DATABASE_STATEMENT');
  return sql;
}

export function assertR08Grants(user, grantRows) {
  const account = accounts.find(({ name }) => name === user);
  requireValue(account && Array.isArray(grantRows) && grantRows.length === 2, 'R08_INVALID_DATABASE_GRANTS');
  const suffix = ' TO ' + principal(user);
  const globals = 'GRANT ' + (account.global || 'USAGE') + ' ON *.*' + suffix;
  const target = ' ON ' + ident(schemaGrant) + '.*' + suffix;
  const local = grantRows.find((row) => typeof row === 'string' && row.startsWith('GRANT ') && row.endsWith(target));
  requireValue(grantRows.includes(globals) && local
    && same(local.slice(6, -target.length).split(', ').sort(), [...account.grants].sort()), 'R08_INVALID_DATABASE_GRANTS');
  return true;
}

export function hashR08ChallengeId(challengeId) {
  requireValue(typeof challengeId === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(challengeId),
    'R08_INVALID_CHALLENGE_ID');
  return sha256(challengeId);
}

async function frozenMigrations() {
  return Promise.all(immutableSql.map(async ([name, hash], i) => {
    const raw = await readFile(new URL(i === 0 || i === 23 ? name : 'migrations/' + name, databaseFiles));
    const source = raw.toString('utf8');
    const canonical = Buffer.from(source.replaceAll('\r\n', '\n'), 'utf8');
    const blobHash = (bytes) => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    requireValue(Buffer.from(source, 'utf8').equals(raw) && (blobHash(raw) === hash || blobHash(canonical) === hash),
      'R08_FROZEN_SQL_MISMATCH');
    const projected = projectR08Sql(source, i === 23 ? 'activate' : i);
    return projected === source ? raw : Buffer.from(projected, 'utf8');
  }));
}

async function checkPhysical(path, type) {
  const info = await lstat(path);
  requireValue(!info.isSymbolicLink() && (type === 'file' ? info.isFile() : info.isDirectory())
    && (await realpath(path)).toLowerCase() === resolve(path).toLowerCase(), 'R08_UNEXPECTED_PHYSICAL_PATH');
}

async function readCredentials(kind, create = false) {
  // All decrypted values stay in pipes or child process memory. The script's argv contains no secret.
  const isRoot = kind === 'd2';
  const keys = isRoot ? ['rootPassword'] : secretKeys;
  const source = `
    Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')
    $known=[Environment]::GetFolderPath('LocalApplicationData')
    if (!$known -or !$env:LOCALAPPDATA -or
        [IO.Path]::GetFullPath($known).TrimEnd([char]92) -ine [IO.Path]::GetFullPath($env:LOCALAPPDATA).TrimEnd([char]92)) {
      throw 'INVALID_KNOWN_FOLDER'
    }
    function Check-Physical([string]$name, [bool]$dir) {
      $attrs=[IO.File]::GetAttributes($name)
      if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or
          ([bool]($attrs -band [IO.FileAttributes]::Directory) -ne $dir)) { throw 'INVALID_CREDENTIAL_PATH' }
    }
    $walk=[IO.DirectoryInfo]::new($known)
    while ($walk) { Check-Physical $walk.FullName $true; $walk=$walk.Parent }
    $shared=Join-Path $known 'yixun'
    Check-Physical $shared $true
    $dir=Join-Path $shared ${psQuote(isRoot ? 'd2-local-secrets' : 'r08-local-secrets')}
    $name=${psQuote(isRoot ? 'mysql-d2-creds.dpapi.json' : 'mysql-r08-creds.dpapi.json')}
    $path=Join-Path $dir $name
    $keys=@(${keys.map(psQuote).join(',')})
    if (${create ? '$true' : '$false'}) {
      if (!(Test-Path -LiteralPath $dir)) { [void](New-Item -Path $dir -ItemType Directory) }
      Check-Physical $dir $true
      if (!(Test-Path -LiteralPath $path)) {
        if (@(Get-ChildItem -LiteralPath $dir -Force).Count -ne 0) { throw 'CREDENTIAL_PATH_CONFLICT' }
        $encrypted=@{}; $rng=[Security.Cryptography.RandomNumberGenerator]::Create(); $bytes=New-Object byte[] 32
        try {
          foreach ($k in $keys) {
            $rng.GetBytes($bytes)
            $plaintext=[BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant()
            $secure=ConvertTo-SecureString -String $plaintext -AsPlainText -Force
            try { $encrypted[$k]=ConvertFrom-SecureString -SecureString $secure }
            finally { $secure.Dispose(); $plaintext=$null }
          }
        } finally { [Array]::Clear($bytes,0,$bytes.Length); $rng.Dispose() }
        $encoded=[Text.UTF8Encoding]::new($false).GetBytes(($encrypted | ConvertTo-Json -Compress))
        $file=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $file.Write($encoded,0,$encoded.Length); $file.Flush($true) } finally { $file.Dispose() }
      }
    }
    Check-Physical $dir $true
    Check-Physical $path $false
    if ((Get-Item -LiteralPath $path -Force).Length -gt 16384) { throw 'CREDENTIAL_FILE_LIMIT' }
    $encrypted=[IO.File]::ReadAllText($path) | ConvertFrom-Json
    if (${isRoot ? '$false' : '$true'} -and @($encrypted.PSObject.Properties).Count -ne $keys.Count) {
      throw 'INVALID_CREDENTIAL_FIELDS'
    }
    $out=@{}; foreach ($k in $keys) {
      $s=ConvertTo-SecureString -String $encrypted.$k
      try { $out[$k]=[pscredential]::new('r08',$s).GetNetworkCredential().Password }
      finally { $s.Dispose() }
    }
    $out | ConvertTo-Json -Compress
  `;
  const result = await ps(source);
  requireValue(result.code === 0, isRoot ? 'R08_D2_ROOT_DPAPI_READ' : 'R08_DPAPI_CREDENTIAL_ACCESS');
  let value;
  try { value = JSON.parse(result.output); } catch { requireValue(false, 'R08_DPAPI_CREDENTIAL_SHAPE'); }
  requireValue(value && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)
    && typeof value[key] === 'string' && (isRoot ? /^[!-~]{16,160}$/u : /^[a-f0-9]{64}$/u).test(value[key]))
    && new Set(Object.values(value)).size === keys.length, 'R08_DPAPI_CREDENTIAL_SHAPE');
  return value;
}

const mysqlArgs = ['--no-defaults', '--no-login-paths', '--protocol=TCP', '--host=' + host,
  '--port=' + port, '--connect-timeout=4'];
const fingerprintFields = '@@version,@@port,@@bind_address,@@server_uuid,@@datadir,@@session.transaction_isolation,'
  + '@@session.time_zone,@@read_only,@@super_read_only,@@global.partial_revokes,@@max_connections,'
  + '@@global.general_log,@@global.slow_query_log,@@global.log_bin';
const normalizedDatadir = "LOWER(TRIM(TRAILING '/' FROM REPLACE(@@datadir, CHAR(92), '/')))";
const fingerprintGuard = "@@version='8.4.8' AND @@port=" + port + ' AND @@bind_address=' + quote(host)
  + ' AND @@server_uuid=' + quote(uuid) + ' AND ' + normalizedDatadir + '=' + quote(datadir)
  + " AND @@session.transaction_isolation='REPEATABLE-READ' AND @@session.time_zone='+00:00'"
  + ' AND @@read_only=0 AND @@super_read_only=0 AND @@global.partial_revokes=0 AND @@max_connections>=29'
  + ' AND @@global.general_log=0 AND @@global.slow_query_log=0 AND @@global.log_bin=0';
const queryEnd = 'R08_END_83cb68d5';
const dataSource = new WeakMap();

function mysqlEnv(password) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^mysql/iu.test(key))), MYSQL_PWD: password };
}

function guardSql(condition) {
  // In batch mode an invalid PREPARE stops mysql before any following statement.
  return "SET @r08_guard_sql=IF((" + condition + "),'SELECT 1 INTO @r08_guard_ok','r08_guard_failed');"
    + ' PREPARE r08_guard FROM @r08_guard_sql; EXECUTE r08_guard; DEALLOCATE PREPARE r08_guard;\n';
}

async function bootDatabase(own, record, rootPassword) {
  await checkPhysical(d2Root, 'dir');
  for (const child of ['data', 'tmp', 'log', 'run', 'evidence']) await checkPhysical(join(d2Root, child), 'dir');
  const autoFile = join(d2Root, 'data', 'auto.cnf');
  await checkPhysical(autoFile, 'file');
  const auto = await readFile(autoFile, 'ascii');
  const pidFile = join(d2Root, 'run', 'mysqld.pid');
  requireValue(/^server-uuid=([a-f0-9-]+)\r?$/mu.exec(auto)?.[1] === uuid && await isFree(port)
    && await lstat(pidFile).then(() => false, (e) => e.code === 'ENOENT'), 'R08_D2_PRESTART_IDENTITY');
  const child = launch(join(mysqlDir, 'bin', 'mysqld.exe'), [
    '--no-defaults', '--basedir=' + mysqlDir, '--datadir=' + datadir, '--tmpdir=' + d2Root + '/tmp',
    '--log-error=' + d2Root + '/log/mysqld.err', '--pid-file=' + pidFile, '--bind-address=' + host, '--port=' + port,
    '--mysqlx=OFF', '--skip-log-bin', '--default-time-zone=+00:00', '--no-monitor',
  ], { cwd: d2Root, stdio: 'ignore' });
  const pid = child.child.pid;
  const assertPid = async () => {
    requireValue(Number.isInteger(pid) && child.child.exitCode === null && child.child.signalCode === null,
      'R08_D2_NOT_RUNNING');
    await checkPhysical(pidFile, 'file');
    requireValue(Number((await readFile(pidFile, 'ascii')).trim()) === pid, 'R08_D2_PID_CHANGED');
    await assertOwnedListener(port, [pid]);
  };
  async function mysql(user, password, target, sql, timeout = 9000) {
    await assertPid();
    const identity = (target === null ? 'DATABASE() IS NULL' : 'BINARY DATABASE()=' + quote(target))
      + (user === 'root' ? " AND SUBSTRING_INDEX(CURRENT_USER(),'@',1)='root'"
        : ' AND BINARY CURRENT_USER()=' + quote(user + '@' + host));
    const head = guardSql(fingerprintGuard + ' AND ' + identity);
    const input = Buffer.concat([Buffer.from(head), Buffer.from(sql), Buffer.from('\nSELECT ' + quote(queryEnd) + ';\n')]);
    let result;
    try {
      result = await command(join(mysqlDir, 'bin', 'mysql.exe'), [...mysqlArgs, '--user=' + user,
        ...(target ? ['--database=' + target] : []), '--default-character-set=utf8mb4', '--batch', '--binary-mode',
        '--skip-reconnect', '--local-infile=0', '--raw', '--skip-column-names'],
      { input, env: mysqlEnv(password), timeout });
    } finally { input.fill(0); }
    const rows = result.output.trimEnd().split(/\r?\n/u);
    requireValue(result.code === 0 && rows.pop() === queryEnd, 'R08_MYSQL_QUERY_FAILED');
    return rows;
  }
  const root = (sql, target = null, timeout) => mysql('root', rootPassword, target, sql, timeout);
  let d2Before;
  own(async () => {
    if (child.child.exitCode !== null || child.child.signalCode !== null || !Number.isInteger(pid)) {
      requireValue(await isFree(port), 'R08_D2_UNOWNED_LISTENER');
      return;
    }
    await assertPid();
    const rows = await root("SELECT COUNT(*) FROM information_schema.processlist WHERE id<>CONNECTION_ID()"
      + " AND command<>'Daemon' AND user NOT IN ('event_scheduler','system user');"
      + ' SELECT COUNT(*) FROM information_schema.innodb_trx;');
    requireValue(same(rows, ['0', '0']), 'R08_ACTIVE_SESSIONS_OR_TRANSACTIONS');
    if (d2Before) await assertD2Unchanged(root, d2Before);
    const shut = await command(join(mysqlDir, 'bin', 'mysqladmin.exe'), [...mysqlArgs, '--user=root', 'shutdown'],
      { env: mysqlEnv(rootPassword) });
    requireValue(shut.code === 0 && await bound(child.done, 25000, 'R08_D2_SHUTDOWN_WAIT') === 0, 'R08_D2_SHUTDOWN');
    await until(() => isFree(port), 6000, 'R08_D2_PORT_REMAINED');
    record('MySQL graceful shutdown', { pid, activeSessions: 0, innodbTransactions: 0 });
  });
  await Promise.race([until(() => assertPid().then(() => true, () => false), 25000, 'R08_D2_DATABASE_NOT_READY'),
    child.done.then(() => requireValue(false, 'R08_D2_DATABASE_EARLY_EXIT'))]);
  const rows = await root('SELECT ' + fingerprintFields + ';');
  const fields = rows[0]?.split('\t');
  requireValue(rows.length === 1 && fields?.length === 14, 'R08_D2_FINGERPRINT');
  const [version, , , , actualDatadir, isolation, timeZone, , , , maxConnections] = fields;
  d2Before = await d2Snapshot(root);
  record('MySQL fixed instance and D2 history', {
    pid, version, host, port, uuid, datadir: actualDatadir, isolation, timeZone, maxConnections: Number(maxConnections),
    d2: d2Evidence(d2Before),
  });
  return { root, mysql, pid, actualDatadir, d2Before };
}

const d2TemplateDigest = "SHA2(JSON_ARRAY(t.template_id,t.user_id,t.template_version,t.row_version,t.status,"
  + "t.key_version,t.aad_version,t.model_version,t.preprocess_version,t.policy_version,t.consent_version,"
  + "t.enrolled_at,t.updated_at,t.revoked_at,HEX(t.embedding_ciphertext),HEX(t.aes_nonce),HEX(t.aes_tag)),256)";
async function d2Snapshot(root) {
  const rows = await root("SELECT COUNT(*),"
    + "COALESCE(SUM(BINARY u.username='d2_viewer' AND t.status='REVOKED' AND t.row_version=2"
    + " AND t.revoked_at='2026-12-09 05:46:43.847' AND t.embedding_ciphertext IS NULL"
    + " AND t.aes_nonce IS NULL AND t.aes_tag IS NULL),0)"
    + ' FROM face_template t LEFT JOIN sys_user u ON u.user_id=t.user_id;'
    + ' SELECT ' + d2TemplateDigest
    + ' FROM face_template t ORDER BY t.template_id LIMIT 2;'
    + " SELECT checkpoint_status,min_valid_iat_epoch_ms FROM jwt_revocation_checkpoint"
    + " WHERE checkpoint_key='GLOBAL_JWT_CUTOFF';"
    + ' SELECT COUNT(*) FROM jwt_revocation;'
    + ' SELECT SHA2(JSON_ARRAY(revocation_id,jti_sha256,user_id,expires_at_epoch_ms,token_expires_at,'
    + ' revoked_at,revocation_reason,instance_id,trace_id,created_at),256)'
    + ' FROM jwt_revocation ORDER BY revocation_id LIMIT 1001;', 'face_d2_app');
  requireValue(rows[0] === '1\t1' && rows[2] === 'READY\t1796790659000'
    && parsedInteger(rows[3]) && Number(rows[3]) <= 1000 && rows.length === 4 + Number(rows[3])
    && [rows[1], ...rows.slice(4)].every((row) => /^[a-f0-9]{64}$/u.test(row)), 'R08_D2_HISTORICAL_BASELINE');
  return { revocations: Number(rows[3]), digest: sha256(rows.join('\n')) };
}

function d2Evidence(snapshot) {
  return { unchanged: true, revokedTemplateCount: 1, payloadAllNull: true, revocations: snapshot.revocations,
    digest: snapshot.digest };
}

async function assertD2Unchanged(root, baseline) {
  const current = await d2Snapshot(root);
  requireValue(same(current, baseline), 'R08_D2_HISTORY_CHANGED');
  return d2Evidence(current);
}

const stockSchemaAbsent = "SELECT COUNT(*) FROM information_schema.schemata WHERE LOWER(schema_name)='population_miniterm';";
const exactSchema = "SELECT schema_name,default_character_set_name,default_collation_name FROM information_schema.schemata"
  + ' WHERE LOWER(schema_name)=' + quote(schema) + ';';
const r08Principals = 'SELECT User,Host,account_locked,plugin FROM mysql.user WHERE LOWER(User) IN ('
  + accounts.map(({ name }) => quote(name)).join(',') + ') ORDER BY BINARY User,BINARY Host;';
const expectedPrincipals = accounts.map(({ name }) => name + '\t' + host + '\tN\tcaching_sha2_password').sort();

async function readFootprint(root) {
  const [stock, ...rows] = await root(stockSchemaAbsent + exactSchema + r08Principals);
  requireValue(stock === '0', 'R08_COURSE_SCHEMA_VISIBLE');
  if (rows.length === 0) return 'NEW';
  requireValue(rows[0] === schema + '\tutf8mb4\tutf8mb4_unicode_ci'
    && same(rows.slice(1).sort(), expectedPrincipals), 'R08_EXISTING_DATABASE_CONFLICT');
  return 'EXISTING';
}

async function createSchema(runtime, secrets, files) {
  const { root, mysql } = runtime;
  const freshGuard = "(SELECT COUNT(*) FROM information_schema.schemata WHERE LOWER(schema_name) IN ("
    + "'population_miniterm'," + quote(schema) + '))=0 AND (SELECT COUNT(*) FROM mysql.user WHERE LOWER(User) IN ('
    + accounts.map(({ name }) => quote(name)).join(',') + '))=0';
  const statements = [
    guardSql(freshGuard),
    'CREATE DATABASE ' + ident(schema) + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
  ];
  for (const { name, secret, grants, global } of accounts) {
    statements.push('CREATE USER ' + principal(name) + ' IDENTIFIED WITH caching_sha2_password BY '
      + quote(secrets[secret]) + ';');
    statements.push('GRANT ' + grants.join(', ') + ' ON ' + ident(schemaGrant) + '.* TO ' + principal(name) + ';');
    if (global) statements.push('GRANT ' + global + ' ON *.* TO ' + principal(name) + ';');
  }
  await root(statements.join('\n'));
  requireValue(await readFootprint(root) === 'EXISTING', 'R08_INITIAL_DATABASE_FOOTPRINT');
  for (const { name, secret } of accounts) {
    assertR08Grants(name, await mysql(name, secrets[secret], schema, 'SHOW GRANTS FOR CURRENT_USER();'));
  }

  // Never rerun schema DDL or activation against an existing schema. A partial first init is a conflict.
  const chunks = [
    Buffer.from('SET @r00_expected_schema=' + quote(schema) + '; SET @r00_verified_existing=0;\n'),
    ...files.slice(0, -1).flatMap((file) => [file, Buffer.from('\n')]),
    Buffer.from("UPDATE sys_user SET status='DISABLED' WHERE status='ENABLED';\n"),
    files.at(-1),
  ];
  await mysql(migrator, secrets.migratorPassword, schema, Buffer.concat(chunks), 240000);
}

async function verifySchema(runtime, secrets) {
  const { root, mysql } = runtime;
  requireValue(await readFootprint(root) === 'EXISTING', 'R08_DATABASE_NOT_INITIALIZED');
  for (const { name, secret } of accounts) {
    assertR08Grants(name, await mysql(name, secrets[secret], schema, 'SHOW GRANTS FOR CURRENT_USER();'));
  }
  const rows = await mysql(app, secrets.appPassword, schema, exactSchema
    + " SELECT CONCAT(table_name,':',engine) FROM information_schema.tables WHERE table_schema=DATABASE()"
    + ' AND table_name IN (' + requiredTables.map(quote).join(',') + ') ORDER BY table_name;'
    + " SELECT CONCAT(non_unique,':',seq_in_index,':',column_name,':',is_visible,':',IF(sub_part IS NULL,1,0))"
    + " FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='face_template'"
    + " AND index_name='uk_face_template_active_user' ORDER BY seq_in_index;"
    + " SELECT CONCAT(table_name,':',constraint_name,':',enforced) FROM information_schema.table_constraints"
    + " WHERE constraint_schema=DATABASE() AND constraint_type='CHECK' AND ("
    + " (table_name='face_challenge' AND constraint_name='ck_face_challenge_bindings')"
    + " OR (table_name='face_template' AND constraint_name='ck_face_template_payload')) ORDER BY table_name;"
    + " SELECT COUNT(*) FROM sys_user WHERE status='ENABLED' AND BINARY username NOT IN ("
    + stageB.map(({ user }) => quote(user)).join(',') + ');'
    + " SELECT checkpoint_status,min_valid_iat_epoch_ms,(checkpoint_status='READY' AND min_valid_iat_epoch_ms>0"
    + " AND UNIX_TIMESTAMP()*1000>=min_valid_iat_epoch_ms AND activated_at IS NOT NULL)"
    + " FROM jwt_revocation_checkpoint WHERE checkpoint_key='GLOBAL_JWT_CUTOFF';"
    + stockSchemaAbsent);
  const expected = [
    schema + '\tutf8mb4\tutf8mb4_unicode_ci', ...requiredTables.map((name) => name + ':InnoDB'),
    '0:1:active_user_id:YES:1', 'face_challenge:ck_face_challenge_bindings:YES',
    'face_template:ck_face_template_payload:YES', '0',
  ];
  const [status, cutoff, ready] = rows.at(-2)?.split('\t') ?? [];
  requireValue(same(rows.slice(0, -2), expected) && rows.at(-1) === '0'
    && status === 'READY' && parsedInteger(cutoff) && Number(cutoff) > 0 && ready === '1',
  'R08_SCHEMA_OR_CHECKPOINT_CONFLICT');
  return { tables: [...requiredTables], activeTemplateUniqueIndex: true, bindingsCheckEnforced: true,
    checkpoint: { status, cutoff: Number(cutoff), utcReady: true } };
}

async function open({ own, record = () => {} } = {}, initialize = false) {
  requireValue(typeof own === 'function' && typeof record === 'function', 'R08_REQUIRED_PROCESS_OWNER');
  // Check frozen bytes before a future --init can start an isolated server.
  const files = initialize ? await frozenMigrations() : null;
  const { rootPassword } = await readCredentials('d2');
  const runtime = await bootDatabase(own, record, rootPassword);
  const footprint = await readFootprint(runtime.root);
  requireValue(initialize || footprint === 'EXISTING', 'R08_DATABASE_NOT_INITIALIZED');
  const create = initialize && footprint === 'NEW';
  const secrets = await readCredentials('r08', create);
  requireValue(Object.values(secrets).every((value) => value !== rootPassword), 'R08_DPAPI_CREDENTIAL_REUSE');
  if (create) await createSchema(runtime, secrets, files);
  const structure = await verifySchema(runtime, secrets);
  const d2 = await assertD2Unchanged(runtime.root, runtime.d2Before);
  record('MySQL R08 grants, schema and checkpoint', { schema, action: create ? 'CREATED' : 'VERIFIED', ...structure, d2 });
  const dbUrl = 'jdbc:mysql://' + host + ':' + port + '/' + schema
    + '?createDatabaseIfNotExist=false&connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true';
  const db = Object.freeze({
    pid: runtime.pid, datadir: runtime.actualDatadir,
    javaDbConfig: () => ({ dbUrl, dbUsername: app, dbPassword: secrets.appPassword,
      expectedSchema: schema, expectedServerUuid: uuid, expectedDatadir: runtime.actualDatadir }),
    stageAEnv: () => ({
      FACE_R08_MYSQL84_DB_URL: dbUrl, FACE_R08_MYSQL84_DB_USERNAME: app,
      FACE_R08_MYSQL84_DB_PASSWORD: secrets.appPassword, FACE_R08_MYSQL84_EXPECTED_SCHEMA: schema,
      FACE_R08_MYSQL84_EXPECTED_SERVER_UUID: uuid, FACE_R08_MYSQL84_EXPECTED_DATADIR: runtime.actualDatadir,
      FACE_R08_MYSQL84_OBSERVER_USERNAME: observer, FACE_R08_MYSQL84_OBSERVER_PASSWORD: secrets.observerPassword,
    }),
  });
  dataSource.set(db, { ...runtime, secrets, record });
  return db;
}

/** Call only from the separately approved initialization command. Complete existing schemas are verified unchanged. */
export function initR08Schema(options) {
  return open(options, true);
}

/** Call only from an authorized live Stage A or B. This never provisions or rotates credentials. */
export function openR08Database(options) {
  return open(options);
}

const stageBUsers = stageB.map(({ user }) => quote(user)).join(',');
const scope = 'p.db=' + quote(schema) + ' AND p.user=' + quote(app);
const countersSql = 'SELECT (SELECT COUNT(*) FROM information_schema.processlist p WHERE ' + scope + '),'
  + ' (SELECT COUNT(*) FROM information_schema.processlist p WHERE ' + scope + " AND p.command<>'Sleep'),"
  + ' (SELECT COUNT(*) FROM information_schema.innodb_trx t JOIN information_schema.processlist p'
  + ' ON p.id=t.trx_mysql_thread_id WHERE ' + scope + '),'
  + ' (SELECT COUNT(*) FROM information_schema.innodb_trx t JOIN information_schema.processlist p'
  + ' ON p.id=t.trx_mysql_thread_id WHERE ' + scope + " AND t.trx_state='LOCK WAIT'),"
  + " (SELECT COUNT FROM information_schema.innodb_metrics WHERE name='lock_deadlocks' AND status='enabled');";
const appIdentity = /^[A-Za-z0-9._-]{1,64}$/u;
const bcryptHash = /^\$2a\$10\$[./A-Za-z0-9]{53}$/u;
const presenceSql = 'SELECT count(*),(SELECT count(*) FROM face_template t JOIN sys_user u ON u.user_id=t.user_id'
  + ' WHERE BINARY u.username=BINARY ' + quote(stageB[0].user) + '),'
  + ' (SELECT count(*) FROM face_template t JOIN sys_user u ON u.user_id=t.user_id'
  + ' WHERE BINARY u.username=BINARY ' + quote(stageB[1].user) + '),'
  + ' (SELECT count(*) FROM sys_user u JOIN sys_role r ON r.role_id=u.role_id'
  + " WHERE BINARY u.username=BINARY " + quote(stageB[0].user) + " AND r.role_code='QUERY_VIEWER' AND r.status='ENABLED' AND u.status='ENABLED'),"
  + ' (SELECT count(*) FROM sys_user u JOIN sys_role r ON r.role_id=u.role_id'
  + " WHERE BINARY u.username=BINARY " + quote(stageB[1].user) + " AND r.role_code='SYSTEM_ADMIN' AND r.status='ENABLED' AND u.status='ENABLED'),"
  + " COALESCE(SUM(status='ACTIVE'),0) FROM face_template;";

function stateFor(db) {
  const state = dataSource.get(db);
  requireValue(Boolean(state), 'R08_DATABASE_HANDLE_REQUIRED');
  return state;
}

/** Redacted read-only samples; challengeId is looked up solely by its SHA-256 digest. */
export async function observeR08(db, { challengeId, username } = {}) {
  const { mysql, root, d2Before, secrets } = stateFor(db);
  requireValue(username === undefined || typeof username === 'string' && /^r08[a-z0-9_-]{1,47}$/u.test(username),
    'R08_OBSERVER_USERNAME_SCOPE');
  const hash = challengeId === undefined ? null : hashR08ChallengeId(challengeId);
  const templates = username === undefined ? '' : " SELECT CONCAT('T:',t.status),t.row_version,"
    + "IFNULL(CAST(t.revoked_at AS CHAR),'-'),"
    + ' (t.embedding_ciphertext IS NULL AND t.aes_nonce IS NULL AND t.aes_tag IS NULL)'
    + ' FROM face_template t JOIN sys_user u ON u.user_id=t.user_id WHERE BINARY u.username=BINARY '
    + quote(username) + ' ORDER BY t.template_id LIMIT 1001;';
  const challenge = hash === null ? '' : " SELECT CONCAT('C:',status) FROM face_challenge WHERE challenge_id_hash=UNHEX("
    + quote(hash) + ');';
  const rows = await mysql(observer, secrets.observerPassword, schema,
    'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY; ' + countersSql + presenceSql
    + " SELECT COUNT(*),COALESCE(SUM(revocation_reason='LOGOUT'),0) FROM jwt_revocation;"
    + " SELECT CONCAT('L:',COALESCE((SELECT IFNULL(instance_id,'-') FROM jwt_revocation WHERE revocation_reason='LOGOUT'"
    + " ORDER BY revocation_id DESC LIMIT 1),'-'));"
    + " SELECT DISTINCT CONCAT('N:',instance_id) AS node FROM jwt_revocation"
    + " WHERE revocation_reason='LOGOUT' AND instance_id IS NOT NULL ORDER BY node LIMIT 101;"
    + templates + challenge + ' COMMIT;');
  const [counters, counts, revocationCounts, latest, ...details] = rows;
  const shapes = [counters, counts, revocationCounts].map((row) => row?.split('\t'));
  requireValue(shapes.every((columns, i) => columns?.length === [5, 6, 2][i] && columns.every(parsedInteger))
    && latest?.startsWith('L:'), 'R08_MYSQL_OBSERVATION_SHAPE');
  const [appSessions, activeSessions, transactions, lockWaits, globalDeadlocks] = shapes[0].map(Number);
  const [templateCount, viewerTemplates, adminTemplates, viewerAccounts, adminAccounts, activeTemplateCount] = shapes[1].map(Number);
  const [jwtRevocationCount, revocations] = shapes[2].map(Number);
  const jwtInstanceIds = [];
  const template = [];
  let challengeStatus = null;
  for (const detail of details) {
    if (detail.startsWith('N:')) {
      const node = detail.slice(2);
      requireValue(appIdentity.test(node) && jwtInstanceIds.length < 100, 'R08_JWT_NODE_ID');
      jwtInstanceIds.push(node);
    } else if (detail.startsWith('T:')) {
      const [status, rowVersion, revokedAt, payload] = detail.slice(2).split('\t');
      requireValue((status === 'ACTIVE' && revokedAt === '-' && payload === '0'
        || status === 'REVOKED' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/u.test(revokedAt) && payload === '1')
        && parsedInteger(rowVersion) && detail.split('\t').length === 4 && template.length < 1000,
      'R08_TEMPLATE_EVIDENCE_SHAPE');
      template.push({ status, rowVersion: Number(rowVersion), revokedAt: revokedAt === '-' ? null : revokedAt,
        payloadAllNull: payload === '1' });
    } else {
      requireValue(hash !== null && !challengeStatus && /^C:(ISSUED|CONSUMED|EXPIRED)$/u.test(detail),
        'R08_CHALLENGE_EVIDENCE_SHAPE');
      challengeStatus = detail.slice(2);
    }
  }
  const latestNode = latest.slice(2);
  requireValue((latestNode === '-' || jwtInstanceIds.includes(latestNode)) && viewerAccounts <= 1 && adminAccounts <= 1,
    'R08_MYSQL_OBSERVATION_SHAPE');
  return { appSessions, activeSessions, transactions, lockWaits, globalDeadlocks, templateCount, activeTemplateCount,
    stageBTemplates: { viewer: viewerTemplates, admin: adminTemplates },
    stageBAccounts: { viewer: viewerAccounts === 1, admin: adminAccounts === 1 },
    template, challengeStatus, jwtRevocationCount, revocations, jwtInstanceIds,
    latestLogoutInstanceId: latestNode === '-' ? null : latestNode, d2: await assertD2Unchanged(root, d2Before) };
}

function assertPreStageB(evidence) {
  requireValue(evidence.appSessions === 0 && evidence.transactions === 0 && evidence.lockWaits === 0
    && evidence.templateCount === 0, 'R08_STAGE_B_REQUIRES_IDLE_EMPTY_TEMPLATES');
}

async function bcryptStageB(javaClasspath, passwords, hashes = []) {
  requireValue(typeof javaClasspath === 'string' && javaClasspath.length > 0
    && !/[\u0000-\u001f"]/u.test(javaClasspath), 'R08_STAGE_B_JAVA_CLASSPATH');
  const exe = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'jshell.exe') : 'jshell.exe';
  // Use JShell's in-process executor; the default executor opens a local debugger connection.
  // The static snippet loads the existing Spring encoder from the approved test classpath.
  const source = [
    'java.net.URL fileUrl(String path) { try { return java.nio.file.Path.of(path).toUri().toURL(); }'
      + ' catch (java.net.MalformedURLException e) { throw new IllegalArgumentException(); } }',
    'var urls = java.util.Arrays.stream(System.getenv("R08_BCRYPT_CP")'
      + '.split(java.util.regex.Pattern.quote(java.io.File.pathSeparator))).map(p -> fileUrl(p)).toArray(java.net.URL[]::new);',
    'var loader = new java.net.URLClassLoader(urls, ClassLoader.getPlatformClassLoader());',
    'var type = Class.forName("org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder",true,loader);',
    'var encoder = type.getConstructor().newInstance();',
    'var encode = type.getMethod("encode",CharSequence.class);',
    'var matches = type.getMethod("matches",CharSequence.class,String.class);',
    ...passwords.map((_, i) => hashes.length
      ? 'System.out.println("R08_BCRYPT_' + i + '="+matches.invoke(encoder,System.getenv("R08_BCRYPT_P' + i
        + '"),System.getenv("R08_BCRYPT_H' + i + '")));'
      : 'var h' + i + ' = encode.invoke(encoder,System.getenv("R08_BCRYPT_P' + i + '"));\n'
        + 'System.out.println("R08_BCRYPT_' + i + '="+(Boolean.TRUE.equals(matches.invoke(encoder,System.getenv("R08_BCRYPT_P' + i
        + '"),h' + i + '))?h' + i + ':""));'),
    'loader.close();',
    '/exit',
  ].join('\n') + '\n';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:R08_BCRYPT_|JDK_JSHELL_OPTIONS$|JDK_JAVA_OPTIONS$|_JAVA_OPTIONS$|JAVA_TOOL_OPTIONS$)/iu.test(key)));
  env.R08_BCRYPT_CP = javaClasspath;
  passwords.forEach((password, i) => { env['R08_BCRYPT_P' + i] = password; });
  hashes.forEach((hash, i) => { env['R08_BCRYPT_H' + i] = hash; });
  const result = await command(exe, ['--feedback', 'silent', '--execution', 'local', '-'],
    { env, input: source, timeout: 35000 });
  const encoded = [...result.output.matchAll(/^R08_BCRYPT_([01])=(.*)\r?$/gmu)];
  requireValue(result.code === 0 && encoded.length === 2 && encoded.every((row, i) => row[1] === String(i)
    && (hashes.length ? row[2] === 'true' : bcryptHash.test(row[2]))), 'R08_STAGE_B_BCRYPT_CHECK_FAILED');
  return encoded.map((row) => row[2]);
}

/** Provision only the two fixed Stage B accounts; exact matches are verified without rotation. */
export async function ensureStageBAccounts(db, { javaClasspath } = {}) {
  const { mysql, secrets, record } = stateFor(db);
  assertPreStageB(await observeR08(db));
  const passwords = stageB.map(({ secret }) => secrets[secret]);
  const run = (sql) => mysql(app, secrets.appPassword, schema, sql);
  const readAccounts = () => run('SELECT u.username,r.role_code,d.department_code,u.status,r.status,d.status,u.password_hash'
    + ' FROM sys_user u LEFT JOIN sys_role r ON r.role_id=u.role_id LEFT JOIN sys_department d ON d.department_id=u.department_id'
    + ' WHERE LOWER(u.username) IN (' + stageBUsers + ') ORDER BY BINARY u.username;');
  const verifyAccounts = (rows) => {
    const sorted = rows.map((row) => row.split('\t')).reverse();
    requireValue(sorted.length === stageB.length && sorted.every((row, i) => same(row.slice(0, 6), [
      stageB[i].user, stageB[i].role, stageB[i].department, 'ENABLED', 'ENABLED', 'ENABLED',
    ]) && row.length === 7 && bcryptHash.test(row[6])), 'R08_STAGE_B_ACCOUNT_CONFLICT');
    return sorted.map((row) => row[6]);
  };
  const before = await readAccounts();
  if (before.length > 0) {
    await bcryptStageB(javaClasspath, passwords, verifyAccounts(before));
  } else {
    const hashes = await bcryptStageB(javaClasspath, passwords);
    assertPreStageB(await observeR08(db));
    const inserts = stageB.map(({ user, role, department }, i) => {
      return 'INSERT INTO sys_user(username,password_hash,role_id,department_id,real_name,status)'
        + ' SELECT ' + quote(user) + ',' + quote(hashes[i]) + ',r.role_id,d.department_id,' + quote(user) + ",'ENABLED'"
        + ' FROM sys_role r JOIN sys_department d ON BINARY d.department_code=' + quote(department)
        + ' WHERE BINARY r.role_code=' + quote(role) + " AND r.status='ENABLED' AND d.status='ENABLED';\n"
        + guardSql('ROW_COUNT()=1');
    });
    await run('START TRANSACTION;\n' + guardSql('(SELECT COUNT(*) FROM face_template)=0'
      + ' AND (SELECT COUNT(*) FROM sys_user WHERE LOWER(username) IN (' + stageBUsers + '))=0')
      + inserts.join('\n') + 'COMMIT;');
    requireValue(same(verifyAccounts(await readAccounts()), hashes), 'R08_STAGE_B_ACCOUNT_CONFLICT');
  }
  const after = await observeR08(db);
  requireValue(after.stageBAccounts.viewer && after.stageBAccounts.admin, 'R08_STAGE_B_ACCOUNTS_MISSING');
  assertPreStageB(after);
  record('MySQL Stage B dedicated accounts', { roles: stageB.map(({ role }) => role),
    templates: after.templateCount, action: before.length ? 'VERIFIED' : 'CREATED' });
  return Object.freeze(Object.fromEntries(stageB.map(({ key, user }, i) =>
    [key, Object.freeze({ username: user, password: passwords[i] })])));
}
