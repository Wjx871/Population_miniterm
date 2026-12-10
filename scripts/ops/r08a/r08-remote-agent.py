"""SSH-side Linux driver for R08's two Unix upstreams. No image pulls."""

import base64
import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import subprocess
import sys
import types


MIB = 1024 ** 2
ROOT = Path('/tmp')
HOST_PORT = 18443
INGRESS_PORT = 8443
FORMAL_IMAGE = 'sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d'
LABEL = 'yixun.r08a'
RUNTIME = '/run/r08a/runtime'
LOGS = '/run/r08a/logs'
TEMP = '/run/r08a/temp'
UPSTREAMS = '/run/r08a/upstreams'
CONF = '/etc/r08a/nginx.conf'
TLS = '/etc/r08a/tls'
SOCKETS = ('u1.sock', 'u2.sock')
RELAY_PORTS = (18181, 18182)
ROLES = ('nginx', 'config-test', 'watcher', 'setup', 'network', 'volume')
BUDGET = {'nginx': (1, 256, 128), 'config-test': (1, 256, 128),
          'watcher': (.25, 64, 32), 'setup': (.25, 64, 32)}
MATERIAL = {'nginx.conf': ('file', CONF), 'server.crt': ('file', TLS + '/server.crt'),
            'server.key': ('key', TLS + '/server.key'), 'observer.py': ('file', '/agent.py')}
RUN = re.compile(r'[0-9a-f]{16}')
ID = re.compile(r'[0-9a-f]{64}')
STARTED = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z')
LOG_LIMIT = 256 * 1024
R07_SHA256 = 'c5a495322ec163b694322d4783499af27539427d00bf4fc5bb38da76b3924df7'
# SHA-256 over the four A1 canonical configurations, with LF newlines.
CONFIG_SHA256 = {
    ('active-active', 1): '95636edd30a5ce713dc34df93e571d8e222600d4f31d520892b317914fdbb658',
    ('active-active', 2): '050bd8c679581d70ae13492dcebcd7a8279a42eab28e3b757acd8232374dc64d',
    ('active-backup', 1): '87d7a7746c31e70b6a5b8941ac13ae14e6b4774b51884d90b78a4f1678bad87a',
    ('active-backup', 2): 'c45055dcd0dfb248eb505af09f26020f8193e63cea39e48709c012abc83b9a0a',
}
ACTIONS = {'preflight', 'prepare-sockets', 'start', 'snapshot', 'access-log', 'stop', 'cleanup', 'dump_audit', 'sync-formal'}
DUMP_UNAVAILABLE = 'UNAVAILABLE'
DUMP_NOT_FOUND = 'NOT_FOUND'


class Blocked(Exception):
    pass


def need(test, code):
    if not test:
        raise Blocked(code)


def support_bytes():
    data = globals().get('R07_SOURCE')
    if data is None:
        data = (Path(__file__).resolve().parent.parent / 'r07a' / 'linux-remote-agent.py').read_bytes()
    need(isinstance(data, bytes) and 0 < len(data) < 128 * 1024, 'R08_R07_SOURCE_SIZE')
    data = data.replace(b'\r\n', b'\n')
    need(hashlib.sha256(data).hexdigest() == R07_SHA256, 'R08_R07_SOURCE_PIN')
    return data


def support():
    # Load only the pinned baseline; __main__ cannot run here.
    global _support
    if _support is None:
        lib = types.ModuleType('r08_pinned_r07_helpers')
        exec(compile(support_bytes(), '<r08-r07-support>', 'exec'), lib.__dict__)
        # The shared polling utility catches the same fixed-code exception.
        lib.Blocked = Blocked
        _support = lib
    return _support


_support = None


def docker(*args, **kw):
    return support().docker(*args, **kw)


def inspect(kind, identity, fields):
    return support().inspect_docker(kind, identity, support().format_fields(fields))


def canonical_pem(value, labels):
    need(isinstance(value, str) and value.isascii() and 0 < len(value) <= 8192, 'R08_TLS_SIZE')
    value = value.replace('\r\n', '\n')
    match = re.fullmatch(r'-----BEGIN (' + '|'.join(labels) + r')-----\n'
                         r'((?:[A-Za-z0-9+/]{1,76}={0,2}\n)+)-----END \1-----\n?', value)
    need(match is not None, 'R08_TLS_FORMAT')
    body = match[2].replace('\n', '').encode('ascii')
    try:
        der = base64.b64decode(body, validate=True)
    except ValueError:
        raise Blocked('R08_TLS_FORMAT') from None
    need(len(der) > 16 and der[0] == 0x30 and base64.b64encode(der) == body, 'R08_TLS_FORMAT')
    return value.encode('ascii')


def start_params(params):
    required = {'config', 'cert', 'key', 'mode', 'workerProcesses'}
    need(required <= set(params) <= required | {'primaryDown'}, 'R08_START_FIELDS')
    mode, workers, down = params['mode'], params['workerProcesses'], params.get('primaryDown', False)
    need(mode in ('active-active', 'active-backup') and type(workers) is int and workers in (1, 2) and
         type(down) is bool and (not down or mode == 'active-backup'), 'R08_START_TOPOLOGY')
    config = params['config']
    need(isinstance(config, str) and config.isascii() and len(config) <= 32 * 1024, 'R08_CONFIG_SIZE')
    config = config.replace('\r\n', '\n').encode('ascii')
    need(hashlib.sha256(config).hexdigest() == CONFIG_SHA256[(mode, workers)], 'R08_CONFIG_PIN')
    cert = canonical_pem(params['cert'], ('CERTIFICATE',))
    key = canonical_pem(params['key'], ('PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY'))
    return mode, workers, down, config, cert, key


def prepare_params(params):
    if not params or params == {'scheme': 'A'} or params == {'scheme': 'A', 'formalState': 'exited'}:
        return 'A'
    need(set(params) == {'scheme', 'streamLocalUnsupported', 'streamLocalDiagnostic'} and
         params['scheme'] == 'B' and params['streamLocalUnsupported'] is True and
         params['streamLocalDiagnostic'] == 'REMOTE_STREAMLOCAL_UNSUPPORTED', 'R08_STREAMLOCAL_PREFLIGHT_REQUIRED')
    return 'B'


def valid_started(value):
    if not isinstance(value, str) or not STARTED.fullmatch(value):
        return False
    try:
        datetime.datetime.fromisoformat(value[:19])
        return True
    except ValueError:
        return False


def sync_params(params):
    need(set(params) == {'expectedId', 'expectedPreviousStarted', 'expectedStarted', 'expectedStatus'}, 'R08_RPC_FIELDS')
    identity, previous, started, status = (params[key] for key in
                                          ('expectedId', 'expectedPreviousStarted', 'expectedStarted', 'expectedStatus'))
    need(isinstance(identity, str) and ID.fullmatch(identity) and valid_started(previous) and valid_started(started)
         and status in ('running', 'exited'), 'R08_FORMAL_SYNC_PARAMS')
    return identity, previous, started, status


def listener_receipt(exclude=()):
    result = support().external('HOST_LISTENER_INVENTORY', ['ss', '-H', '-l', '-t', '-n'])
    endpoints = []
    for line in result.decode('ascii').splitlines():
        fields = line.split()
        need(len(fields) >= 5 and fields[0] == 'LISTEN', 'HOST_LISTENER_INVENTORY_SHAPE')
        if fields[3] not in exclude:
            endpoints.append(('tcp', fields[3]))
    return {'count': len(endpoints), 'sha256': support().sha256(support().encoded(sorted(endpoints)))}


def external_inventory(owned=(), exclude=()):
    inventory = support().inventory(set(owned))
    if exclude:
        inventory['listeners'] = listener_receipt(exclude)
    # Keep unrelated host names and inventory details off the wire.
    return {key: {'count': len(value), 'sha256': support().sha256(support().encoded(value))}
            if isinstance(value, list) else value for key, value in inventory.items()}


def preflight():
    lib = support()
    host = lib.preflight()
    need(host['memAvailableBytes'] >= 2304 * MIB and host['freeAvailableBytes'] >= 2304 * MIB,
         'R08_HOST_MEMORY_HEADROOM')
    need(host['diskAvailableBytes'] >= 4096 * MIB and not host['swapEnabled'] and
         all(value == 0 for value in host['swap'].values()), 'R08_HOST_DISK_OR_SWAP')
    need(host['nginxImageCached'], 'R08_NGINX_NOT_CACHED')
    return {'host': host['host'], 'arch': host['arch'], 'uid': host['uid'], 'gid': host['gid'],
            'availableMemoryBytes': min(host['memAvailableBytes'], host['freeAvailableBytes']),
            'availableDiskBytes': host['diskAvailableBytes'], 'swapTotalBytes': 0,
            'portFree': host['portFree'], 'formal': formal_view(),
            'images': {'nginx': lib.image_identity(lib.NGINX), 'python': host['pythonImage']},
            'foreign': external_inventory()}


def run_path(run_id):
    need(isinstance(run_id, str) and RUN.fullmatch(run_id), 'R08_RUN_ID')
    return ROOT / ('yixun-r08a-' + run_id)


def load_state(path):
    data = json.loads(support().read_file(path / 'state.json', support().MAX_RPC))
    uid, gid = os.getuid(), os.getgid()
    need(data['runId'] == path.name.removeprefix('yixun-r08a-') and ID.fullmatch(data['nonce']) and
         (data['uid'], data['gid']) == (uid, gid) and type(data['owned']) is dict and
         set(data['owned']) <= set(ROLES) and data['scheme'] in ('A', 'B') and
         data['stage'] in ('prepared', 'starting', 'running', 'stopped') and
         data['removing'] in (None, *ROLES) and type(data['bridgeIntent']) is bool and
         (data['transportDiagnostic'] == 'REMOTE_STREAMLOCAL_UNSUPPORTED' if data['scheme'] == 'B'
          else data['transportDiagnostic'] is None and not data['bridgeIntent']), 'R08_RUN_STATE')
    need(not (path / 'state.new').exists() and not (path / 'state.new').is_symlink(), 'R08_RUN_STATE_PENDING')
    for role, identity in data['owned'].items():
        need(identity is None or (identity == name(path, role) if role == 'volume' else ID.fullmatch(identity)),
             'R08_RUN_RESOURCE_ID')
    return data


def name(path, role):
    return path.name + '-' + role


def labels(state, role):
    return {LABEL + '.managed': 'true', LABEL + '.run': state['runId'],
            LABEL + '.nonce': state['nonce'], LABEL + '.role': role}


def label_args(state, role):
    return [token for field, value in labels(state, role).items() for token in ('--label', f'{field}={value}')]


def kind_for(role):
    return role if role in ('network', 'volume') else 'container'


def discover(path):
    result = {}
    run_id = path.name.removeprefix('yixun-r08a-')
    for kind, args, fmt in (
            ('container', ['-a', '--no-trunc'], '{{.ID}}|{{.Names}}'),
            ('network', ['--no-trunc'], '{{.ID}}|{{.Name}}'),
            ('volume', [], '{{.Name}}|{{.Name}}')):
        common = (kind, 'ls', *args, '--format', fmt)
        local = docker('R08_DISCOVER', *common).decode('ascii').splitlines()
        tagged = docker('R08_DISCOVER_LABELS', *common, '--filter', f'label={LABEL}.run={run_id}').decode('ascii').splitlines()
        need(len(local) <= 256 and len(tagged) <= 32, 'R08_DISCOVERY_SIZE')
        for row in set(local).union(tagged):
            identity, actual = row.split('|', 1)
            if row in tagged or actual.startswith(path.name + '-'):
                key = (kind, actual)
                need(key not in result, 'R08_DISCOVERY_DUPLICATE')
                result[key] = identity
    return result


def owned(path, state, role, identity):
    kind = kind_for(role)
    need(identity == name(path, role) if kind == 'volume' else isinstance(identity, str) and ID.fullmatch(identity),
         'R08_RESOURCE_ID')
    row = inspect(kind, identity, {'id': 'Name' if kind == 'volume' else 'Id', 'name': 'Name',
                                   'labels': 'Config.Labels' if kind == 'container' else 'Labels'})
    need(row['id'] == identity and row['name'] == ('/' if kind == 'container' else '') + name(path, role) and
         all(row['labels'].get(key) == value for key, value in labels(state, role).items()), 'R08_RESOURCE_OWNERSHIP')
    return identity


def validate_discovery(path, state):
    lib = support()
    matches = discover(path)
    allowed = {(kind_for(role), name(path, role)) for role in state['owned']}
    need(set(matches) <= allowed, 'R08_FOREIGN_RUN_RESOURCE')
    for role, previous in list(state['owned'].items()):
        actual = matches.get((kind_for(role), name(path, role)))
        if actual is None:
            # An intent without an object means create never took effect.
            need(previous is None or state['removing'] == role, 'R08_OWNED_RESOURCE_MISSING')
            del state['owned'][role]
            if state['removing'] == role:
                state['removing'] = None
        else:
            need(previous in (None, actual), 'R08_RESOURCE_ID_CHANGED')
            state['owned'][role] = owned(path, state, role, actual)
    lib.save_state(path, state)


def create(path, state, role, command):
    need(role not in state['owned'] and state['removing'] is None, 'R08_RESOURCE_INTENT')
    state['owned'][role] = None
    support().save_state(path, state)
    identity = docker('R08_CREATE_' + role.upper().replace('-', '_'), *command).decode('ascii').strip()
    state['owned'][role] = owned(path, state, role, identity)
    support().save_state(path, state)
    return identity


def stop_owned(path, state, role, identity):
    owned(path, state, role, identity)
    fields = {'status': 'State.Status', 'pid': 'State.Pid'}
    before = inspect('container', identity, fields)
    need(before['status'] in ('running', 'exited', 'created'), 'R08_CONTAINER_STOP_STATE')
    if before['status'] == 'running':
        need(docker('R08_DOCKER_STOP', 'container', 'stop', '--timeout', '4', identity).strip() == identity.encode(),
             'R08_DOCKER_STOP_RECEIPT')
        owned(path, state, role, identity)
        expected = {'status': 'exited', 'pid': 0}
    else:
        expected = {'status': before['status'], 'pid': 0}
    support().wait_until(lambda: inspect('container', identity, fields) == expected, 'R08_DOCKER_STOP_VERIFY', 3)
    return {'status': expected['status'], 'pid': 0, 'timeoutSeconds': 4}


def retire(path, state, role):
    identity = state['owned'][role]
    owned(path, state, role, identity)
    kind = kind_for(role)
    if kind == 'container':
        stop_owned(path, state, role, identity)
    elif role == 'network':
        fields = inspect('network', identity, {'containers': 'Containers'})
        need(not fields['containers'], 'R08_NETWORK_HAS_ATTACHMENTS')
    else:
        uses = docker('R08_VOLUME_ATTACHMENTS', 'container', 'ls', '-a', '--filter',
                      f'volume={identity}', '--format', '{{.ID}}')
        need(not uses.strip(), 'R08_VOLUME_HAS_ATTACHMENTS')
    state['removing'] = role
    support().save_state(path, state)
    docker('R08_REMOVE_' + role.upper().replace('-', '_'), kind, 'rm', identity)
    need((kind, name(path, role)) not in discover(path), 'R08_REMOVE_VERIFY')
    del state['owned'][role]
    state['removing'] = None
    support().save_state(path, state)


def socket_identity(path, uid, gid):
    meta = path.lstat()
    need(stat.S_ISSOCK(meta.st_mode) and (meta.st_uid, meta.st_gid) == (uid, gid) and
         meta.st_nlink == 1 and stat.S_IMODE(meta.st_mode) == 0o600, 'R08_SOCKET_OWNERSHIP')
    return {'inode': meta.st_ino, 'uid': uid, 'gid': gid, 'mode': '0600'}


def unix_listeners():
    result = set()
    for row in Path('/proc/net/unix').read_text('utf-8', errors='surrogateescape').splitlines()[1:]:
        fields = row.split(maxsplit=7)
        if len(fields) == 8 and int(fields[3], 16) & 0x10000 and fields[4] == '0001' and fields[5] == '01':
            result.add(fields[7])
    return result


def ready_sockets(path, state, primary_down):
    socket_dir = path / 'upstreams'
    support().path_check(socket_dir, 'directory')
    need({p.name for p in socket_dir.iterdir()} <= set(SOCKETS), 'R08_SOCKET_UNKNOWN_PATH')
    listening, result = unix_listeners(), []
    for index, member in enumerate(SOCKETS):
        file = socket_dir / member
        try:
            row = socket_identity(file, state['uid'], state['gid'])
        except FileNotFoundError:
            if primary_down and index == 0:
                need(str(file) not in listening, 'R08_SOCKET_REMOVED_WHILE_ACTIVE')
                result.append(None)
                continue
            return None  # The reverse SSH port is not ready yet.
        if str(file) not in listening:
            return None
        result.append(row)
    return result


def formal_view():
    lib = support()
    view = inspect('container', lib.FORMAL, {'id': 'Id', 'status': 'State.Status', 'pid': 'State.Pid',
                   'started': 'State.StartedAt', 'restarts': 'RestartCount', 'image': 'Image', 'oom': 'State.OOMKilled'})
    running = view['status'] == 'running'
    need(ID.fullmatch(view['id']) and view['image'] == FORMAL_IMAGE and not view['oom'] and
         (view['pid'] > 0 if running else view['status'] in ('exited', 'created') and view['pid'] == 0) and
         lib.port_listeners(8870) == (['127.0.0.1:8870'] if running else []) and
         not lib.port_listeners(8879), 'R08_FORMAL_SERVICE_STATE')
    return view


def same_formal(state):
    need(formal_view() == state['formal'], 'R08_FORMAL_CHANGED')


def checked_formal(view, status):
    return (type(view) is dict and set(view) == {'id', 'status', 'pid', 'started', 'restarts', 'image', 'oom'}
            and view['status'] == status and isinstance(view['id'], str) and ID.fullmatch(view['id'])
            and valid_started(view['started']) and view['image'] == FORMAL_IMAGE and view['oom'] is False
            and type(view['restarts']) is int and view['restarts'] == 0 and type(view['pid']) is int
            and (view['pid'] > 0 if status == 'running' else view['pid'] == 0))


def sync_formal(path, state, identity, previous, started, status):
    """Accept one already-attested lifecycle transition under the existing RPC run lock."""
    need(state['stage'] in ('prepared', 'running', 'stopped') and state['removing'] is None, 'R08_FORMAL_SYNC_STAGE')
    baseline = state['formal']
    before_status = 'exited' if status == 'running' else 'running'
    need(checked_formal(baseline, before_status) and baseline['id'] == identity and baseline['started'] == previous,
         'R08_FORMAL_SYNC_BASELINE')
    need((started != previous) if status == 'running' else (started == previous), 'R08_FORMAL_SYNC_STARTED')
    current = formal_view()
    need(checked_formal(current, status) and current['id'] == identity and current['started'] == started,
         'R08_FORMAL_SYNC_STATE')
    support().save_state(path, {**state, 'formal': current})
    return {'formal': current}


def port_free():
    return not support().port_listeners(HOST_PORT) and not support().try_connect(HOST_PORT)


def prepare_sockets(path, run_id, params):
    scheme = prepare_params(params)
    lib = support()
    uid, gid = lib.check_host()
    swap_zero()
    # Legacy R08-A captures the separate running baseline after memory preflight.
    # The opt-in R08-B edge can prepare while the formal service stays stopped.
    host = {'formal': formal_view(), 'foreign': external_inventory(),
            'images': {'nginx': lib.image_identity(lib.NGINX), 'python': lib.image_identity(lib.PYTHON)}}
    if params.get('formalState') == 'exited':
        need(checked_formal(host['formal'], 'exited'), 'R08_FORMAL_NOT_EXITED')
    else:
        need(host['formal']['status'] == 'running', 'R08_FORMAL_NOT_RUNNING')
    need(not discover(path), 'R08_RUN_RESOURCE_EXISTS')
    if scheme == 'B':
        need(all(not support().port_listeners(port) for port in RELAY_PORTS), 'R08_RELAY_PORT_BUSY')
        need(systemd_state(path)['LoadState'] == 'not-found', 'R08_BRIDGE_UNIT_EXISTS')
    with support().locked_run(path, create=True):
        same_formal(host)
        need(not discover(path) and port_free(), 'R08_RUN_RESOURCE_RACE')
        state = dict(runId=run_id, uid=uid, gid=gid, nonce=secrets.token_hex(32),
                     owned={}, removing=None, baselineDiff={}, bridgeIntent=False, scheme=scheme,
                     transportDiagnostic=params.get('streamLocalDiagnostic'),
                     stage='prepared', formal=host['formal'], foreign=host['foreign'], images=host['images'])
        support().save_state(path, state)
        socket_dir = path / 'upstreams'
        socket_dir.mkdir(mode=0o700)
        support().path_check(socket_dir, 'directory')
        return {'prepared': True, 'scheme': scheme, 'socketDir': str(socket_dir), 'mode': '0700', 'formal': state['formal'],
                'streamLocalDiagnostic': state['transportDiagnostic'],
                'socketPaths': [str(socket_dir / member) for member in SOCKETS]}


def container(path, state, role, network):
    cpu, memory, pids = BUDGET[role]
    return ['container', 'create', '--pull=never', '--name', name(path, role), '--platform=linux/amd64',
            *label_args(state, role), '--network', network, '--user', f'{state["uid"]}:{state["gid"]}',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
            '--cpus', str(cpu), '--memory', f'{memory}m', '--memory-swap', f'{memory}m',
            '--pids-limit', str(pids), '--restart=no', '--log-driver=json-file',
            '--log-opt=max-size=256k', '--log-opt=max-file=2', '--log-opt=compress=true', '--no-healthcheck']


def volume_mount(path, target, read_only=False):
    return f'type=volume,src={name(path, "volume")},dst={target},volume-nocopy' + (',readonly' if read_only else '')


def nginx_command(path, state, test=False):
    lib = support()
    role = 'config-test' if test else 'nginx'
    args = container(path, state, role, 'none' if test else name(path, 'network'))
    args += ['--ulimit', 'core=0:0']
    if not test:
        args += ['--publish', f'127.0.0.1:{HOST_PORT}:{INGRESS_PORT}/tcp']
    for leaf in ('nginx.conf', 'server.crt', 'server.key'):
        args += ['--mount', lib.bind_file(path / leaf, MATERIAL[leaf][1])]
    args += ['--mount', lib.bind_file(path / 'upstreams', UPSTREAMS), '--mount', volume_mount(path, TEMP)]
    for dest, cap in ((RUNTIME, 4), (LOGS, 8)):
        args += ['--tmpfs', dest + ':' + lib.tmpfs(cap, state['uid'], state['gid'])]
    args += ['--entrypoint', '/usr/sbin/nginx', lib.NGINX, '-e', LOGS + '/error.log', '-c', CONF]
    return args + (['-t', '-q'] if test else ['-g', 'daemon off;'])


def start_container(path, state, role, command, attach=False):
    identity = create(path, state, role, command)
    result = docker('R08_START_' + role.upper().replace('-', '_'), 'container', 'start',
                    *(['--attach'] if attach else []), identity)
    need((not result if attach else result.strip() == identity.encode()), 'R08_DOCKER_START_RECEIPT')
    return identity


def diff_entries(identity, role):
    lib = support()
    targets = {'setup': {lib.WATCH}, 'watcher': {lib.WATCH, lib.SCRIPT, lib.CONTROL_DIR},
               'nginx': {CONF, TLS + '/server.crt', TLS + '/server.key', UPSTREAMS, TEMP, RUNTIME, LOGS}}
    allowed = lib.allowed_mount_stub_diff(targets['nginx' if role == 'config-test' else role])
    diff = sorted(docker('R08_CONTAINER_DIFF', 'container', 'diff', identity, limit=LOG_LIMIT).decode('ascii').splitlines())
    need(len(diff) == len(set(diff)) and set(diff) <= allowed, 'R08_RUNTIME_LAYER_CHANGED')
    return diff


def path_inventory(path, state):
    lib = support()
    allowed = {'state.json', 'upstreams', *MATERIAL}
    if state['scheme'] == 'B':
        allowed.add('bridge.py')
    for child in path.iterdir():
        need(child.name in allowed, 'R08_UNKNOWN_RUN_PATH')
        if child.name == 'upstreams':
            lib.path_check(child, 'directory')
            for item in child.iterdir():
                need(item.name in SOCKETS, 'R08_SOCKET_UNKNOWN_PATH')
                socket_identity(item, state['uid'], state['gid'])
        else:
            lib.path_check(child, MATERIAL.get(child.name, ('file', None))[0])


def purge_stack(path, state):
    path_inventory(path, state)
    validate_discovery(path, state)
    removed = []
    for role in ROLES:
        if role in state['owned']:
            retire(path, state, role)
            removed.append(role)
    need(not discover(path), 'R08_OWNED_RESOURCES_REMAIN')
    for leaf, (kind, _) in MATERIAL.items():
        target = path / leaf
        if target.exists() or target.is_symlink():
            support().path_check(target, kind)
            target.unlink()
    return removed


def sampler_data(state):
    sample = support().control_in(state['owned']['watcher'])
    need(sample['healthy'] and not sample['overflow'] and sample['capacityBytes'] == 16 * MIB and
         sample['watchedDirectories'] == 6 and sample['polls'] > 0, 'R08_WATCHER_UNHEALTHY')
    return sample


def start_run(path, state, params):
    lib = support()
    mode, workers, down, config, cert, key = start_params(params)
    need(state['stage'] in ('prepared', 'stopped'), 'R08_START_STAGE')
    path_inventory(path, state)
    same_formal(state)
    need(port_free(), 'R08_PORT_BUSY')
    if state['stage'] == 'stopped':
        purge_stack(path, state)
    need(not state['owned'] and not discover(path), 'R08_START_HAS_RESOURCES')
    if state['scheme'] == 'B':
        start_bridge(path, state, down)
    socket_data = lib.wait_until(lambda: ready_sockets(path, state, down), 'R08_SOCKET_NOT_READY', 8)
    state.update(stage='starting', mode=mode, workers=workers, primaryDown=down, baselineDiff={})
    lib.save_state(path, state)
    for leaf, data in (('nginx.conf', config), ('server.crt', cert), ('server.key', key), ('observer.py', support_bytes())):
        lib.new_file(path / leaf, data, 0o400 if leaf == 'server.key' else 0o600)
        lib.path_check(path / leaf, MATERIAL[leaf][0])
    uid, gid = state['uid'], state['gid']
    create(path, state, 'network', ['network', 'create', '--driver', 'bridge',
           *label_args(state, 'network'), name(path, 'network')])
    create(path, state, 'volume', ['volume', 'create', '--driver', 'local', *label_args(state, 'volume'),
           '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', f'o={lib.tmpfs(16, uid, gid)}', name(path, 'volume')])
    prepare = ('import os,signal,time;signal.signal(signal.SIGTERM,lambda *_:os._exit(0));'
               '[os.mkdir("/watch/"+p,0o700) for p in ("client","proxy","fastcgi","uwsgi","scgi")];time.sleep(120)')
    setup = start_container(path, state, 'setup', [*container(path, state, 'setup', 'none'),
            '--mount', volume_mount(path, lib.WATCH), '--entrypoint', 'python3', lib.PYTHON, '-I', '-B', '-c', prepare])
    lib.wait_until(lambda: docker('R08_SETUP_CHECK', 'exec', setup, 'python3', '-I', '-B', '-c',
                   'import os;assert sorted(os.listdir("/watch"))==["client","fastcgi","proxy","scgi","uwsgi"];print("ready")'
                   ).strip() == b'ready', 'R08_TEMP_SETUP')
    watcher = start_container(path, state, 'watcher', [*container(path, state, 'watcher', 'none'),
              '--mount', lib.bind_file(path / 'observer.py', lib.SCRIPT),
              '--tmpfs', lib.CONTROL_DIR + ':' + lib.tmpfs(1, uid, gid),
              '--mount', volume_mount(path, lib.WATCH, True), '--entrypoint', 'python3', lib.PYTHON,
              '-I', '-B', lib.SCRIPT, 'watcher'])
    baseline = lib.wait_until(lambda: sampler_data(state), 'R08_WATCHER_START')
    need(baseline['peakFiles'] == baseline['fileEvents'] == 0, 'R08_WATCHER_BASELINE')
    diff_entries(setup, 'setup')
    state['baselineDiff']['watcher'] = diff_entries(watcher, 'watcher')
    retire(path, state, 'setup')
    config_test = start_container(path, state, 'config-test', nginx_command(path, state, test=True), attach=True)
    need(inspect('container', config_test, {'status': 'State.Status', 'pid': 'State.Pid',
                 'code': 'State.ExitCode', 'oom': 'State.OOMKilled'}) ==
         {'status': 'exited', 'pid': 0, 'code': 0, 'oom': False}, 'R08_NATIVE_NGINX_TEST_FAILED')
    diff_entries(config_test, 'config-test')
    retire(path, state, 'config-test')
    need(port_free() and ready_sockets(path, state, down) == socket_data, 'R08_START_LISTENER_RACE')
    nginx = start_container(path, state, 'nginx', nginx_command(path, state))
    lib.wait_until(lambda: lib.try_connect(HOST_PORT), 'R08_INGRESS_NOT_READY')
    lib.wait_until(lambda: worker_count(nginx) == workers, 'R08_WORKERS_NOT_READY')
    state['baselineDiff']['nginx'] = diff_entries(nginx, 'nginx')
    state['stage'] = 'running'
    lib.save_state(path, state)
    same_formal(state)
    live = snapshot(path, state)
    need(live['storage']['watcherNoTempWrites'], 'R08_NGINX_STARTUP_TEMP_WRITES')
    return {'started': True, 'hostPort': HOST_PORT, 'mode': mode, 'workers': workers, 'nginx': nginx,
            'nativeConfigTest': True, 'watcherBaseline': baseline, 'sockets': socket_data}


SENSITIVE_LOG = re.compile(r'(?:\b(?:authorization|cookie|set-cookie|x-face-internal-token|content-disposition)\s*:'
                           r'|\bbearer\s+\S|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN)', re.I)
SAFE_PEERS = {'face_backend', *(f'unix:{UPSTREAMS}/{leaf}' for leaf in SOCKETS)}


def access_text(raw):
    lib = support()
    need(isinstance(raw, bytes) and len(raw) <= LOG_LIMIT and (not raw or raw.endswith(b'\n')),
         'R08_ACCESS_LOG_BOUND')
    text = raw.decode('ascii')
    need(not SENSITIVE_LOG.search(text), 'R08_ACCESS_LOG_SENSITIVE')

    def strict_pairs(pairs):
        result = dict(pairs)
        need(len(result) == len(pairs), 'R08_ACCESS_LOG_DUPLICATE')
        return result

    for line in text.split('\n')[:-1]:
        try:
            row = json.loads(line, object_pairs_hook=strict_pairs)
        except ValueError:
            raise Blocked('R08_ACCESS_LOG_JSON') from None
        need(type(row) is dict and set(row) == lib.ACCESS_KEYS and
             all(isinstance(row[key], str) for key in lib.ACCESS_KEYS - {'status', 'requestTime'}),
             'R08_ACCESS_LOG_SCHEMA')
        need(not any(SENSITIVE_LOG.search(value) for value in row.values() if isinstance(value, str)),
             'R08_ACCESS_LOG_SENSITIVE')
        need(re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[+-][0-9]{2}:[0-9]{2}|Z)',
                          row['time']) and row['method'] in lib.SAFE_METHODS | {'OTHER'} and
             type(row['status']) is int and 100 <= row['status'] <= 599 and lib.TRACE.fullmatch(row['traceId']) and
             type(row['requestTime']) in (int, float) and 0 <= row['requestTime'] <= 86400 and
             math.isfinite(row['requestTime']), 'R08_ACCESS_LOG_SCHEMA')
        peer, status, timing = (row[key] or '-' for key in ('upstream', 'upstreamStatus', 'upstreamTime'))
        if peer == '-':
            need(status == timing == '-', 'R08_ACCESS_LOG_UPSTREAM')
        else:
            peers, statuses, times = (value.split(', ') for value in (peer, status, timing))
            need(len(peers) == len(statuses) == len(times) <= 2 and set(peers) <= SAFE_PEERS and
                 all(re.fullmatch(r'-|[1-5][0-9]{2}', value) for value in statuses) and
                 all(re.fullmatch(r'-|[0-9]{1,8}\.[0-9]{3}', value) for value in times), 'R08_ACCESS_LOG_UPSTREAM')
    return text


def worker_count(identity):
    processes = docker('R08_NGINX_PROCESSES', 'top', identity, '-eo', 'pid,comm,args').decode('ascii').splitlines()[1:]
    workers = sum('nginx: worker process' in line for line in processes)
    masters = sum('nginx: master process' in line for line in processes)
    return workers if masters == 1 and len(processes) == workers + 1 else -1


def dump_text(path):
    try:
        with path.open('r', encoding='ascii', newline='') as source:
            text = source.read(16385)
    except (OSError, UnicodeError):
        return None
    return text if len(text) <= 16384 else None


def dump_service(unit):
    unavailable = {'loadState': DUMP_UNAVAILABLE, 'activeState': DUMP_UNAVAILABLE, 'active': DUMP_UNAVAILABLE}
    try:
        result = subprocess.run(['systemctl', '--no-pager', 'show', '--property=LoadState',
                                 '--property=ActiveState', '--', unit], stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=5, env={**os.environ, 'LC_ALL': 'C'})
        lines = result.stdout.decode('ascii').splitlines()
        fields = dict(line.split('=', 1) for line in lines)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return unavailable
    load, active = fields.get('LoadState'), fields.get('ActiveState')
    if len(lines) != len(fields) or not set(fields) <= {'LoadState', 'ActiveState'}:
        return unavailable
    if load == 'not-found':
        load = DUMP_NOT_FOUND
    elif result.returncode != 0 or load not in ('loaded', 'masked', 'error', 'bad-setting', 'merged', 'stub'):
        return unavailable
    if active in ('active', 'reloading', 'refreshing'):
        return {'loadState': load, 'activeState': active, 'active': True}
    if active in ('inactive', 'failed', 'activating', 'deactivating', 'maintenance'):
        return {'loadState': load, 'activeState': active, 'active': False}
    return {**unavailable, 'loadState': load}


def dump_directory(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return {'exists': False, 'entries': DUMP_NOT_FOUND}
    except OSError:
        return {'exists': DUMP_UNAVAILABLE, 'entries': DUMP_UNAVAILABLE}
    if stat.S_ISDIR(info.st_mode):
        try:
            with os.scandir(path) as entries:
                return {'exists': True, 'entries': sum(1 for _ in entries)}
        except OSError:
            pass
    return {'exists': True, 'entries': DUMP_UNAVAILABLE}


def dump_null_device(proc=None):
    unavailable = {'type': DUMP_UNAVAILABLE, 'major': DUMP_UNAVAILABLE, 'minor': DUMP_UNAVAILABLE,
                   'isChar1_3': DUMP_UNAVAILABLE}
    try:
        if proc is None:
            info = Path('/dev/null').lstat()
        else:
            # Follow procfs's root reference, but never follow dev or null
            # symlinks into the caller's root. These descriptors only read metadata.
            flags = os.O_PATH | os.O_DIRECTORY
            root = os.open(proc / 'root', flags)
            try:
                dev = os.open('dev', flags | os.O_NOFOLLOW, dir_fd=root)
                try:
                    info = os.stat('null', follow_symlinks=False, dir_fd=dev)
                finally:
                    os.close(dev)
            finally:
                os.close(root)
    except OSError:
        return unavailable
    mode = stat.S_IFMT(info.st_mode)
    kind = {stat.S_IFCHR: 'CHARACTER', stat.S_IFBLK: 'BLOCK', stat.S_IFREG: 'REGULAR',
            stat.S_IFDIR: 'DIRECTORY', stat.S_IFLNK: 'SYMLINK', stat.S_IFIFO: 'FIFO',
            stat.S_IFSOCK: 'SOCKET'}.get(mode, 'OTHER')
    if mode == stat.S_IFLNK:
        return {**unavailable, 'type': kind}
    if mode not in (stat.S_IFCHR, stat.S_IFBLK):
        return {**unavailable, 'type': kind, 'isChar1_3': False}
    major, minor = os.major(info.st_rdev), os.minor(info.st_rdev)
    return {'type': kind, 'major': major, 'minor': minor,
            'isChar1_3': mode == stat.S_IFCHR and (major, minor) == (1, 3)}


def host_dump_view():
    pattern = dump_text(Path('/proc/sys/kernel/core_pattern'))
    suffix = dump_text(Path('/proc/sys/kernel/core_uses_pid'))
    suid = dump_text(Path('/proc/sys/fs/suid_dumpable'))
    if pattern is not None:
        pattern = pattern.removesuffix('\n')
    if suffix is not None:
        suffix = suffix.removesuffix('\n')
    return {'corePattern': pattern if pattern is not None else DUMP_UNAVAILABLE,
            'isPiped': pattern.startswith('|') if pattern is not None else DUMP_UNAVAILABLE,
            'corePatternIsDevNull': pattern == '/dev/null' if pattern is not None else DUMP_UNAVAILABLE,
            'coreUsesPid': int(suffix) if suffix in ('0', '1') else DUMP_UNAVAILABLE,
            'devNull': dump_null_device(),
            'suidDumpable': int(suid.strip()) if suid is not None and suid.strip() in ('0', '1', '2') else DUMP_UNAVAILABLE,
            'services': {unit: dump_service(unit) for unit in ('systemd-coredump.socket', 'apport.service')},
            'directories': {path: dump_directory(Path(path)) for path in ('/var/lib/systemd/coredump', '/var/crash')}}


def declared_core_limit(row):
    unavailable = {'state': DUMP_UNAVAILABLE, 'soft': DUMP_UNAVAILABLE, 'hard': DUMP_UNAVAILABLE}
    if type(row) is not dict or 'ulimits' not in row:
        return {**unavailable, 'state': 'MALFORMED'}
    ulimits = row['ulimits']
    if ulimits is None:
        return {**unavailable, 'state': DUMP_NOT_FOUND}
    if type(ulimits) is not list or any(type(item) is not dict or
                                       not isinstance(item.get('Name'), str) or not item['Name'] for item in ulimits):
        return {**unavailable, 'state': 'MALFORMED'}
    entries = [item for item in ulimits if item['Name'] == 'core']
    if not entries:
        return {**unavailable, 'state': DUMP_NOT_FOUND}
    if len(entries) != 1:
        return {**unavailable, 'state': 'MALFORMED'}
    soft, hard = (entries[0].get(key) for key in ('Soft', 'Hard'))
    if (any(type(value) is not int or not -1 <= value < 2**63 for value in (soft, hard)) or
            (hard != -1 and (soft == -1 or soft > hard))):
        return {**unavailable, 'state': 'MALFORMED'}
    # Decimal strings retain Docker's integer bounds in JSON consumers.
    return {'state': 'ZERO' if soft == hard == 0 else 'NONZERO', 'soft': str(soft), 'hard': str(hard)}


def dump_process_limits(role, pid):
    proc = Path('/proc') / str(pid)
    limits = dump_text(proc / 'limits')
    status = dump_text(proc / 'status')
    value = r'(unlimited|0|[1-9][0-9]{0,19})'
    matches = re.findall(r'^Max core file size[ \t]+' + value + r'[ \t]+' + value + r'[ \t]+bytes[ \t]*$', limits or '', re.M)
    soft, hard = matches[0] if len(matches) == 1 else (DUMP_UNAVAILABLE, DUMP_UNAVAILABLE)
    # CoreDumping is a different kernel field. New kernels may omit Dumpable.
    matches = re.findall(r'^Dumpable:[ \t]*([012])[ \t]*$', status or '', re.M)
    return {'role': role, 'pid': pid, 'coreSoft': soft, 'coreHard': hard,
            'dumpable': int(matches[0]) if len(matches) == 1 else DUMP_UNAVAILABLE,
            'devNull': dump_null_device(proc)}


def nginx_dump_processes(identity, workers):
    row = inspect('container', identity, {'running': 'State.Running', 'status': 'State.Status', 'pid': 'State.Pid'})
    pid = row['pid']
    need(row['running'] is True and row['status'] == 'running' and type(pid) is int and pid > 0,
         'R08_DUMP_NGINX_NOT_RUNNING')
    output = docker('R08_DUMP_NGINX_PROCESSES', 'top', identity, '-eo', 'pid,ppid,comm,args', limit=16384)
    lines = output.decode('ascii').splitlines()
    need(lines and lines[0].split() == ['PID', 'PPID', 'COMMAND', 'COMMAND'] and
         type(workers) is int and workers in (1, 2) and len(lines) == workers + 2, 'R08_DUMP_NGINX_PROCESSES')
    seen, masters, worker_pids = set(), [], []
    for line in lines[1:]:
        match = re.fullmatch(r'\s*([1-9][0-9]{0,9})\s+([0-9]{1,10})\s+nginx\s+nginx: (master|worker) process(?: .*)?', line)
        need(match is not None, 'R08_DUMP_NGINX_PROCESS_IDENTITY')
        actual, parent, role = int(match[1]), int(match[2]), match[3]
        need(actual not in seen and (actual == pid if role == 'master' else parent == pid),
             'R08_DUMP_NGINX_PROCESS_IDENTITY')
        seen.add(actual)
        (masters if role == 'master' else worker_pids).append(actual)
    need(masters == [pid] and len(worker_pids) == workers, 'R08_DUMP_NGINX_PROCESSES')
    return [('master', pid), *(('worker', worker) for worker in sorted(worker_pids))]


def dump_assessment(host, processes):
    limits = [item[key] for item in processes for key in ('coreSoft', 'coreHard')]
    if any(value not in ('0', DUMP_UNAVAILABLE) for value in limits):
        zero = False
    else:
        zero = True if limits and all(value == '0' for value in limits) else DUMP_UNAVAILABLE
    dumpable = {item['dumpable'] for item in processes}
    if not processes:
        dumpable_state = 'NO_PROCESSES'
    elif dumpable & {1, 2}:
        dumpable_state = 'NONZERO'
    elif DUMP_UNAVAILABLE in dumpable:
        dumpable_state = DUMP_UNAVAILABLE
    else:
        dumpable_state = 'ALL_ZERO'
    services = [item['active'] for item in host['services'].values()]
    service_active = True if any(value is True for value in services) else (
        DUMP_UNAVAILABLE if DUMP_UNAVAILABLE in services else False)
    # Linux ignores RLIMIT_CORE when core_pattern pipes the dump to a handler.
    piped = host['isPiped']
    if zero is False or piped is True or dumpable_state == 'NONZERO' or service_active is True:
        hardening = True
    elif zero is True and piped is False and dumpable_state == 'ALL_ZERO' and service_active is False:
        hardening = False
    else:
        hardening = DUMP_UNAVAILABLE
    return {'effectiveCoreLimitZero': zero, 'corePatternPiped': piped, 'dumpableState': dumpable_state,
            'coredumpServiceActive': service_active, 'pipedCorePatternCaveat': piped, 'hardeningRequired': hardening}


def dump_audit(path, host_only):
    host = host_dump_view()
    processes = []
    declaration = {'state': DUMP_UNAVAILABLE, 'soft': DUMP_UNAVAILABLE, 'hard': DUMP_UNAVAILABLE}
    if not host_only:
        # The pinned helper locks the existing directory inode using O_RDONLY.
        with support().locked_run(path):
            state = load_state(path)
            need(state['stage'] == 'running' and state['removing'] is None, 'R08_DUMP_STAGE')
            identity = owned(path, state, 'nginx', state['owned'].get('nginx'))
            before = nginx_dump_processes(identity, state['workers'])
            try:
                row = inspect('container', identity, {'ulimits': 'HostConfig.Ulimits'})
            except Blocked as exc:
                if str(exc) != 'DOCKER_INSPECT_CONTAINER':
                    raise
                # No declaration evidence; the ownership and PID checks still must pass.
            except ValueError:
                declaration = {**declaration, 'state': 'MALFORMED'}
            else:
                declaration = declared_core_limit(row)
            processes = [dump_process_limits(role, pid) for role, pid in before]
            after = nginx_dump_processes(owned(path, state, 'nginx', identity), state['workers'])
            need(before == after, 'R08_DUMP_NGINX_PROCESSES_CHANGED')
    assessment = dump_assessment(host, processes)
    process_zero = assessment['effectiveCoreLimitZero']
    if process_zero is False or declaration['state'] in ('NONZERO', DUMP_NOT_FOUND):
        both_zero = False
    elif process_zero is True and declaration['state'] == 'ZERO':
        both_zero = True
    else:
        both_zero = DUMP_UNAVAILABLE
    return {'hostOnly': host_only, 'host': host, 'declaredCoreLimit': declaration,
            'containerAndProcessCoreLimitZero': both_zero, 'processes': processes, 'assessment': assessment}


def runtime(path, state, role):
    lib = support()
    identity = owned(path, state, role, state['owned'][role])
    row = inspect('container', identity, lib.CONTAINER_FIELDS)
    cpu, memory, pids = BUDGET[role]
    uid, gid = state['uid'], state['gid']
    nginx = role == 'nginx'
    image = state['images']['nginx' if nginx else 'python']
    network = name(path, 'network') if nginx else 'none'
    ports = {f'{INGRESS_PORT}/tcp': [{'HostIp': '127.0.0.1', 'HostPort': str(HOST_PORT)}]} if nginx else None
    need(row['id'] == identity and row['name'] == '/' + name(path, role) and row['status'] == 'running' and
         row['pid'] > 0 and not row['oom'] and row['restarts'] == 0 and row['image'] == image['id'] and
         row['configuredImage'] == image['reference'] and row['user'] == f'{uid}:{gid}' and row['readOnlyRootfs'] and
         not row['privileged'] and row['capDrop'] == ['ALL'] and not row['capAdd'] and
         row['securityOpt'] == ['no-new-privileges:true'] and row['memory'] == row['memorySwap'] == memory * MIB and
         row['pidsLimit'] == pids and row['nanoCpus'] == int(cpu * 1e9) and row['restartPolicy'] in ('no', '') and
         row['networkMode'] == network and set(row['networks']) == {network} and
         (row['ports'] == ports if nginx else not row['ports']) and
         row['logSettings'] == {'Type': 'json-file', 'Config': {'max-size': '256k', 'max-file': '2', 'compress': 'true'}},
         'R08_CONTAINER_ATTESTATION')
    if nginx:
        expected = {target: ('bind', str(path / leaf), False) for leaf, (_, target) in MATERIAL.items() if leaf != 'observer.py'}
        expected.update({TEMP: ('volume', name(path, 'volume'), True),
                         UPSTREAMS: ('bind', str(path / 'upstreams'), False)})
        tmp = {TEMP: (16, 'rw'), RUNTIME: (4, 'rw'), LOGS: (8, 'rw')}
    else:
        expected = {lib.SCRIPT: ('bind', str(path / 'observer.py'), False), lib.WATCH: ('volume', name(path, 'volume'), False)}
        tmp = {lib.WATCH: (16, 'ro'), lib.CONTROL_DIR: (1, 'rw')}
    declared = {m['Destination']: (m['Type'], m.get('Name') if m['Type'] == 'volume' else m['Source'], m['RW'])
                for m in row['declaredMounts'] if m['Type'] != 'tmpfs'}
    need(declared == expected, 'R08_DECLARE_MOUNT_MISMATCH')
    mounts = lib.mount_data(identity, {'/', *expected, *tmp})
    for target, (size, access) in tmp.items():
        mount = mounts[target]
        options = set(mount['options'])
        need(mount['fsType'] == 'tmpfs' and mount['capacityBytes'] == size * MIB and access in options and
             {'noexec', 'nosuid', 'nodev'} <= (options | set(mount['superOptions'])) and
             mount['mode'] == '0700' and (mount['uid'], mount['gid']) == (uid, gid), 'R08_TMPFS_ATTESTATION')
    need('ro' in mounts['/']['options'] and all('ro' in mounts[key]['options'] for key, val in expected.items() if not val[2]),
         'R08_MOUNT_READ_ONLY')
    if nginx:
        for target, mode in ((CONF, '0600'), (TLS + '/server.crt', '0600'), (TLS + '/server.key', '0400'), (UPSTREAMS, '0700')):
            actual = mounts[target]
            need(actual['mode'] == mode and (actual['uid'], actual['gid']) == (uid, gid), 'R08_BIND_MOUNT_PERMISSIONS')
    cgroup = lib.cgroup_data(identity)
    quota, period = map(int, cgroup['cpuMax'].split())
    need(cgroup['memoryMax'] == memory * MIB and cgroup['memorySwapMax'] == 0 and
         quota == period * cpu and cgroup['pidsMax'] == pids and cgroup['oomKills'] == cgroup['memorySwapCurrent'] == 0 and
         0 < cgroup['memoryCurrent'] <= cgroup['memoryPeak'] <= cgroup['memoryMax'], 'R08_CGROUP_ATTESTATION')
    diff = diff_entries(identity, role)
    need(diff == state['baselineDiff'][role], 'R08_RUNTIME_LAYER_CHANGED')
    lib.quiet_log(identity, 'daemon')  # Return no raw diagnostic text, even on failure.
    result = {'id': identity, 'pid': row['pid'], 'image': image['reference'], 'user': row['user'],
              'readOnlyRootfs': True, 'capDrop': row['capDrop'], 'securityOpt': row['securityOpt'],
              'ports': ports, 'mounts': mounts, 'cgroups': cgroup, 'runtimeWritableLayerDelta': 0,
              'mountpointStubDiffEntries': diff, 'daemonLog': ''}
    if nginx:
        workers = worker_count(identity)
        need(workers == state['workers'], 'R08_NGINX_WORKER_COUNT')
        result['workers'] = workers
        error = docker('R08_ERROR_LOG_READ', 'exec', identity, '/bin/cat', LOGS + '/error.log', limit=LOG_LIMIT)
        need(not error, 'R08_NGINX_ERROR_LOG_NONEMPTY')
        result['errorLog'] = ''
        raw = docker('R08_ACCESS_LOG_READ', 'exec', identity, '/bin/cat', LOGS + '/access.log', limit=LOG_LIMIT)
        result['accessLog'] = access_text(raw)
    return result


def swap_zero():
    swap = re.findall(r'^(?:SwapTotal|SwapFree):\s*([0-9]+) kB$', Path('/proc/meminfo').read_text('ascii'), re.M)
    need(swap == ['0', '0'] and len(Path('/proc/swaps').read_text('ascii').splitlines()) == 1, 'R08_HOST_SWAP_ACTIVE')
    return True


def no_temp_writes(sample):
    return (sample['fileEvents'] == sample['peakFiles'] == sample['finalFiles'] == sample['peakFileBytes'] == 0 and
            sample['maxUsedBytes'] == sample['baselineUsedBytes'])


def access_log_only(path, state):
    need(state['stage'] == 'running' and not state['removing'], 'R08_SNAPSHOT_STAGE')
    identity = owned(path, state, 'nginx', state['owned']['nginx'])
    raw = docker('R08_ACCESS_LOG_READ', 'exec', identity, '/bin/cat', LOGS + '/access.log', limit=LOG_LIMIT)
    return {'accessLog': access_text(raw)}


def snapshot(path, state):
    lib = support()
    need(state['stage'] == 'running' and not state['removing'], 'R08_SNAPSHOT_STAGE')
    same_formal(state)
    need(all(address == f'127.0.0.1:{HOST_PORT}' for address in lib.port_listeners(HOST_PORT)), 'R08_INGRESS_NOT_LOOPBACK')
    bridge = attested_bridge(path, state) if state['scheme'] == 'B' else None
    details = {role: runtime(path, state, role) for role in ('nginx', 'watcher')}
    access = details['nginx'].pop('accessLog')
    sample = sampler_data(state)
    return {'mode': state['mode'], 'workers': state['workers'], 'accessLog': access, 'runtime': details, 'bridge': bridge,
            'sampler': sample, 'storage': {'runtimeWritableLayerDelta': 0, 'watcherNoTempWrites': no_temp_writes(sample),
            'mountpointStubDiffEntries': {role: item['mountpointStubDiffEntries'] for role, item in details.items()},
            'swapZero': swap_zero(), 'finalFiles': sample['finalFiles'], 'errorLogSanitized': True}}


def stop(path, state):
    need(state['stage'] == 'running', 'R08_STOP_STAGE')
    evidence = None
    try:
        evidence = snapshot(path, state)
    finally:
        identity = state['owned']['nginx']
        receipt = stop_owned(path, state, 'nginx', identity)
        state['stage'] = 'stopped'
        support().save_state(path, state)
        support().wait_until(port_free, 'R08_INGRESS_NOT_RELEASED', 4)
    same_formal(state)
    need(diff_entries(identity, 'nginx') == state['baselineDiff']['nginx'], 'R08_RUNTIME_LAYER_CHANGED')
    final = sampler_data(state)
    evidence['sampler'] = final
    evidence['storage'].update(watcherNoTempWrites=no_temp_writes(final), finalFiles=final['finalFiles'], swapZero=swap_zero())
    return {**evidence, 'stopped': True, 'stopReceipt': receipt, 'portReleased': True}


def bridge_unit(path):
    return name(path, 'bridge') + '.scope'


def systemd_state(path):
    fields = ('Id', 'LoadState', 'ActiveState', 'Description', 'Transient', 'MemoryMax',
              'MemorySwapMax', 'TasksMax', 'ControlGroup')
    try:
        proc = subprocess.run(['systemctl', '--user', 'show', bridge_unit(path), *(f'--property={k}' for k in fields)],
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=8, env={**os.environ, 'LC_ALL': 'C'})
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked('R08_USER_SYSTEMD_UNAVAILABLE') from None
    need(len(proc.stdout) <= 16384 and len(proc.stderr) <= 16384, 'R08_USER_SYSTEMD_SHAPE')
    lines = [row.split('=', 1) for row in proc.stdout.decode('ascii').splitlines()]
    view = dict(lines)
    need(len(lines) == len(view) and view.get('Id') == bridge_unit(path) and
         (view.get('LoadState') == 'not-found' or (proc.returncode == 0 and set(view) == set(fields))), 'R08_USER_SYSTEMD_SHAPE')
    return view


def bridge_description(state):
    return 'R08 isolated Unix relay ' + state['nonce']


def bridge_command(path, state):
    return ['/usr/bin/python3', '-I', '-B', str(path / 'bridge.py'), 'bridge', state['runId']]


def bridge_launch_args(path, state):
    return ['/usr/bin/systemd-run', '--user', '--scope', '--collect', '--quiet',
            '--unit=' + bridge_unit(path), '--description=' + bridge_description(state),
            '-p', 'MemoryMax=64M', '-p', 'MemorySwapMax=0', '-p', 'TasksMax=32',
            '--', *bridge_command(path, state)]


def bridge_cgroup_path(path, uid, group):
    prefix = f'/user.slice/user-{uid}.slice/user@{uid}.service/'
    need(group.startswith(prefix) and re.fullmatch(r'(?:[A-Za-z0-9_-]+\.slice/)*' + re.escape(bridge_unit(path)),
                                                   group.removeprefix(prefix)), 'R08_BRIDGE_CGROUP')
    return Path('/sys/fs/cgroup') / group.lstrip('/')


def bridge_limits(cgroup):
    need([(cgroup / file).read_text('ascii').strip() for file in
          ('memory.max', 'memory.swap.max', 'memory.swap.current', 'pids.max')] == [str(64 * MIB), '0', '0', '32'],
         'R08_BRIDGE_CGROUP_LIMITS')


def attest_bridge_owner(path, state, view):
    need(state['bridgeIntent'] and view['Description'] == bridge_description(state) and view['Transient'] == 'yes',
         'R08_BRIDGE_OWNERSHIP')
    uid, group = state['uid'], view['ControlGroup']
    cgroup = bridge_cgroup_path(path, uid, group)
    active = (cgroup / 'cgroup.procs').read_text('ascii').split()
    need(1 <= len(active) <= 2 and all(re.fullmatch(r'[1-9][0-9]{0,9}', pid) for pid in active), 'R08_BRIDGE_PID_SET')
    expected = b'\0'.join(os.fsencode(item) for item in bridge_command(path, state)) + b'\0'
    launcher = b'\0'.join(os.fsencode(item) for item in bridge_launch_args(path, state)) + b'\0'
    children = 0
    for pid in active:
        proc = Path('/proc') / pid
        argv = (proc / 'cmdline').read_bytes()
        status = (proc / 'status').read_text('ascii')
        uids = re.search(r'^Uid:\s*([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)$', status, re.M)
        need(uids and set(map(int, uids.groups())) == {uid} and
             (proc / 'cgroup').read_text('ascii').strip() == '0::' + group and argv in (expected, launcher),
             'R08_BRIDGE_PID_OWNERSHIP')
        if argv == expected:
            need(re.search(r'^NoNewPrivs:\s*1$', status, re.M), 'R08_BRIDGE_NO_NEW_PRIVILEGES')
            children += 1
    need(children == 1, 'R08_BRIDGE_PROCESS_IDENTITY')


def attested_bridge(path, state):
    view = systemd_state(path)
    attest_bridge_owner(path, state, view)
    need(view['LoadState'] == 'loaded' and view['ActiveState'] == 'active' and view['MemoryMax'] == str(64 * MIB) and
         view['MemorySwapMax'] == '0' and view['TasksMax'] == '32', 'R08_BRIDGE_LIMITS')
    bridge_limits(bridge_cgroup_path(path, state['uid'], view['ControlGroup']))
    return {'unprivileged': True, 'memoryMax': 64 * MIB, 'memorySwapMax': 0, 'persistentBuffering': False}


def start_bridge(path, state, down):
    lib = support()
    for index, port in enumerate(RELAY_PORTS):
        listeners = lib.port_listeners(port)
        need(listeners == [f'127.0.0.1:{port}'] or (not listeners and down and index == 0), 'R08_RELAY_NOT_LOOPBACK')
    if state['bridgeIntent']:
        return attested_bridge(path, state)
    need(systemd_state(path)['LoadState'] == 'not-found' and not list((path / 'upstreams').iterdir()), 'R08_BRIDGE_ALREADY_EXISTS')
    source = globals().get('AGENT_SOURCE')
    if source is None:
        source = Path(__file__).read_bytes()
    need(isinstance(source, bytes) and 0 < len(source) < 128 * 1024, 'R08_BRIDGE_SOURCE_SIZE')
    lib.new_file(path / 'bridge.py', source)
    state['bridgeIntent'] = True
    lib.save_state(path, state)
    # --scope runs the program synchronously. Keep the scope in the user's
    # manager, independent of SSH stdin/stdout and its temporary RPC process.
    try:
        proc = subprocess.Popen(bridge_launch_args(path, state), stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True, close_fds=True, env={**os.environ, 'LC_ALL': 'C'})
    except OSError:
        raise Blocked('R08_BRIDGE_START') from None
    try:
        return lib.wait_until(lambda: attested_bridge(path, state), 'R08_BRIDGE_READINESS')
    except (Blocked, OSError):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
        raise


def stop_bridge(path, state):
    if state['scheme'] != 'B':
        return False
    view = systemd_state(path)
    if view['LoadState'] == 'not-found':
        return False
    attest_bridge_owner(path, state, view)
    support().external('R08_BRIDGE_STOP', ['systemctl', '--user', 'stop', bridge_unit(path)])
    support().wait_until(lambda: systemd_state(path)['LoadState'] == 'not-found', 'R08_BRIDGE_NOT_REMOVED', 4)
    return True


def bridge_main(run_id):
    import asyncio
    import ctypes
    import pwd

    path = run_path(run_id)
    account = pwd.getpwnam('azureuser')
    need(socket.gethostname() == 'yixun-face-auth' and os.getuid() == os.geteuid() == account.pw_uid != 0 and
         os.getgid() == account.pw_gid != 0, 'R08_BRIDGE_HOST_IDENTITY')
    for folder in (path, path / 'upstreams'):
        info = folder.lstat()
        need(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700 and
             (info.st_uid, info.st_gid) == (account.pw_uid, account.pw_gid), 'R08_BRIDGE_DIR_IDENTITY')
    with os.fdopen(os.open(path / 'state.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        info = os.fstat(file.fileno())
        need(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1 and
             (info.st_uid, info.st_gid) == (account.pw_uid, account.pw_gid), 'R08_BRIDGE_STATE_IDENTITY')
        raw = file.read(65537)
    need(0 < len(raw) <= 65536, 'R08_BRIDGE_STATE_SIZE')
    state = json.loads(raw)
    need(state['runId'] == run_id and state['scheme'] == 'B' and state['bridgeIntent'] is True and
         state['transportDiagnostic'] == 'REMOTE_STREAMLOCAL_UNSUPPORTED', 'R08_BRIDGE_NO_FALLBACK_RECORD')
    group = Path('/proc/self/cgroup').read_text('ascii').strip()
    # Scope units do not accept service execution-context settings. Set and
    # verify PR_SET_NO_NEW_PRIVS in the relay before it accepts connections.
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    prctl.argtypes = (ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong)
    need(prctl(38, 1, 0, 0, 0) == 0, 'R08_BRIDGE_NO_NEW_PRIVILEGES')
    need(group.startswith('0::') and '\n' not in group and
         re.search(r'^NoNewPrivs:\s*1$', Path('/proc/self/status').read_text('ascii'), re.M), 'R08_BRIDGE_SYSTEMD_REQUIRED')
    bridge_limits(bridge_cgroup_path(path, account.pw_uid, group[3:]))
    os.umask(0o177)
    active = 0

    async def pump(source, target):
        while data := await source.read(16384):
            target.write(data)
            await target.drain()
        if target.can_write_eof():
            target.write_eof()

    async def relay(port, src, dst):
        nonlocal active
        if active >= 16:
            dst.close()
            return
        active += 1
        server_dst = None
        tasks = []
        try:
            server_src, server_dst = await asyncio.wait_for(asyncio.open_connection('127.0.0.1', port, limit=16384), 3)
            tasks = [asyncio.create_task(pump(src, server_dst)), asyncio.create_task(pump(server_src, dst))]
            await asyncio.wait_for(asyncio.gather(*tasks), 120)
        except (OSError, TimeoutError):
            pass
        finally:
            for task in tasks:
                task.cancel()
            dst.close()
            if server_dst:
                server_dst.close()
            await asyncio.gather(*tasks, return_exceptions=True)
            active -= 1

    async def serve():
        # Fixed in both directions: private Unix socket to SSH's loopback TCP
        # forward. No selectors, commands, buffering files or peer input logs.
        servers = []
        try:
            for leaf, port in zip(SOCKETS, RELAY_PORTS):
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
                    listener.bind(str(path / 'upstreams' / leaf))
                    listener.listen(16)
                    servers.append(await asyncio.start_unix_server(lambda a, b, p=port: relay(p, a, b),
                                   sock=listener.dup(), limit=16384, backlog=16))
            await asyncio.gather(*(server.serve_forever() for server in servers))
        finally:
            for server in servers:
                server.close()

    try:
        asyncio.run(asyncio.wait_for(serve(), 1800))
    except TimeoutError:
        pass


def cleanup(path):
    lib = support()
    if not path.exists() and not path.is_symlink():
        need(not discover(path) and port_free(), 'R08_ABSENT_RUN_HAS_RESOURCES')
        return {'removed': [], 'portReleased': True, 'stage': 'absent'}
    with lib.locked_run(path):
        state = load_state(path)
        path_inventory(path, state)
        validate_discovery(path, state)
        socket_dir = path / 'upstreams'
        if state['scheme'] == 'B':
            lib.wait_until(lambda: all(not lib.port_listeners(port) for port in RELAY_PORTS),
                           'R08_RELAY_FORWARD_STILL_ACTIVE', 4)
        else:
            socket_paths = {str(socket_dir / leaf) for leaf in SOCKETS}
            lib.wait_until(lambda: not (socket_paths & unix_listeners()), 'R08_STREAMLOCAL_FORWARD_STILL_ACTIVE', 4)
        nginx_owned = state['owned'].get('nginx')
        excludes = []
        if nginx_owned and inspect('container', nginx_owned, {'running': 'State.Running'})['running']:
            excludes = [f'127.0.0.1:{HOST_PORT}']
        owned_keys = [val for role, identity in state['owned'].items() for val in (identity, name(path, role))]
        foreign_before = external_inventory(owned_keys, excludes)
        formal_before = formal_view()
        removed = purge_stack(path, state)
        if stop_bridge(path, state):
            removed.append('bridge')
        if socket_dir.exists() or socket_dir.is_symlink():
            lib.path_check(socket_dir, 'directory')
            listening = unix_listeners()
            for item in socket_dir.iterdir():
                need(item.name in SOCKETS and str(item) not in listening, 'R08_SOCKET_STILL_ACTIVE_OR_UNKNOWN')
                socket_identity(item, state['uid'], state['gid'])
                item.unlink()
            socket_dir.rmdir()
        bridge_file = path / 'bridge.py'
        if bridge_file.exists():
            lib.path_check(bridge_file, 'file')
            bridge_file.unlink()
        lib.path_check(path / 'state.json', 'file')
        (path / 'state.json').unlink()
        path.rmdir()
        foreign_after = external_inventory()
        need(foreign_before == foreign_after == state['foreign'], 'R08_FOREIGN_RESOURCES_CHANGED')
        need(formal_before == formal_view() == state['formal'], 'R08_FORMAL_CHANGED')
        need(port_free() and not discover(path), 'R08_CLEANUP_NOT_RELEASED')
        return {'removed': removed, 'directoryRemoved': True, 'portReleased': True, 'formalUnchanged': True,
                'foreignUnchanged': True, 'foreignBefore': foreign_before, 'foreignAfter': foreign_after}


def rpc(action, run_id, params):
    need(action in ACTIONS and type(params) is dict, 'R08_RPC_PARAMS')
    path = run_path(run_id)
    if action == 'dump_audit':
        need(not params or (set(params) == {'hostOnly'} and params['hostOnly'] is True), 'R08_RPC_FIELDS')
    if action == 'sync-formal':
        transition = sync_params(params)
    need(sys.platform == 'linux', 'R08_LINUX_ONLY')
    lib = support()
    lib.check_host()
    if action == 'dump_audit':
        return dump_audit(path, host_only=bool(params))
    os.umask(0o077)
    if action not in ('prepare-sockets', 'start', 'sync-formal'):
        need(not params, 'R08_RPC_FIELDS')
    if action == 'preflight':
        return preflight()
    if action == 'prepare-sockets':
        return prepare_sockets(path, run_id, params)
    if action == 'cleanup':
        return cleanup(path)
    with lib.locked_run(path):
        state = load_state(path)
        if action == 'sync-formal':
            return sync_formal(path, state, *transition)
        return {'start': lambda: start_run(path, state, params), 'snapshot': lambda: snapshot(path, state),
                'access-log': lambda: access_log_only(path, state), 'stop': lambda: stop(path, state)}[action]()


def main(argv):
    need(len(argv) == 2 and argv[0] in ACTIONS | {'bridge'}, 'R08_RPC_ACTION')
    if argv[0] == 'bridge':
        bridge_main(argv[1])
        return 0
    lib = support()
    result = lib.encoded({'ok': True, **rpc(*argv, lib.json_input(sys.stdin.buffer))})
    need(len(result) <= 1024 * 1024, 'R08_RPC_OUTPUT_SIZE')
    sys.stdout.buffer.write(result)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except Blocked as exc:
        code = str(exc)
        if not re.fullmatch(r'[A-Z0-9_]{1,64}', code):
            code = 'R08_REMOTE_BLOCKED'
        sys.stdout.write(json.dumps({'ok': False, 'error': code}, separators=(',', ':')))
        sys.exit(2)
    except (OSError, KeyError, ValueError, TypeError, AttributeError, IndexError, OverflowError, subprocess.SubprocessError):
        sys.stdout.write('{"ok":false,"error":"R08_REMOTE_ACTION_FAILED"}')
        sys.exit(2)
