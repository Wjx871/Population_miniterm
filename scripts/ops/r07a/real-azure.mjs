import { win32 } from 'node:path';
import { assertOwnedListener, bound, command, direct, inferencePort, isFree, launch, need, ps, psQuote, until } from './real-runtime.mjs';

const peer = 'azureuser@100.105.79.96';
const image = 'sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d';
const idPattern = /^[a-f0-9]{64}$/u;
const stampPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u;
const tokenPattern = /^[a-f0-9]{64}$/u;
const phases = new Set(['before', 'start', 'running', 'audit', 'stop', 'after', 'reconcile', 'dump-limits']);
const dumpPatternKinds = new Set(['PIPE_SYSTEMD_COREDUMP', 'PIPE_APPORT', 'PIPE_OTHER', 'FILE_ABSOLUTE', 'FILE_RELATIVE', 'EMPTY']);
const coreLimitPattern = /^(?:unlimited|\d{1,20})$/u;

const validId = (value) => typeof value === 'string' && idPattern.test(value);
const validStamp = (value) => {
  if (typeof value !== 'string' || !stampPattern.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
};

// This program is sent as LF text on ssh stdin. Docker and log output stays on Azure.
const remoteProgram = String.raw`
import hashlib
import datetime
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

NAME = 'yixun-face-auth-p2-c'
IMAGE = '${image}'
ROOT = Path('/opt/yixun/face-auth')
DEPLOY = ROOT / 'deploy/p2-c'
MODELS = ROOT / 'models'
ASSETS = {
    'face_detection_yunet_2023mar.onnx': (232589, '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'),
    'face_recognition_sface_2021dec.onnx': (38696353, '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'),
    'minifasnet_v1se.onnx': (1742705, '6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5'),
    'minifasnet_v2.onnx': (1743537, 'be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe'),
    'manifest.json': (1708, '02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5'),
}
ENV = dict(FACE_AUTH_MODEL_DIR='/models', FACE_AUTH_MANIFEST_PATH='/models/manifest.json',
    FACE_AUTH_MODEL_BUNDLE_VERSION='r02-bundle-v1', FACE_AUTH_POLICY_VERSION='r02-policy-v1',
    FACE_AUTH_PREPROCESS_VERSION='r02-bgr112-sface-minifas80-v1', FACE_AUTH_ORT_INTRA_OP_THREADS='2',
    FACE_AUTH_ORT_INTER_OP_THREADS='1', FACE_AUTH_MAX_INFLIGHT='2', FACE_AUTH_ANALYZE_TIMEOUT_MS='4500',
    OMP_NUM_THREADS='2', OPENBLAS_NUM_THREADS='2', MKL_NUM_THREADS='2')
CMD = ['uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '8870', '--workers', '1', '--no-access-log']
FIELDS = dict(id='Id', name='Name', image='Image', started='State.StartedAt', status='State.Status',
    pid='State.Pid', oom='State.OOMKilled', restart_count='RestartCount', user='Config.User', cmd='Config.Cmd',
    caps='HostConfig.CapDrop', added_caps='HostConfig.CapAdd', security='HostConfig.SecurityOpt',
    root_ro='HostConfig.ReadonlyRootfs', privileged='HostConfig.Privileged', cpu='HostConfig.NanoCpus',
    memory='HostConfig.Memory', swap='HostConfig.MemorySwap', pids='HostConfig.PidsLimit',
    restart='HostConfig.RestartPolicy', ports='HostConfig.PortBindings', tmpfs='HostConfig.Tmpfs', mounts='Mounts')
TEMPLATE = '{' + ','.join(json.dumps(k) + ':{{json .' + v + '}}' for k, v in FIELDS.items()) + '}'
PORTS = {'8870/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '8870'}]}
STAMP = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z', re.ASCII)

class Blocked(Exception):
    pass

def require(value, code):
    if not value:
        raise Blocked(code)

def execute(code, *args):
    try:
        result = subprocess.run(args, capture_output=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked(code) from None
    require(result.returncode == 0, code)
    return result

def inspect():
    out = execute('INSPECT', 'docker', 'container', 'inspect', '--format', TEMPLATE, NAME)
    return json.loads(out.stdout)

def check_host():
    account = pwd.getpwnam('azureuser')
    require(os.getuid() == account.pw_uid and os.getgid() == account.pw_gid and
        execute('HOSTNAME', 'hostname', '-s').stdout.strip() == b'yixun-face-auth', 'HOST_IDENTITY')
    require(DEPLOY.resolve(strict=True) == DEPLOY and MODELS.resolve(strict=True) == MODELS, 'DIRECTORY_IDENTITY')
    return account

def read_token(account):
    try:
        descriptor = os.open(DEPLOY / '.env.runtime', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, 'rb') as stream:
            meta = os.fstat(stream.fileno())
            require(stat.S_ISREG(meta.st_mode) and stat.S_IMODE(meta.st_mode) == 0o600 and
                (meta.st_uid, meta.st_gid) == (account.pw_uid, account.pw_gid), 'TOKEN_FILE_METADATA')
            matched = re.fullmatch(rb'FACE_AUTH_INTERNAL_TOKEN=([a-f0-9]{64})\n', stream.read(128))
    except OSError:
        raise Blocked('TOKEN_FILE_OPEN') from None
    require(matched, 'TOKEN_FILE_FORMAT')
    return matched[1].decode('ascii')

def check_assets():
    meta = MODELS.stat()
    require((meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode)) == (0, 0, 0o755) and
        set(p.name for p in MODELS.iterdir()) == set(ASSETS), 'MODEL_DIRECTORY')
    for name, (size, digest) in ASSETS.items():
        try:
            descriptor = os.open(MODELS / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(descriptor, 'rb') as stream:
                file = os.fstat(stream.fileno())
                require(stat.S_ISREG(file.st_mode) and (file.st_uid, file.st_gid, stat.S_IMODE(file.st_mode), file.st_size) ==
                    (0, 0, 0o644, size), 'ASSET_METADATA')
                calculated = hashlib.sha256()
                for slab in iter(lambda: stream.read(1024 * 1024), b''):
                    calculated.update(slab)
                require(calculated.hexdigest() == digest, 'ASSET_DIGEST')
        except OSError:
            raise Blocked('ASSET_OPEN') from None

def check_ports(running):
    listeners = execute('LISTENERS', 'ss', '-Hltn', 'sport = :8870').stdout.decode('ascii').splitlines()
    require([line.split()[3] for line in listeners] == (['127.0.0.1:8870'] if running else []), 'REMOTE_8870')

def valid_stamp(value):
    if not isinstance(value, str) or not STAMP.fullmatch(value):
        return False
    try:
        datetime.datetime.fromisoformat(value[:19])
    except ValueError:
        return False
    return True

def owned(data, identity, started, code):
    require(data['id'] == identity and data['name'] == '/' + NAME and data['image'] == IMAGE
        and type(data['restart_count']) is int and data['restart_count'] == 0
        and valid_stamp(data['started']) and (not started or data['started'] == started)
        and data['status'] in ('running', 'exited') and type(data['pid']) is int
        and (data['pid'] > 0 if data['status'] == 'running' else data['pid'] == 0), code)

def dump_limits(identity, started):
    check_host()
    data = inspect()
    owned(data, identity, started, 'DUMP_OWNERSHIP')
    require(data['status'] == 'running' and not data['oom'] and data['cmd'] == CMD
        and data['user'] == '10001:10001', 'DUMP_RUNNING')
    check_ports(True)
    pid = data['pid']
    try:
        descriptor = os.open('/proc/' + str(pid), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            def read_proc(name):
                with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=descriptor), encoding='ascii') as stream:
                    return stream.read(65536)
            limits = read_proc('limits')
            status = read_proc('status')
        finally:
            os.close(descriptor)
        pattern = Path('/proc/sys/kernel/core_pattern').read_text('ascii').rstrip('\n')
        suid = Path('/proc/sys/fs/suid_dumpable').read_text('ascii').strip()
    except (OSError, UnicodeError):
        raise Blocked('DUMP_READ') from None
    row = re.findall(r'^Max core file size[ \t]+(unlimited|[0-9]{1,20})[ \t]+(unlimited|[0-9]{1,20})[ \t]+bytes[ \t]*$', limits, re.M)
    process = re.findall(r'^Pid:[ \t]+([0-9]+)[ \t]*$', status, re.M)
    dumpable = re.findall(r'^Dumpable:[ \t]*(.*)$', status, re.M)
    require(process == [str(pid)] and len(row) == 1 and suid in ('0', '1', '2')
        and (not dumpable or (len(dumpable) == 1 and dumpable[0].strip() in ('0', '1', '2'))), 'DUMP_FORMAT')
    if pattern.startswith('|'):
        handler = pattern[1:].strip().split(maxsplit=1)
        executable = Path(handler[0]).name if handler else ''
        kind = {'systemd-coredump': 'PIPE_SYSTEMD_COREDUMP', 'apport': 'PIPE_APPORT'}.get(executable, 'PIPE_OTHER')
    else:
        kind = 'FILE_ABSOLUTE' if pattern.startswith('/') else ('FILE_RELATIVE' if pattern else 'EMPTY')
    current = inspect()
    owned(current, identity, started, 'DUMP_OWNERSHIP_CHANGED')
    require(current['status'] == 'running' and current['pid'] == pid and not current['oom'], 'DUMP_PID_CHANGED')
    return dict(id=identity, started=started, pid=pid, coreSoft=row[0][0], coreHard=row[0][1],
        dumpable=int(dumpable[0]) if dumpable else 'UNAVAILABLE', corePattern=kind, suidDumpable=int(suid))

def verify(expected_id, state, started):
    account = check_host()
    data = inspect()
    require(re.fullmatch('[a-f0-9]{64}', data['id']) and (not expected_id or data['id'] == expected_id)
        and data['name'] == '/' + NAME and data['image'] == IMAGE, 'CONTAINER_IDENTITY')
    require(data['status'] == state and (not started or data['started'] == started) and not data['oom']
        and data['restart_count'] == 0 and (data['pid'] > 0 if state == 'running' else data['pid'] == 0), 'CONTAINER_STATE')
    require(data['user'] == '10001:10001' and data['cmd'] == CMD and data['root_ro'] and not data['privileged'] and
        data['caps'] == ['ALL'] and not data['added_caps'] and data['security'] == ['no-new-privileges:true'], 'CONTAINER_SECURITY')
    require(data['cpu'] == 2000000000 and data['memory'] == data['swap'] == 1536 * 1024 * 1024 and data['pids'] == 128
        and data['restart']['Name'] in ('', 'no') and data['restart']['MaximumRetryCount'] == 0, 'CONTAINER_LIMITS')
    require(data['ports'] == PORTS and set(data['tmpfs']) == {'/tmp'} and
        set(data['tmpfs']['/tmp'].split(',')) == {'rw', 'noexec', 'nosuid', 'nodev', 'size=32m', 'mode=1777'}, 'CONTAINER_PORTS_TMPFS')
    mounts = data['mounts']
    require(len(mounts) == 1 and mounts[0]['Type'] == 'bind' and mounts[0]['Source'] == str(MODELS)
        and mounts[0]['Destination'] == '/models' and not mounts[0]['RW'], 'CONTAINER_MODEL_MOUNT')
    require(execute('IMAGE', 'docker', 'image', 'inspect', '--format', '{{.Id}}', IMAGE).stdout.strip() == IMAGE.encode(), 'IMAGE_ID')
    check_ports(state == 'running')
    check_assets()
    token = read_token(account)
    expected = dict(ENV, FACE_AUTH_INTERNAL_TOKEN=token)
    # Only selected keys enter this remote process; they never enter the SSH receipt.
    select_env = '{{range .Config.Env}}{{$key := index (split . "=") 0}}{{if eq $key ' + \
        ' '.join(json.dumps(key) for key in expected) + '}}{{println .}}{{end}}{{end}}'
    entries = execute('CONTAINER_ENV', 'docker', 'container', 'inspect', '--format', select_env, data['id']).stdout.decode().splitlines()
    entries = [entry for entry in entries if entry]
    require(len(entries) == len(expected) and set(entries) == {k + '=' + v for k, v in expected.items()}, 'CONTAINER_ENV_MISMATCH')
    return data, token

def run(phase, identity, started):
    if phase == 'before':
        data, token = verify('', 'exited', '')
        return dict(id=data['id'], started=data['started'], token=token, assets=5)
    if phase == 'start':
        data, _ = verify(identity, 'exited', started)
        execute('DOCKER_START', 'docker', 'start', data['id'])
        result = inspect()
        owned(result, identity, '', 'START_RECEIPT')
        require(result['status'] == 'running' and not result['oom']
            and result['started'] != started, 'START_RECEIPT')
        return dict(id=identity, started=result['started'])
    if phase == 'after':
        verify(identity, 'exited', started)
        return dict(id=identity, started=started, assets=5, portReleased=True)
    if phase == 'stop':
        # Stop still has to work when a privacy or asset check has failed. Prove current ownership separately.
        check_host()
        data = inspect()
        owned(data, identity, started, 'STOP_OWNERSHIP')
        if data['status'] == 'running':
            execute('DOCKER_STOP', 'docker', 'stop', '--time', '10', identity)
        return dict(id=identity, started=started)
    if phase == 'reconcile':
        check_host()
        data = inspect()
        owned(data, identity, '', 'RECONCILE_OWNERSHIP')
        return dict(id=identity, image=IMAGE, started=data['started'], state=data['status'],
            pid=data['pid'], restartCount=data['restart_count'])
    if phase == 'dump-limits':
        return dump_limits(identity, started)
    require(phase in ('running', 'audit'), 'ACTION')
    _, token = verify(identity, 'running', started)
    if phase == 'running':
        return dict(id=identity, started=started, assets=5)
    changes = len(execute('DOCKER_DIFF', 'docker', 'diff', identity).stdout.splitlines())
    tmp = execute('TMP_INSPECTION', 'docker', 'exec', identity, '/opt/venv/bin/python', '-I', '-B', '-c',
        "from pathlib import Path; print(sum(1 for _ in Path('/tmp').iterdir()))")
    entries = int(tmp.stdout)
    logs = execute('DOCKER_LOGS', 'docker', 'logs', identity)
    lines = (logs.stdout + logs.stderr).splitlines()
    sensitive = re.compile(rb'authorization|x-face-internal-token|face_auth_internal_token|set-cookie|bearer\s|'
        rb'password[=:\s]|embedding|data:image|image/jpeg|\xff\xd8\xff|traceback|r07a[-_]frame|"(?:POST|GET|PUT|DELETE|PATCH) /', re.I)
    hits = sum(1 for line in lines if token.encode('ascii') in line or sensitive.search(line))
    return dict(diff=changes, tmpEntries=entries, logLines=len(lines), logHits=hits)

try:
    payload = run(*sys.argv[1:])
    print(json.dumps(dict(ok=True, **payload), separators=(',', ':')))
except Blocked as failure:
    print(json.dumps(dict(ok=False, issue=failure.args[0]), separators=(',', ':')))
    sys.exit(1)
except Exception:
    print('{"ok":false,"issue":"REMOTE_CHECK_FAILED"}')
    sys.exit(1)
`;

function parse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

export function createAzureContainerController({ id, started: baseline, remote, getTunnel, assertTunnel, proveTunnel, record }) {
  need(validId(id) && validStamp(baseline), 'AZURE_BASELINE_RECEIPT');
  let state = 'exited';
  let started = baseline;
  let stoppedThrough;
  let initialAttempted = false;
  let busy = false;
  const snapshot = () => ({ state, started });
  const ownedReceipt = (value) => value?.id === id && value.started === started;

  async function exclusive(work) {
    need(!busy, 'AZURE_CONTAINER_ACTION_IN_PROGRESS');
    busy = true;
    try { return await work(); } finally { busy = false; }
  }

  async function startOwned() {
    need(state === 'exited', 'AZURE_CONTAINER_NOT_EXITED');
    state = 'uncertain';
    const receipt = await remote('start', id, started);
    need(receipt?.id === id && validStamp(receipt.started) && receipt.started !== started, 'AZURE_START_RECEIPT');
    started = receipt.started;
    state = 'running';
    return snapshot();
  }

  async function verifyAfter() {
    const receipt = await remote('after', id, started);
    need(ownedReceipt(receipt) && receipt.assets === 5 && receipt.portReleased === true, 'AZURE_AFTER_RECEIPT');
  }

  async function auditRunning() {
    const result = await remote('audit', id, started);
    const { diff, tmpEntries, logLines, logHits } = result ?? {};
    const counts = [diff, tmpEntries, logLines, logHits];
    need(counts.every((value) => Number.isSafeInteger(value) && value >= 0), 'AZURE_AUDIT_RECEIPT');
    record('azure-privacy', { diff, tmpEntries, logLines, logHits });
    need(diff === 0 && tmpEntries === 0 && logHits === 0, 'AZURE_PRIVACY');
  }

  async function stopOwned() {
    let failure;
    try { await auditRunning(); } catch (error) { failure = error; }
    state = 'uncertain';
    let confirmed = false;
    try {
      const receipt = await remote('stop', id, started);
      need(ownedReceipt(receipt), 'AZURE_STOP_RECEIPT');
      confirmed = true;
    } catch (error) { failure ??= error; }
    try {
      await verifyAfter();
      if (confirmed) state = 'exited';
    } catch (error) { failure ??= error; }
    if (failure) throw failure;
  }

  async function reconcile() {
    const receipt = await remote('reconcile', id, started);
    need(receipt?.id === id && receipt.image === image && receipt.restartCount === 0 && validStamp(receipt.started)
      && ((receipt.state === 'running' && Number.isSafeInteger(receipt.pid) && receipt.pid > 0)
        || (receipt.state === 'exited' && receipt.pid === 0)), 'AZURE_RECONCILE_RECEIPT');
    started = receipt.started;
    state = receipt.state;
    record('azure-reconciled', { ...snapshot(), sameContainer: true });
  }

  return {
    snapshot,
    startInitial() {
      return exclusive(async () => {
        need(!initialAttempted, 'AZURE_INITIAL_START_REPEATED');
        initialAttempted = true;
        return startOwned();
      });
    },
    stopContainer() {
      return exclusive(async () => {
        need(state !== 'uncertain', 'AZURE_CONTAINER_UNCERTAIN');
        const owner = getTunnel();
        const tunnelPid = await assertTunnel(owner);
        let failure;
        try {
          if (state === 'running') {
            stoppedThrough = owner;
            await stopOwned();
          } else {
            need(stoppedThrough === owner, 'AZURE_TUNNEL_CHANGED');
          }
        } catch (error) { failure = error; }
        try { need(await assertTunnel(owner) === tunnelPid, 'AZURE_TUNNEL_CHANGED'); } catch (error) { failure ??= error; }
        if (failure) throw failure;
        const result = { ...snapshot(), tunnelPid, localPort: inferencePort, port8870Free: true };
        record('azure-container-stop', result);
        return result;
      });
    },
    restartContainer() {
      return exclusive(async () => {
        need(state === 'exited', state === 'uncertain' ? 'AZURE_CONTAINER_UNCERTAIN' : 'AZURE_CONTAINER_NOT_EXITED');
        const owner = getTunnel();
        need(owner && stoppedThrough === owner, 'AZURE_TUNNEL_CHANGED');
        const tunnelPid = await assertTunnel(owner);
        let failure;
        let readOnlyProbeTransportRetries;
        try {
          await startOwned();
          const running = await remote('running', id, started);
          need(ownedReceipt(running) && running.assets === 5, 'AZURE_RUNNING_RECEIPT');
          readOnlyProbeTransportRetries = await proveTunnel(owner);
        } catch (error) { failure = error; }
        try { need(await assertTunnel(owner) === tunnelPid, 'AZURE_TUNNEL_CHANGED'); } catch (error) { failure ??= error; }
        if (failure) throw failure;
        const result = { ...snapshot(), tunnelPid, localPort: inferencePort, probes: [401, 404, 200, 200], readOnlyProbeTransportRetries };
        record('azure-container-restart', result);
        return result;
      });
    },
    readDumpLimits() {
      return exclusive(async () => {
        need(state === 'running', 'AZURE_DUMP_NOT_RUNNING');
        const receipt = await remote('dump-limits', id, started);
        const { pid, coreSoft, coreHard, dumpable, corePattern, suidDumpable } = receipt ?? {};
        need(ownedReceipt(receipt) && Number.isSafeInteger(pid) && pid > 0
          && [coreSoft, coreHard].every((limit) => typeof limit === 'string' && coreLimitPattern.test(limit))
          && [0, 1, 2, 'UNAVAILABLE'].includes(dumpable) && dumpPatternKinds.has(corePattern)
          && [0, 1, 2].includes(suidDumpable), 'AZURE_DUMP_RECEIPT');
        return { pid, coreSoft, coreHard, dumpable, corePattern, suidDumpable };
      });
    },
    cleanup() {
      return exclusive(async () => {
        let failure;
        if (state === 'uncertain') {
          try { await reconcile(); } catch (error) { failure = error; }
        }
        try {
          if (state === 'running') await stopOwned();
          else await verifyAfter();
        } catch (error) { failure ??= error; }
        if (failure) throw failure;
        record('azure-restored', { state: 'exited', sameContainer: true, assetCount: 5, port8870Free: true });
      });
    },
  };
}

export async function proveAzureTunnel({ inferenceToken, assertTunnel, request, waitFor }) {
  const health = '/internal/v1/health';
  const headers = { 'X-Face-Internal-Token': inferenceToken };
  const probes = [
    ['ANONYMOUS_HEALTH', health, {}, (r) => r.status === 401 && r.body === ''],
    ['DIAGNOSTIC_ABSENT', '/diag/v1/health', {}, (r) => r.status === 404],
    ['AUTHENTICATED_UP', health, headers, (r) => r.status === 200 && r.json?.status === 'UP'
      && Object.keys(r.json).length === 1],
    ['AUTHENTICATED_READY', '/internal/v1/ready', headers, (r) => r.status === 200 && r.json?.status === 'READY'
      && Object.keys(r.json).length === 1],
  ];
  let transportErrors = 0;
  const deadline = Date.now() + 40000;
  for (const [label, path, auth, accept] of probes) {
    await waitFor(async () => {
      await assertTunnel();
      let reply;
      try { reply = await request(path, auth); }
      catch (error) {
        need(error.message === 'DIRECT_TIMEOUT'
          || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(error.code), 'AZURE_PROBE_TRANSPORT_UNEXPECTED');
        transportErrors++;
        return false;
      }
      // Contract failures stop immediately. Only transport errors on these four GETs can be retried.
      need(accept(reply), 'AZURE_PROBE_CONTRACT_' + label);
      return true;
    }, Math.max(0, deadline - Date.now()), 'AZURE_PROBE_TIMEOUT_' + label);
  }
  await assertTunnel();
  return transportErrors;
}

export async function initAzure(repo, own, record, markSecret, { preflightOnly = false } = {}) {
  const helper = win32.join(repo, 'scripts/windows/get-walker-azure-ssh.ps1');
  const local = await ps(`$c = & ${psQuote(helper)} -UserName 'azureuser'; $c | ConvertTo-Json -Compress -Depth 4`, repo);
  const connection = parse(local.output);
  const options = connection?.Options;
  need(local.code === 0 && connection?.Address === '100.105.79.96' && connection.Target === peer &&
    typeof connection.Ssh === 'string' && win32.isAbsolute(connection.Ssh) && win32.basename(connection.Ssh).toLowerCase() === 'ssh.exe' &&
    Array.isArray(options) && ['StrictHostKeyChecking=yes', 'HostKeyAlgorithms=ssh-ed25519', 'IdentitiesOnly=yes',
      'UserKnownHostsFile=~/.ssh/known_hosts', 'GlobalKnownHostsFile=none', 'HostKeyAlias=20.247.49.90', 'UpdateHostKeys=no',
      'BatchMode=yes'].every((setting) => options.includes(setting)), 'AZURE_SSH_PIN');
  record('azure-ssh', { target: '100.105.79.96:22', strictEd25519: true, publicFallback: false });

  const remote = async (phase, id, started) => {
    need(phases.has(phase) && (phase === 'before' || (validId(id) && validStamp(started))), 'AZURE_COMMAND_INPUT');
    // OpenSSH joins remote arguments into a shell command. One fixed command plus restricted identifiers avoids ambiguous Win32 quoting.
    const remoteCommand = `python3 -I -B - ${phase} ${phase === 'before' ? "'' ''" : `${id} ${started}`}`;
    const result = await command(connection.Ssh, [...options, '-T', peer, remoteCommand],
      { cwd: repo, input: remoteProgram, timeout: 40_000 });
    const receipt = parse(result.output);
    if (result.code !== 0 || receipt?.ok !== true) {
      const reason = result.code === 1 && /^[A-Z_]{1,64}$/u.test(receipt?.issue ?? '') ? receipt.issue : 'SSH_OR_RECEIPT';
      record('azure-failure', { phase, reason });
      need(false, `AZURE_${phase.toUpperCase().replaceAll('-', '_')}_${reason}`);
    }
    return receipt;
  };

  const before = await remote('before');
  need(validId(before.id) && validStamp(before.started) && typeof before.token === 'string' && tokenPattern.test(before.token) && before.assets === 5,
    'AZURE_BASELINE_RECEIPT');
  const inferenceToken = before.token;
  markSecret(inferenceToken);
  delete before.token;
  record('azure-baseline', { state: 'exited', image, assetCount: before.assets, port8870Free: true, tokenFileVerified: true });
  if (preflightOnly) return;

  let tunnelRun;
  const assertTunnel = async (owner) => {
    const child = owner?.child;
    const pid = child?.pid;
    const stillOwn = () => owner === tunnelRun && child?.pid === pid && child?.exitCode === null && child?.signalCode === null;
    need(Number.isSafeInteger(pid) && pid > 0 && stillOwn(), 'AZURE_TUNNEL_EXITED');
    await assertOwnedListener(inferencePort, [pid]);
    need(stillOwn(), 'AZURE_TUNNEL_EXITED');
    return pid;
  };
  const proveTunnel = (owner) => proveAzureTunnel({ inferenceToken, assertTunnel: () => assertTunnel(owner),
    request: (path, headers) => direct(inferencePort, path, headers), waitFor: until });
  const controller = createAzureContainerController({ id: before.id, started: before.started, remote,
    getTunnel: () => tunnelRun, assertTunnel, proveTunnel, record });
  const tunnel = {
    async start() {
      need(!tunnelRun && await isFree(inferencePort), 'AZURE_TUNNEL_PORT_BUSY');
      const { started, state } = controller.snapshot();
      need(state === 'running', 'AZURE_CONTAINER_NOT_RUNNING');
      const running = await remote('running', before.id, started);
      need(running.id === before.id && running.started === started && running.assets === 5, 'AZURE_RUNNING_RECEIPT');
      const owner = launch(connection.Ssh, [...options, '-N', '-T', '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
        '-L', `127.0.0.1:${inferencePort}:127.0.0.1:8870`, peer], { cwd: repo, stdio: 'ignore' });
      tunnelRun = owner;
      await until(async () => {
        const child = owner.child;
        need(child.pid && child.exitCode === null && child.signalCode === null, 'AZURE_TUNNEL_EXITED');
        if (await isFree(inferencePort)) return false;
        await assertTunnel(owner);
        return true;
      }, 15_000, 'AZURE_TUNNEL_LISTENER');
      const readOnlyProbeTransportRetries = await proveTunnel(owner);
      record('azure-tunnel', { pid: owner.child.pid, localPort: inferencePort, remotePort: 8870,
        probes: [401, 404, 200, 200], readOnlyProbeTransportRetries });
    },
    async stop() {
      if (!tunnelRun) return;
      const { child, done } = tunnelRun;
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      await bound(done, 9000, 'AZURE_TUNNEL_STOP_TIMEOUT');
      tunnelRun = undefined;
      need(await isFree(inferencePort), 'AZURE_TUNNEL_PORT_NOT_RELEASED');
      record('azure-tunnel-stop', { localPort: inferencePort, released: true });
    },
  };

  own(async () => {
    let failure;
    try { await tunnel.stop(); } catch (error) { failure = error; }
    try { await controller.cleanup(); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  });

  need(await isFree(inferencePort), 'AZURE_TUNNEL_PORT_BUSY');
  await controller.startInitial();
  record('azure-start', { state: 'running', sameContainer: true });
  await tunnel.start();
  const { stopContainer, restartContainer, readDumpLimits } = controller;
  return { inferenceToken, tunnel, stopContainer, restartContainer, readDumpLimits };
}
