"""Windows: provision or restart only this checkout's private MySQL 8.4."""
import argparse
import base64
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess as sp
import time

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / 'tmp' / 'face-dev84'
DATA = BASE / 'data'
ENV = ROOT / 'start.local.env'
PORT = 13338
SCHEMA = 'face_integration'
HOST = '127.0.0.1'
CLIENT = ['--no-defaults', '--no-login-paths', '--protocol=TCP', '--host=' + HOST,
          f'--port={PORT}', '--user=root', '--connect-timeout=3']
FLAGS = sp.CREATE_NO_WINDOW


def require(ok, reason):
    if not ok:
        raise SystemExit(reason)


def private_file(path, value):
    # Create empty first, then restrict ACL before writing secrets.
    with path.open('x', encoding='ascii') as out:
        restrict(path)
        out.write(value)


def restrict(path):
    user = sp.check_output(['whoami']).decode('mbcs').strip()
    grant = '(OI)(CI)F' if path.is_dir() else 'F'
    sp.run(['icacls', path, '/inheritance:r', '/grant:r', user + ':' + grant],
           stdout=sp.DEVNULL, check=True)


def migrations():
    # P1/D2 historical projection: V4_014 owns initial_scope, not the baseline.
    db = ROOT / 'doc/database'
    text = (db / 'population_miniterm.sql').read_text('utf8')
    cut = '-- Phase 03 final household migration shape (fresh initialization only).'
    require(text.count(cut) == 1, 'Unexpected baseline')
    text = text.split(cut)[0]
    text = re.sub(r'^CREATE DATABASE IF NOT EXISTS population_miniterm[^;]+;', '', text)
    text, count = re.subn(r'^ +(?:KEY idx_person_)?initial_scope_.*\n', '', text, flags=re.M)
    require(count == 6, 'Unexpected scope columns')
    yield text.replace('uk_person_id_card (id_card),\n)', 'uk_person_id_card (id_card)\n)')
    for n in range(1, 23):
        path, = (db / 'migrations').glob(f'V4_{n:03d}_*.sql')
        yield path.read_text('utf8')
    yield (db / 'activate_jwt_revocation_checkpoint.sql').read_text('utf8')


def sql(password, query, schema=False):
    args = [BIN / 'mysql.exe', *CLIENT, '--batch', '--skip-column-names',
            '--default-character-set=utf8mb4', '--binary-mode']
    if schema:
        args.append(SCHEMA)
    r = sp.run(args, input=query.encode(), capture_output=True, env={**os.environ, 'MYSQL_PWD': password})
    if r.returncode:
        code = re.search(rb'ERROR \d+ .*?at line \d+', r.stderr)
        raise SystemExit(code[0].decode() if code else 'MySQL command failed')
    return r.stdout.decode().strip()


def identity():
    pid = (BASE / 'mysql.pid').read_text().strip()
    require(pid.isdecimal(), 'Invalid PID')
    result = sp.check_output(['powershell.exe', '-NoProfile', '-Command',
        f'Get-NetTCPConnection -State Listen -LocalPort {PORT} -ErrorAction Stop | '
        'ForEach-Object { "$($_.LocalAddress):$($_.OwningProcess)" }'])
    require(result.strip() == f'{HOST}:{pid}'.encode(), 'Unexpected listener')
    return int(pid)


def provision(password):
    import bcrypt
    viewer = secrets.token_hex(12)
    app = secrets.token_hex(24)
    hashed = bcrypt.hashpw(viewer.encode(), bcrypt.gensalt(10, prefix=b'2a')).decode()
    sql('', f"""ALTER USER 'root'@'localhost' IDENTIFIED BY '{password}';
        CREATE DATABASE {SCHEMA} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
        CREATE USER 'face_dev'@'127.0.0.1' IDENTIFIED BY '{app}';
        GRANT SELECT,INSERT,UPDATE,DELETE ON `face\\_integration`.* TO 'face_dev'@'127.0.0.1';""")
    for i, source in enumerate(migrations()):
        if i < 20:
            source = re.sub(r'(?im)^\s*USE population_miniterm;\s*$', '', source)
        require(not re.search(r'(?im)^\s*(USE\b|(CREATE|DROP|ALTER) DATABASE\b)', source),
                'Unexpected schema selection')
        print('Migration:', i, flush=True)
        sql(password, f"SET @r00_expected_schema='{SCHEMA}';\n" + source, True)
    sql(password, f"""UPDATE sys_user SET status='DISABLED';
        UPDATE sys_user SET status='ENABLED',password_hash='{hashed}' WHERE username='viewer';""", True)
    require(sql(password, "SELECT username FROM sys_user WHERE status='ENABLED'", True) == 'viewer',
            'Missing viewer')
    private_file(BASE / 'viewer.txt', viewer)
    def key():
        return base64.b64encode(secrets.token_bytes(32)).decode()
    private_file(ENV, f"""DB_URL=jdbc:mysql://{HOST}:{PORT}/{SCHEMA}?serverTimezone=UTC
DB_USERNAME=face_dev
DB_PASSWORD={app}
JWT_SECRET={secrets.token_hex(32)}
JWT_REVOCATION_MODE=DURABLE_DB_REQUIRED
SERVER_ADDRESS=127.0.0.1
FACE_TEMPLATE_KEY_VERSION=v1
FACE_TEMPLATE_MASTER_KEY={key()}
FACE_RATE_LIMIT_KEY={key()}
""")


def main(action):
    require(not any(k in os.environ for k in ('DB_URL','DB_PASSWORD','DB_USERNAME','SPRING_DATASOURCE_URL',
            'FACE_TEMPLATE_MASTER_KEY','FACE_RATE_LIMIT_KEY','SPRING_APPLICATION_JSON')), 'Clear shell overrides first')
    require(BASE.resolve() == BASE and ENV.resolve() == ENV, 'Linked path')
    version = sp.check_output([BIN / 'mysqld.exe', '--no-defaults', '--version']).decode()
    require(re.search(r'Ver 8\.4\.\d+\b', version), 'Requires MySQL 8.4')
    secret = BASE / 'admin.txt'
    if action == 'stop':
        identity()
        sp.run([BIN / 'mysqladmin.exe', *CLIENT, 'shutdown'], check=True,
               env={**os.environ, 'MYSQL_PWD': secret.read_text()})
        return
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((HOST, PORT))
    cmd = [BIN / 'mysqld.exe', '--no-defaults', '--no-monitor', f'--basedir={BIN.parent}',
           f'--datadir={DATA}', f'--port={PORT}', '--mysqlx=OFF', '--skip-log-bin',
           '--default-time-zone=+00:00', '--bind-address=' + HOST, f'--pid-file={BASE / "mysql.pid"}',
           f'--log-error={BASE / "mysql.err"}', f'--tmpdir={BASE}']
    fresh = action == 'init'
    if fresh:
        require(not any(os.path.lexists(ROOT / name) for name in
                ['start.local.env', '.env.backend', 'tmp/face-auth-local-keys.env', 'tmp/face-dev84']),
                'Use a fresh checkout; refusing to replace local files')
        BASE.mkdir(parents=True)
        restrict(BASE)
        private_file(secret, secrets.token_hex(32))
        sp.run([*cmd, '--initialize-insecure'], creationflags=FLAGS, check=True)
    else:
        require(ENV.is_file() and (DATA / 'auto.cnf').is_file() and (BASE / 'ready').is_file(),
                'Incomplete installation; inspect manually')
    password = secret.read_text()
    proc = sp.Popen(cmd, creationflags=FLAGS, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        for _ in range(120):
            require(proc.poll() is None, 'Server exited; inspect mysql.err locally')
            with socket.socket() as sock:
                if sock.connect_ex((HOST, PORT)) == 0:
                    break
            time.sleep(.25)
        require(identity() == proc.pid, 'Server PID mismatch')
        if fresh:
            provision(password)
        ready = sql(password, """SELECT COUNT(*) FROM jwt_revocation_checkpoint
            WHERE checkpoint_key='GLOBAL_JWT_CUTOFF' AND checkpoint_status='READY'
            AND min_valid_iat_epoch_ms>0 AND @@port=13338 AND @@version LIKE '8.4.%'""", True)
        require(ready == '1', 'Checkpoint unavailable')
        uuid = sql(password, 'SELECT @@server_uuid')
        if fresh:
            private_file(BASE / 'ready', uuid)
        require((BASE / 'ready').read_text() == uuid, 'Instance changed')
        print(version.strip(), 'READY', HOST, PORT, proc.pid)
    except BaseException:
        if proc.poll() is None and (BASE / 'mysql.pid').exists() and identity() == proc.pid:
            sp.run([BIN / 'mysqladmin.exe', *CLIENT, 'shutdown'], env={**os.environ, 'MYSQL_PWD': password})
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['init', 'start', 'stop'])
    parser.add_argument('--mysql-home', type=Path, default=Path('C:/Program Files/MySQL/MySQL Server 8.4'))
    args = parser.parse_args()
    BIN = args.mysql_home.resolve() / 'bin'
    main(args.action)
