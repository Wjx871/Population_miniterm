"""R07-A3 synthetic upstream, Linux observer, and bounded SSH-side Docker driver.

No application, database, inference service, or camera participates. Upstream
observations stay in RAM. Run the Docker commands only on the approved host.
"""

from contextlib import contextmanager
import hashlib
import http.server
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import signal
import socket
import stat
import subprocess
import sys
import threading
import time


NGINX = 'docker.io/library/nginx@sha256:0616b208d25086f7a903e993626c56193787307fec4423bf7d3ce77194d2b1c5'
PYTHON = 'docker.io/library/python@sha256:807598ca5fc229ee3c3df79960185d05138befcd43ebc337d0a0ac3d19612285'
HOST_PORT = 18443
INGRESS_PORT = 8443
UPSTREAM_PORT = 18081
DOCKER_SOCKET = 'unix:///var/run/docker.sock'
MIB = 1024 * 1024
MAX_BODY = 10 * MIB
MAX_MULTIPART = 3 * MIB
MAX_RPC = 64 * 1024
MAX_OBSERVATIONS = 512
MAX_CONTROL = 2 * MIB
LOG_LIMIT = 256 * 1024
ROOT = Path('/tmp')
RUNTIME = '/run/r07a3/runtime'
LOGS = '/run/r07a3/logs'
TEMP = '/run/r07a3/temp'
CONF = '/etc/r07a3/nginx.conf'
TLS = '/etc/r07a3/tls'
WATCH = '/watch'
CONTROL_DIR = '/run/r07-control'
CONTROL = CONTROL_DIR + '/state.sock'
SCRIPT = '/agent.py'
FORMAL = 'yixun-face-auth-p2-c'
LABEL = 'com.yixun.r07a3'
PHASES = ('nginx', 'primary', 'secondary', 'watcher', 'setup')
MOUNT_STUB_TARGETS = {
    'setup': {WATCH}, 'watcher': {SCRIPT, WATCH, CONTROL_DIR},
    'primary': {SCRIPT, CONTROL_DIR}, 'secondary': {SCRIPT, CONTROL_DIR},
    'nginx': {CONF, TLS + '/server.crt', TLS + '/server.key', TEMP, RUNTIME, LOGS},
}
BUDGET = {'nginx': (1, 256, 64), 'primary': (.5, 128, 64),
          'secondary': (.5, 128, 64), 'watcher': (.25, 64, 32), 'setup': (.25, 64, 32)}
SAFE_METHODS = {'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'}
FAULTS = {'normal', 'disconnect', '502', '503', 'timeout', '301', '302', '307',
          'redirect', 'hold', 'large'}
TRACE = re.compile(r'[0-9a-f]{32}')
CASE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}')
SHA = re.compile(r'[0-9a-f]{64}')
RUN = re.compile(r'[a-f0-9]{16}')
ACCESS_KEYS = {'time', 'method', 'status', 'requestTime', 'traceId', 'upstream',
               'upstreamStatus', 'upstreamTime'}
FACE_ROUTES = {'/api/auth/face/' + x for x in ('challenge', 'login')} | {
    '/api/me/face/' + x for x in ('status', 'reauth', 'enroll', 'template/update', 'revoke')}


class Blocked(Exception):
    pass


class BodyError(Exception):
    pass


def need(test, code):
    if not test:
        raise Blocked(code)


def encoded(value):
    return json.dumps(value, separators=(',', ':'), allow_nan=False).encode('ascii')


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def multipart(raw, content_type):
    """Project bounded ordered metadata only; never include field values or names."""
    match = re.fullmatch(r'multipart/form-data\s*;\s*boundary=(?:"([0-9A-Za-z()+_,.\-/:=?]{1,70})"|([0-9A-Za-z()+_,.\-/:=?]{1,70}))', content_type, re.I)
    invalid = {'valid': False, 'parts': []}
    if not match or len(raw) > MAX_MULTIPART:
        return invalid
    marker = b'--' + (match[1] or match[2]).encode('ascii')
    if not raw.startswith(marker):
        return invalid
    pos, parts, frame_index = len(marker), [], 0
    while True:
        if raw[pos:pos + 2] == b'--':
            return {'valid': True, 'parts': parts} if parts and raw[pos + 2:] in (b'\r\n', b'') else invalid
        if raw[pos:pos + 2] != b'\r\n' or len(parts) == 24:
            return invalid
        end = raw.find(b'\r\n\r\n', pos + 2, pos + 4096)
        if end < 0:
            return invalid
        headers = {}
        for line in bytes(raw[pos + 2:end]).split(b'\r\n'):
            k, sep, v = line.partition(b':')
            if not sep or not re.fullmatch(rb'[A-Za-z-]+', k) or k.lower() in headers:
                return invalid
            headers[k.lower()] = v.strip()
        disposition = headers.get(b'content-disposition', b'')
        match = re.fullmatch(rb'form-data;\s*name="([A-Za-z0-9_\[\].-]{1,64})"(?:;\s*filename="[^"\r\n]{1,128}")?', disposition)
        if not match:
            return invalid
        frame = re.fullmatch(rb'frames?(?:\[[0-9]*\]|[._-]?[0-9]+)?', match[1], re.I) is not None
        start = end + 4
        end = start - 1
        while True:
            end = raw.find(b'\r\n' + marker, end + 1)
            if end < 0:
                return invalid
            pos = end + 2 + len(marker)
            if raw[pos:pos + 2] in (b'--', b'\r\n'):
                break
        field = memoryview(raw)[start:end]
        parts.append({'kind': 'frame' if frame else 'field', 'index': frame_index if frame else None,
                      'bytes': len(field), 'sha256': sha256(field) if frame else None})
        frame_index += int(frame)


def route_projection(path):
    path = path.split('?', 1)[0]
    if path in FACE_ROUTES or path in ('/api/health', '/api/materials', '/api/persons'):
        return path
    if re.fullmatch(r'/api/(?:target/(?:301|302|307)|r07[-a-z]*(?:/[a-z-]+)?)', path):
        return path
    return '/api/*' if path.startswith('/api/') else 'other'


def safe_ip(value):
    try:
        return str(ipaddress.ip_address(value)) if value and len(value) <= 45 else None
    except ValueError:
        return None


class Observations:
    def __init__(self):
        self.rows = []
        self.lock = threading.Lock()
        self.healthy = True

    def add(self, row):
        with self.lock:
            if len(self.rows) >= MAX_OBSERVATIONS:
                self.healthy = False
                return False
            self.rows.append(row.copy())
            return len(self.rows) - 1

    def update(self, index, row):
        with self.lock:
            self.rows[index] = row.copy()

    def snapshot(self):
        with self.lock:
            return {'healthy': self.healthy, 'rows': self.rows.copy()}


class SyntheticHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'R07-A3'
    sys_version = ''

    def log_message(self, *_):
        pass

    def setup(self):
        self.request.settimeout(45)
        super().setup()

    def reply(self, status, content=b'', content_type='application/json', extra=(), large=False):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header('Connection', 'close')
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(4 * MIB if large else len(content)))
        for key, value in extra:
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            if large:
                slab = b'Z' * 65536
                for _ in range(64):
                    self.wfile.write(slab)
            elif content:
                self.wfile.write(content)

    def send_error(self, code, *_args, **_kw):
        # The default Python error page echoes parts of the input request.
        self.reply(code)

    def framing(self):
        lengths = self.headers.get_all('Content-Length', [])
        encodings = self.headers.get_all('Transfer-Encoding', [])
        if encodings:
            if not lengths and len(encodings) == 1 and encodings[0].strip().lower() == 'chunked':
                return 'chunked', None
            return 'invalid', None
        if lengths:
            if len(lengths) == 1 and re.fullmatch(r'[0-9]{1,8}', lengths[0]):
                length = int(lengths[0])
                return ('length', length) if length <= MAX_BODY else ('invalid', None)
            return 'invalid', None
        return 'none', None

    def payload_chunks(self, framing, length):
        def read(n):
            while n:
                # read1 returns the first available data without filling n bytes.
                data = self.rfile.read1(min(n, 16384))
                if not data:
                    raise EOFError
                n -= len(data)
                yield data

        if framing == 'invalid':
            raise BodyError
        if framing == 'length':
            yield from read(length)
        if framing != 'chunked':
            return
        count = 0
        while True:
            line = self.rfile.readline(132)
            if not line:
                raise EOFError
            match = re.fullmatch(rb'([0-9a-fA-F]{1,8})(?:;[\x20-\x7e]{1,100})?\r\n', line)
            if not match:
                raise BodyError
            size = int(match[1], 16)
            if size == 0:
                for _ in range(17):
                    trailer = self.rfile.readline(1024)
                    if trailer == b'\r\n':
                        return
                    if not trailer:
                        raise EOFError
                    if not re.fullmatch(rb'[A-Za-z0-9-]{1,100}:[\t\x20-\x7e]*\r\n', trailer):
                        raise BodyError
                raise BodyError
            count += size
            if count > MAX_BODY:
                raise BodyError
            yield from read(size)
            tail = self.rfile.read(2)
            if len(tail) != 2:
                raise EOFError
            if tail != b'\r\n':
                raise BodyError

    def handle_request(self):
        case_id = self.headers.get('X-R07-Case', '')
        requested_fault = self.headers.get('X-R07-Fault', 'normal')
        if not CASE.fullmatch(case_id) or requested_fault not in FAULTS:
            self.reply(400)
            return
        fault = requested_fault if not self.server.secondary else 'normal'
        trace = self.headers.get('X-Trace-Id', '')
        trace = trace if TRACE.fullmatch(trace) else None
        content_type = self.headers.get('Content-Type', '')
        ct = content_type.split(';', 1)[0].strip().lower()
        ct = ct if ct in ('application/octet-stream', 'multipart/form-data', 'application/json', 'text/plain') else None
        proto = self.headers.get('X-Forwarded-Proto')
        framing, length = self.framing()
        row = dict(caseId=case_id, requestId=trace,
                   method=self.command if self.command in SAFE_METHODS else 'OTHER',
                   route=route_projection(self.path), framing=framing, declaredLength=length,
                   firstSegmentAtNs=None, finishedAtNs=None, complete=False, bytes=0, sha256=None,
                   multipart=None, aborted=False, status=None, fault=fault,
                   headers={'realIp': safe_ip(self.headers.get('X-Real-IP')),
                            'forwardedFor': safe_ip(self.headers.get('X-Forwarded-For')),
                            'forwardedPresent': self.headers.get('Forwarded') is not None,
                            'forwardedProto': proto if proto in ('http', 'https') else None,
                            'traceId': trace, 'contentType': ct,
                            'contentTypeSha256': sha256(content_type.encode('ascii'))
                            if ct and content_type.isascii() and len(content_type) <= 256 else None})
        index = self.server.observations.add(row)
        if index is False:
            self.reply(503)
            return
        digest = hashlib.sha256()
        collect = bytearray() if ct == 'multipart/form-data' else None
        disconnected = False
        try:
            for data in self.payload_chunks(framing, length):
                first = row['firstSegmentAtNs'] is None
                if first:
                    row['firstSegmentAtNs'] = time.monotonic_ns()
                row['bytes'] += len(data)
                digest.update(data)
                if collect is not None:
                    if len(collect) + len(data) > MAX_MULTIPART:
                        collect = None
                    else:
                        collect.extend(data)
                if first:
                    self.server.observations.update(index, row)
            else:
                row['complete'] = True
                if ct == 'multipart/form-data':
                    row['multipart'] = multipart(collect, content_type) if collect is not None else {'valid': False, 'parts': []}
            if fault == 'disconnect':
                disconnected = True
        except (EOFError, OSError):
            row['aborted'] = True
            disconnected = True
        except BodyError:
            row['status'] = 400
        row.update(finishedAtNs=time.monotonic_ns(), sha256=digest.hexdigest(),
                   aborted=row['aborted'] or (disconnected and not row['complete']))
        if disconnected:
            self.server.observations.update(index, row)
            self.close_connection = True
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            return
        if row['status'] is None:
            row['status'] = int(fault) if fault in ('502', '503', '301', '302', '307') else 307 if fault == 'redirect' else 200
        self.server.observations.update(index, row)
        if fault in ('timeout', 'hold') and row['complete']:
            if fault == 'timeout':
                time.sleep(self.server.timeout_seconds)
            else:
                self.server.release.wait(self.server.timeout_seconds)
        status = row['status']
        extra = [('X-Trace-Id', 'upstream-ignored'), ('Cache-Control', 'public,max-age=600'),
                 ('X-Accel-Buffering', 'yes')]
        if status in (301, 302, 307):
            extra += [('Location', 'http://face_backend/api/target/' + str(status)),
                      ('X-Accel-Redirect', '/api/target/' + str(status))]
        if fault == 'large' and status == 200:
            self.reply(status, content_type='application/octet-stream', extra=extra, large=True)
        else:
            self.reply(status, b'{"synthetic":true}', extra=extra)

    def _handle(self):
        try:
            self.handle_request()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _handle


class SyntheticServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, secondary=False, timeout_seconds=13):
        self.observations = Observations()
        self.release = threading.Event()
        self.secondary = secondary
        self.timeout_seconds = timeout_seconds
        self.slots = threading.BoundedSemaphore(8)
        super().__init__(address, SyntheticHandler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            self.observations.healthy = False
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, *_):
        self.observations.healthy = False


def control_listener(snapshot, release=None):
    if not hasattr(socket, 'AF_UNIX'):
        raise Blocked('CONTROL_OS')
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.bind(CONTROL)
    os.chmod(CONTROL, 0o600)
    sock.listen(4)

    def run():
        while True:
            peer, _ = sock.accept()
            with peer:
                peer.settimeout(2)
                try:
                    op = peer.recv(32)
                    if op == b'release' and release is not None:
                        release.set()
                    elif op == b'arm' and release is not None:
                        release.clear()
                    elif op != b'snapshot':
                        continue
                    payload = encoded(snapshot())
                    need(len(payload) <= MAX_CONTROL, 'CONTROL_SIZE')
                    peer.sendall(payload)
                except (OSError, Blocked):
                    pass

    threading.Thread(target=run, daemon=True).start()
    return sock


def control_read(op='snapshot'):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(3)
        sock.connect(CONTROL)
        sock.sendall(op.encode('ascii'))
        with sock.makefile('rb') as stream:
            result = stream.read(MAX_CONTROL + 1)
    need(len(result) <= MAX_CONTROL, 'CONTROL_SIZE')
    return json.loads(result)


class TempSampler:
    """Independent inotify + statvfs sampling, with projection to counts only."""

    EVENT_BITS = {0x100: 'create', 0x20: 'open', 0x2: 'write', 0x8: 'closeWrite',
                  0x200: 'delete', 0x40: 'move', 0x80: 'move', 0x4: 'attrib'}
    AREAS = ('client', 'proxy', 'fastcgi', 'uwsgi', 'scgi')

    def __init__(self, path):
        import ctypes
        self.ctypes = ctypes
        self.libc = ctypes.CDLL(None, use_errno=True)
        self.fd = self.libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        need(self.fd >= 0, 'INOTIFY_INIT')
        self.path = Path(path)
        self.watches = {}
        self.lock = threading.Lock()
        self.state = dict(polls=0, events=dict.fromkeys(self.EVENT_BITS.values(), 0), fileEvents=0,
                          peakFiles=0, finalFiles=0, peakBytes=0, peakFileBytes=0, maxUsedBytes=0,
                          baselineUsedBytes=None, capacityBytes=0, overflow=False, healthy=True,
                          startedAtNs=time.monotonic_ns(), watchedDirectories=0, areas={})
        self.sample()

    def add_watch(self, path):
        mask = sum(self.EVENT_BITS) | 0x400 | 0x800 | 0x1000000 | 0x2000000  # self removal, ONLYDIR, DONT_FOLLOW
        wd = self.libc.inotify_add_watch(self.fd, os.fsencode(path), mask)
        need(wd >= 0, 'INOTIFY_WATCH')
        self.watches[wd] = path

    def sample(self):
        total, allocated, directories = 0, 0, 0
        areas = dict.fromkeys(self.AREAS, 0)
        previous = set(self.watches.values())
        pending = [self.path]
        while pending:
            path = pending.pop()
            if path not in previous:
                try:
                    self.add_watch(path)
                except Blocked:
                    if not path.exists() and path != self.path:
                        continue
                    raise
            directories += 1
            if directories > 128:
                raise Blocked('INOTIFY_DIRECTORY_LIMIT')
            for item in path.iterdir():
                try:
                    meta = item.lstat()
                except FileNotFoundError:
                    continue
                if stat.S_ISDIR(meta.st_mode):
                    pending.append(item)
                else:
                    need(stat.S_ISREG(meta.st_mode), 'TEMP_UNEXPECTED_TYPE')
                    total += 1
                    allocated += meta.st_blocks * 512
                    area = item.relative_to(self.path).parts[0]
                    if area in areas:
                        areas[area] += 1
        vfs = os.statvfs(self.path)
        used = (vfs.f_blocks - vfs.f_bfree) * vfs.f_frsize
        s = self.state
        if s['baselineUsedBytes'] is None:
            s['baselineUsedBytes'] = used
        s.update(polls=s['polls'] + 1, peakFiles=max(total, s['peakFiles']), finalFiles=total,
                 peakBytes=max(used, s['peakBytes']), peakFileBytes=max(allocated, s['peakFileBytes']),
                 maxUsedBytes=max(used, s['maxUsedBytes']), capacityBytes=vfs.f_blocks * vfs.f_frsize,
                 watchedDirectories=directories, areas=areas)

    def drain(self):
        import struct
        while True:
            try:
                data = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            offset = 0
            while offset < len(data):
                wd, mask, _, size = struct.unpack_from('iIII', data, offset)
                offset += 16 + size
                if mask & 0x4000:
                    self.state.update(overflow=True, healthy=False)
                if mask & 0x8000:
                    self.watches.pop(wd, None)
                if mask & 0x40000000 or not size:
                    continue  # directory metadata, not evidence of file writes
                for bit, key in self.EVENT_BITS.items():
                    if mask & bit:
                        self.state['events'][key] += 1
                if mask & sum(self.EVENT_BITS):
                    self.state['fileEvents'] += 1

    def snapshot(self):
        with self.lock:
            return {**self.state, 'events': self.state['events'].copy()}

    def run(self):
        import select
        while True:
            select.select([self.fd], [], [], .015)
            with self.lock:
                try:
                    self.drain()
                    self.sample()
                except (OSError, Blocked, ValueError):
                    self.state['healthy'] = False
            # A file that generates several inotify events in quick succession
            # must not starve the independent statvfs poll or the RPC thread.
            time.sleep(.005)


def external(code, argv, timeout=12, limit=1024 * 1024):
    try:
        result = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
                                env={**os.environ, 'LC_ALL':'C'})
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked(code) from None
    need(result.returncode == 0 and len(result.stdout) <= limit and len(result.stderr) <= LOG_LIMIT, code)
    return result.stdout


def docker(code, *argv, **kw):
    return external(code, ['docker', '--host=' + DOCKER_SOCKET, *argv], **kw)


def inspect_docker(kind, identity, template='{{json .}}'):
    return json.loads(docker('DOCKER_INSPECT_' + kind.upper(), kind, 'inspect', '--format', template, identity))


def format_fields(fields):
    return '{' + ','.join(json.dumps(key) + ':{{json .' + val + '}}' for key, val in fields.items()) + '}'


def check_host():
    import pwd
    account = pwd.getpwnam('azureuser')
    need(sys.platform == 'linux' and socket.gethostname() == 'yixun-face-auth' and
         os.getuid() == os.geteuid() == account.pw_uid != 0 and os.getgid() == account.pw_gid != 0,
         'HOST_IDENTITY')
    need(os.environ.get('DOCKER_HOST') in (None, '', DOCKER_SOCKET) and
         os.environ.get('DOCKER_CONTEXT') in (None, '', 'default') and
         stat.S_ISSOCK(Path('/var/run/docker.sock').stat().st_mode), 'LOCAL_DOCKER_SOCKET')
    return account.pw_uid, account.pw_gid


def port_listeners(port):
    result = external('HOST_LISTENERS', ['ss', '-Hltn', 'sport = :' + str(port)])
    return [line.split()[3] for line in result.decode('ascii').splitlines()]


def listener_receipt():
    result = external('HOST_LISTENER_INVENTORY', ['ss', '-H', '-l', '-t', '-n'])
    endpoints = []
    for line in result.decode('ascii').splitlines():
        fields = line.split()
        need(len(fields) >= 5 and fields[0] == 'LISTEN', 'HOST_LISTENER_INVENTORY_SHAPE')
        endpoints.append(('tcp', fields[3]))
    # Queues and diagnostic process details are irrelevant and may vary; UDP
    # UNCONN sockets include ephemeral host client probes (Tailscale/DNS/NTP).
    # The digest proves parity of all TCP listening endpoints without exporting
    # their interface addresses or associated commands.
    return {'count':len(endpoints), 'sha256':sha256(encoded(sorted(endpoints)))}


def daemon_file_config():
    path = Path('/etc/docker/daemon.json')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {'present':False}
    with os.fdopen(fd, 'rb') as file:
        meta = os.fstat(file.fileno())
        need(stat.S_ISREG(meta.st_mode) and meta.st_uid == 0 and not meta.st_mode & 0o022, 'DOCKER_DAEMON_FILE_OWNERSHIP')
        raw = file.read(MAX_RPC + 1)
    need(len(raw) <= MAX_RPC, 'DOCKER_DAEMON_FILE_SIZE')
    return daemon_projection(raw)


def daemon_projection(raw):
    config = json.loads(raw)
    need(isinstance(config, dict), 'DOCKER_DAEMON_FILE_SHAPE')
    result = {'present':True}
    if 'log-driver' in config:
        value = config['log-driver']
        need(isinstance(value, str) and re.fullmatch(r'[a-z0-9-]{1,32}', value), 'DOCKER_DAEMON_LOG_DRIVER')
        result['logDriver'] = value
    if 'live-restore' in config:
        need(type(config['live-restore']) is bool, 'DOCKER_DAEMON_LIVE_RESTORE')
        result['liveRestore'] = config['live-restore']
    opts = config.get('log-opts', {})
    need(isinstance(opts, dict), 'DOCKER_DAEMON_LOG_OPTIONS')
    selected = {'max-size':r'(?:-1|[1-9]\d{0,9}[kKmMgG]?[bB]?)', 'max-file':r'[1-9]\d{0,3}',
                'compress':r'(?:true|false)'}
    result['logOptions'] = {}
    for key, pattern in selected.items():
        if key in opts:
            need(isinstance(opts[key], str) and re.fullmatch(pattern, opts[key]), 'DOCKER_DAEMON_LOG_OPTION')
            result['logOptions'][key] = opts[key]
    result['otherLogOptionCount'] = len(set(opts) - set(selected))
    return result


def formal_state():
    obj = inspect_docker('container', FORMAL, format_fields({'id': 'Id', 'status': 'State.Status',
                         'pid': 'State.Pid', 'started': 'State.StartedAt', 'restarts': 'RestartCount'}))
    need(SHA.fullmatch(obj['id']) and obj['status'] in ('exited', 'created') and obj['pid'] == 0 and
         not port_listeners(8870) and not port_listeners(8879), 'FORMAL_SERVICE_STATE')
    return obj


def inventory(owned):
    selections = {
        'containers': ('container', ('ls', '-a', '--no-trunc'), '{{.ID}}|{{.Names}}|{{.State}}'),
        'networks': ('network', ('ls', '--no-trunc'), '{{.ID}}|{{.Name}}|{{.Driver}}'),
        'volumes': ('volume', ('ls',), '{{.Name}}|{{.Driver}}'),
    }
    result = {}
    for key, (kind, args, fmt) in selections.items():
        lines = docker('DOCKER_INVENTORY', kind, *args, '--format', fmt).decode('utf-8').splitlines()
        result[key] = sorted(x for x in lines if x.partition('|')[0] not in owned and
                             x.split('|', 2)[1] not in owned)
        need(len(result[key]) <= 256, 'DOCKER_INVENTORY_LIMIT')
    result['images'] = image_list()
    result['listeners'] = listener_receipt()
    return result


def image_identity(ref):
    obj = inspect_docker('image', ref, format_fields({'id':'Id', 'digests':'RepoDigests',
                         'os':'Os', 'architecture':'Architecture'}))
    repo_digest = ref.split('/')[2]
    aliases = {ref, repo_digest, 'library/' + repo_digest}
    need(obj['os'] == 'linux' and obj['architecture'] == 'amd64' and
         re.fullmatch(r'sha256:[0-9a-f]{64}', obj['id']) and set(obj['digests'] or []).intersection(aliases), 'IMAGE_PIN')
    return {'reference': ref, **obj}


def image_cached(ref):
    images = docker('IMAGE_CACHE_LIST', 'image', 'ls', '--digests', '--no-trunc', '--format', '{{.Digest}}').decode('ascii').splitlines()
    return ref.split('@', 1)[1] in images


def image_list():
    data = docker('IMAGE_INVENTORY', 'image', 'ls', '-a', '--digests', '--no-trunc', '--format',
                  '{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Digest}}').decode('ascii').splitlines()
    need(len(data) <= 256 and all(len(line) <= 512 and re.fullmatch(
        r'sha256:[0-9a-f]{64}\|[A-Za-z0-9.:/_@<>-]{1,256}\|[A-Za-z0-9._<>-]{1,128}\|(?:sha256:[0-9a-f]{64}|<none>)', line)
        for line in data), 'IMAGE_INVENTORY_SHAPE')
    return sorted(data)


def preflight():
    uid, gid = check_host()
    need(len(Path('/proc/swaps').read_text('ascii').splitlines()) == 1 and
         not external('HOST_SWAPON', ['swapon', '--show', '--noheadings']).strip(), 'HOST_SWAP')
    need(os.uname().machine == 'x86_64', 'HOST_ARCH')
    os_release = Path('/etc/os-release').read_text('ascii')
    need(re.search(r'^ID=ubuntu$', os_release, re.M) and Path('/sys/fs/cgroup/cgroup.controllers').is_file(), 'HOST_OS_CGROUP')
    meminfo = Path('/proc/meminfo').read_text('ascii')
    mem = re.search(r'^MemAvailable:\s*(\d+) kB$', meminfo, re.M)
    need(mem and int(mem[1]) >= 1536 * 1024, 'HOST_MEMORY_HEADROOM')
    free_lines = external('HOST_FREE', ['free', '-b']).decode('ascii').splitlines()
    available = [line.split() for line in free_lines if line.startswith('Mem:')]
    need(len(available) == 1 and len(available[0]) == 7 and int(available[0][-1]) >= 1536 * MIB, 'HOST_FREE_HEADROOM')
    fields = format_fields({'root':'DockerRootDir','os':'OSType','arch':'Architecture', 'version':'ServerVersion',
                            'cgroupDriver':'CgroupDriver','cgroupVersion':'CgroupVersion','security':'SecurityOptions',
                            'storageDriver':'Driver','logDriver':'LoggingDriver'})
    daemon = json.loads(docker('DOCKER_DAEMON_INFO', 'info', '--format', fields))
    need(daemon['os'] == 'linux' and daemon['arch'] == 'x86_64' and daemon['cgroupVersion'] == '2' and
         any(o.startswith('name=seccomp') for o in daemon['security']), 'DOCKER_DAEMON_CONSTRAINTS')
    docker_dir = Path(daemon.pop('root'))
    need(docker_dir.is_absolute() and docker_dir.is_dir(), 'DOCKER_ROOT')
    free = min(os.statvfs(p).f_bavail * os.statvfs(p).f_frsize for p in (ROOT, docker_dir))
    need(free >= 4 * 1024 * MIB, 'HOST_DISK_HEADROOM')
    swap = dict(re.findall(r'^(SwapTotal|SwapFree):\s*(\d+) kB$', meminfo, re.M))
    swap_lines = [line.split()[1:] for line in free_lines if line.startswith('Swap:')]
    need(swap == {'SwapTotal':'0','SwapFree':'0'} and swap_lines == [['0','0','0']], 'HOST_SWAP_ACCOUNTING')
    daemon['fileConfig'] = daemon_file_config()
    formal = formal_state()
    need(not port_listeners(HOST_PORT) and not try_connect(HOST_PORT), 'HOST_INGRESS_PORT_BUSY')
    python = image_identity(PYTHON)
    return {'host':'yixun-face-auth', 'uid':uid, 'gid':gid, 'arch':'amd64', 'memAvailableBytes': int(mem[1]) * 1024,
            'freeAvailableBytes':int(available[0][-1]), 'diskAvailableBytes':free, 'swapEnabled':False,
            'swap':{'procTotalBytes':0,'procFreeBytes':0,'freeTotalBytes':0,'freeUsedBytes':0,'freeAvailableBytes':0},
            'formal':formal, 'portFree':True, 'foreign':inventory(set()), 'docker':daemon, 'pythonImage':python,
            'nginxImageCached': image_cached(NGINX)}


def tmpfs(size, uid, gid, mode='0700'):
    return f'rw,noexec,nosuid,nodev,size={size}m,mode={mode},uid={uid},gid={gid}'


def new_file(path, data, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, 'wb') as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def read_file(path, max_bytes):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        meta = os.fstat(file.fileno())
        need(stat.S_ISREG(meta.st_mode) and meta.st_uid == os.getuid() and meta.st_nlink == 1 and
             stat.S_IMODE(meta.st_mode) == 0o600, 'RUN_FILE_OWNERSHIP')
        data = file.read(max_bytes + 1)
    need(len(data) <= max_bytes, 'RUN_FILE_BOUND')
    return data


def path_check(path, kind):
    meta = path.lstat()
    expected = 0o700 if kind == 'directory' else 0o400 if kind == 'key' else 0o600
    need((stat.S_ISDIR(meta.st_mode) if kind == 'directory' else stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1) and
         meta.st_uid == os.getuid() and meta.st_gid == os.getgid() and stat.S_IMODE(meta.st_mode) == expected,
         'RUN_PATH_OWNERSHIP')
    return meta


@contextmanager
def locked_run(path, create=False):
    import fcntl
    need(path.parent == ROOT and ROOT.resolve(strict=True) == ROOT, 'RUN_DIRECTORY_PATH')
    if create:
        path.mkdir(mode=0o700)
    path_check(path, 'directory')
    # Lock the directory inode itself so there is no independent lock file to
    # replace. Recheck identity after acquiring a potentially contended lock.
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        deadline = time.monotonic() + 45
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                need(time.monotonic() < deadline, 'RUN_LOCK_TIMEOUT')
                time.sleep(.1)
        current, owned = path_check(path, 'directory'), os.fstat(fd)
        need((current.st_dev, current.st_ino) == (owned.st_dev, owned.st_ino), 'RUN_DIR_REPLACED')
        yield
    finally:
        os.close(fd)


def save_state(path, data):
    pending = path / 'state.new'
    new_file(pending, encoded(data))
    pending.replace(path / 'state.json')


def load_state(path):
    state = json.loads(read_file(path / 'state.json', MAX_RPC))
    need(state.get('runId') == path.name.removeprefix('yixun-r07a3-') and SHA.fullmatch(state.get('nonce', '')) and
         isinstance(state.get('owned'), dict) and set(state['owned']) <= {*PHASES, 'network', 'volume'}, 'RUN_STATE')
    return state


def labels(state, role):
    return {LABEL + '.managed': 'true', LABEL + '.run': state['runId'],
            LABEL + '.nonce': state['nonce'], LABEL + '.role': role}


def label_args(state, role):
    return [a for k, v in labels(state, role).items() for a in ('--label', k + '=' + v)]


def resource_name(path, role):
    return path.name + '-' + role


def kind_for(role):
    return role if role in ('network', 'volume') else 'container'


def resources_matching(path):
    """Only name/label matches; their full identity is checked before mutation."""
    result = {}
    for kind, fmt in (('container', '{{.ID}}|{{.Names}}'), ('network', '{{.ID}}|{{.Name}}'), ('volume', '{{.Name}}|{{.Name}}')):
        args = ('-a', '--no-trunc') if kind == 'container' else ('--no-trunc',) if kind == 'network' else ()
        lines = docker('DOCKER_DISCOVERY', kind, 'ls', *args, '--format', fmt).decode('utf-8').splitlines()
        tagged = docker('DOCKER_LABEL_DISCOVERY', kind, 'ls', *args, '--filter',
                        f'label={LABEL}.run={path.name.removeprefix("yixun-r07a3-")}', '--format', fmt).decode('utf-8').splitlines()
        for line in set(lines).union(tagged):
            identity, name = line.split('|', 1)
            if name.startswith(path.name + '-') or line in tagged:
                result[(kind, name)] = identity
    return result


def check_ownership(path, state, role, identity):
    kind, name = kind_for(role), resource_name(path, role)
    fields = {'id':'Name' if role == 'volume' else 'Id', 'name':'Name',
              'labels':'Config.Labels' if kind == 'container' else 'Labels'}
    obj = inspect_docker(kind, identity, format_fields(fields))
    need(identity == obj['id'] and obj['name'] == ('/' if kind == 'container' else '') + name and
         isinstance(obj['labels'], dict) and all(obj['labels'].get(k) == v for k, v in labels(state, role).items()), 'DOCKER_OWNERSHIP')
    return identity


def create_owned(path, state, role, command):
    need(state['owned'].get(role) is None and role not in state['owned'], 'DOCKER_CREATE_DUPLICATE')
    state['owned'][role] = None  # Intent precedes the daemon mutation.
    save_state(path, state)
    identity = docker('DOCKER_CREATE_' + role.upper(), *command).decode('ascii').strip()
    need(identity == resource_name(path, role) if role == 'volume' else SHA.fullmatch(identity), 'DOCKER_CREATED_IDENTITY')
    check_ownership(path, state, role, identity)
    state['owned'][role] = identity
    save_state(path, state)
    return identity


def bind_file(path, target):
    return f'type=bind,src={path},dst={target},readonly'


def container_args(path, state, role, network):
    uid, gid = state['uid'], state['gid']
    cpu, memory, pids = BUDGET[role]
    return ['container', 'create', '--pull=never', '--name', resource_name(path, role), '--platform=linux/amd64',
            *label_args(state, role), '--network', network, '--user', f'{uid}:{gid}',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
            '--cpus', str(cpu), '--memory', f'{memory}m', '--memory-swap', f'{memory}m',
            '--pids-limit', str(pids), '--restart=no', '--log-driver=json-file',
            '--log-opt=max-size=256k', '--log-opt=max-file=2', '--log-opt=compress=true', '--no-healthcheck']


def start_container(path, state, role, command):
    identity = create_owned(path, state, role, command)
    need(docker('DOCKER_START_' + role.upper(), 'container', 'start', identity).strip() == identity.encode(),
         'DOCKER_START_RECEIPT')
    return identity


def wait_until(check, code, timeout=8):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            result = check()
            if result:
                return result
        except (Blocked, OSError):
            pass
        time.sleep(.1)
    raise Blocked(code)


def control_in(identity, op='snapshot'):
    return json.loads(docker('CONTAINER_CONTROL', 'exec', identity, 'python3', '-B', SCRIPT, 'read-control', op,
                             timeout=6, limit=MAX_CONTROL))


def source_bytes():
    content = globals().get('AGENT_SOURCE')
    if content is None:
        content = Path(__file__).read_bytes()
    need(isinstance(content, bytes) and 1024 < len(content) <= 128 * 1024, 'AGENT_SOURCE')
    return content


def start_params(params):
    keys = {'hostPort','config','certPem','keyPem','dual','primaryDown'}
    need(set(params) == keys and type(params['dual']) is type(params['primaryDown']) is bool and
         params['hostPort'] == HOST_PORT and (not params['primaryDown'] or params['dual']), 'START_PARAMS')
    config, cert, key = (params[k] for k in ('config', 'certPem', 'keyPem'))
    need(all(isinstance(v, str) and v.isascii() and '\x00' not in v and 0 < len(v) <= size for v, size in
             ((config, 32 * 1024), (cert, 8 * 1024), (key, 8 * 1024))), 'START_MATERIAL_BOUNDS')
    need(re.fullmatch(r'-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?', cert) and
         re.fullmatch(r'-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----\r?\n?', key),
         'START_TLS_FORMAT')
    # These guards complement exact render checks on the caller. In particular
    # no include/extension can redirect a test container to operational assets.
    active = '\n'.join(line.split('#', 1)[0] for line in config.splitlines())
    need(not re.search(r'\b(?:include|load_module|user|env|resolver|lua_[a-z_]+|perl)\s', active) and
         re.findall(r'\blisten\s+([^;]+);', active) == [f'0.0.0.0:{INGRESS_PORT} ssl'] and
         re.findall(r'\bssl_certificate\s+([^;]+);', active) == [TLS + '/server.crt'] and
         re.findall(r'\bssl_certificate_key\s+([^;]+);', active) == [TLS + '/server.key'] and
         re.findall(r'\bproxy_pass\s+([^;]+);', active) and
         all(re.fullmatch(r'http://face_backend(?:/api/[a-z/]+)?', x) for x in re.findall(r'\bproxy_pass\s+([^;]+);', active)),
         'START_CONFIG_SHAPE')
    expected = [f'r07a3-u1:{18082 if params["primaryDown"] else UPSTREAM_PORT} max_fails=0']
    if params['dual']:
        expected.append(f'r07a3-u2:{UPSTREAM_PORT} max_fails=0 backup')
    need(re.findall(r'\bserver\s+([^;{}]+);', active) == expected, 'START_UPSTREAMS')
    wc = re.findall(r'\bworker_processes\s+(\d+);', active)
    need(wc in (['1'], ['2']), 'START_WORKERS')
    return config.encode('ascii'), cert.encode('ascii'), key.encode('ascii'), int(wc[0])


def try_connect(port):
    try:
        with socket.create_connection(('127.0.0.1', port), .5):
            return True
    except OSError:
        return False


def nginx_container_args(path, state, network, volume):
    mounts = []
    for name, target in (('nginx.conf', CONF), ('server.crt', TLS + '/server.crt'), ('server.key', TLS + '/server.key')):
        mounts += ['--mount', bind_file(path / name, target)]
    mounts += ['--mount', f'type=volume,src={volume},dst={TEMP},volume-nocopy']
    for target, size in ((RUNTIME, 4), (LOGS, 8)):
        mounts += ['--tmpfs', target + ':' + tmpfs(size, state['uid'], state['gid'])]
    return [*container_args(path, state, 'nginx', network),
            '--publish', f'127.0.0.1:{HOST_PORT}:{INGRESS_PORT}/tcp', *mounts, '--entrypoint', '/usr/sbin/nginx',
            NGINX, '-e', LOGS + '/error.log', '-c', CONF, '-g', 'daemon off;']


def allowed_mount_stub_diff(targets):
    """Containerd may create an exact mount stub and its parent directories."""
    return {'A ' + target for target in targets} | {
        kind + ' ' + str(parent) for target in targets for parent in PurePosixPath(target).parents
        if parent != PurePosixPath('/') for kind in ('A', 'C')
    }


def checked_container_diff(identity, role, code='CONTAINER_WRITABLE_LAYER_CHANGED'):
    diff = sorted(docker(code, 'container', 'diff', identity, limit=LOG_LIMIT).decode('utf-8').splitlines())
    need(set(diff) <= allowed_mount_stub_diff(MOUNT_STUB_TARGETS[role]), code)
    return diff


def runtime_container_diff(identity, state, role):
    diff = checked_container_diff(identity, role)
    baseline = state.get('baselineDiff')
    need(isinstance(baseline, dict) and diff == baseline.get(role), 'CONTAINER_WRITABLE_LAYER_CHANGED')
    return diff


def start_run(path, run_id, params):
    config, cert, key, workers = start_params(params)
    source = source_bytes()
    with locked_run(path, create=True):
        uid, gid = check_host()
        state = dict(runId=run_id, nonce=secrets.token_hex(32), uid=uid, gid=gid,
                     formal=None, foreign=None, images=None, dual=params['dual'],
                     primaryDown=params['primaryDown'], workers=workers, owned={}, baselineDiff={},
                     stage='starting', removing=None)
        save_state(path, state)
        host = preflight()
        images = {'nginx': image_identity(NGINX), 'python': host['pythonImage']}
        # Recheck readiness after taking the run lock; do not mutate another
        # service if its port or name acquired a competing owner meanwhile.
        need(not resources_matching(path) and not port_listeners(HOST_PORT) and not try_connect(HOST_PORT),
             'START_RESOURCE_RACE')
        state.update(formal=host['formal'], foreign=host['foreign'], images=images)
        save_state(path, state)
        for name, data in (('nginx.conf', config), ('server.crt', cert), ('server.key', key), ('agent.py', source)):
            new_file(path / name, data, 0o400 if name == 'server.key' else 0o600)
        network, volume = resource_name(path, 'network'), resource_name(path, 'volume')
        uid, gid = state['uid'], state['gid']
        net_id = create_owned(path, state, 'network', ['network', 'create', '--driver', 'bridge',
                              *label_args(state, 'network'), network])
        create_owned(path, state, 'volume', ['volume', 'create', '--driver', 'local', *label_args(state, 'volume'),
                     '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', f'o={tmpfs(16, uid, gid)}', volume])
        # Keep one mount alive from directory creation through watcher startup.
        # Docker unmounts a local tmpfs volume when its last container stops.
        # This nonroot setup has no other mounts/network and never holds data.
        prepare = ('import os,signal,time;signal.signal(signal.SIGTERM,lambda *_:os._exit(0));'
                   '[os.mkdir("/watch/"+p,0o700) for p in ("client","proxy","fastcgi","uwsgi","scgi")];'
                   'time.sleep(120)')
        setup = start_container(path, state, 'setup', [*container_args(path, state, 'setup', 'none'),
                    '--mount', f'type=volume,src={volume},dst={WATCH},volume-nocopy',
                    '--entrypoint', 'python3', PYTHON, '-B', '-c', prepare])
        wait_until(lambda: docker('SETUP_DIRS', 'exec', setup, 'python3', '-B', '-c',
                   'import os;assert os.listdir("/watch") and sorted(os.listdir("/watch")) == '
                   '["client","fastcgi","proxy","scgi","uwsgi"];print("ready")').strip() == b'ready', 'SETUP_NOT_READY')
        watcher = start_container(path, state, 'watcher', [*container_args(path, state, 'watcher', 'none'),
                  '--mount', bind_file(path / 'agent.py', SCRIPT), '--tmpfs', CONTROL_DIR + ':' + tmpfs(1, uid, gid),
                  '--mount', f'type=volume,src={volume},dst={WATCH},readonly,volume-nocopy',
                  '--entrypoint', 'python3', PYTHON, '-B', SCRIPT, 'watcher'])
        before = wait_until(lambda: control_in(watcher), 'WATCHER_START')
        need(before['healthy'] and not before['overflow'] and before['capacityBytes'] == 16 * MIB and
             before['watchedDirectories'] == 6 and before['peakFiles'] == before['fileEvents'] == 0, 'WATCHER_BASELINE')
        checked_container_diff(setup, 'setup', 'SETUP_WRITABLE_LAYER')
        state['baselineDiff']['watcher'] = checked_container_diff(watcher, 'watcher')
        retire(path, state, 'setup', setup)
        for role, alias in [('primary','r07a3-u1')] + ([('secondary','r07a3-u2')] if params['dual'] else []):
            upstream = start_container(path, state, role, [*container_args(path, state, role, network),
                         '--network-alias', alias, '--mount', bind_file(path / 'agent.py', SCRIPT),
                         '--tmpfs', CONTROL_DIR + ':' + tmpfs(1, uid, gid), '--entrypoint', 'python3', PYTHON,
                         '-B', SCRIPT, 'upstream', role])
            ready = wait_until(lambda: control_in(upstream), 'UPSTREAM_START')
            need(ready == {'healthy': True, 'rows': []}, 'UPSTREAM_BASELINE')
            state['baselineDiff'][role] = checked_container_diff(upstream, role)
        nginx = start_container(path, state, 'nginx', nginx_container_args(path, state, network, volume))
        wait_until(lambda: try_connect(HOST_PORT), 'INGRESS_START')
        state['baselineDiff']['nginx'] = checked_container_diff(nginx, 'nginx')
        sampler = wait_until(lambda: (s if s['watchedDirectories'] >= 6 else None)
                             if (s := control_in(watcher)) else None, 'WATCHER_DIRECTORIES')
        need(sampler['healthy'] and sampler['fileEvents'] == 0, 'WATCHER_STARTUP_FILE_EVENTS')
        need(formal_state() == state['formal'], 'FORMAL_STATE_CHANGED')
        need(all(listener == f'127.0.0.1:{HOST_PORT}' for listener in port_listeners(HOST_PORT)), 'INGRESS_HOST_BINDING')
        state['stage'] = 'running'
        save_state(path, state)
        return {'started': True, 'hostPort': HOST_PORT, 'network': net_id, 'owned': state['owned'],
                'watcherBaseline': before, 'nginx': nginx, 'images': images}


def mount_data(identity, targets):
    mountinfo = docker('MOUNTINFO', 'exec', identity, '/bin/cat', '/proc/self/mountinfo').decode('utf-8')
    result = {}
    for line in mountinfo.splitlines():
        left, right = (p.split() for p in line.split(' - ', 1))
        path, options = left[4], left[5].split(',')
        if path not in targets:
            continue
        filesystem = right[0]
        need(path not in result, 'MOUNT_DUPLICATE')
        # Mount points and names are fixed constants; only numeric stat data
        # is retained. Coreutils stat is available in the two pinned images.
        mode, uid, gid = map(int, docker('MOUNT_MODE', 'exec', identity, 'stat', '-c', '%a %u %g', path).split())
        frag, blocks = map(int, docker('MOUNT_SIZE', 'exec', identity, 'stat', '-f', '-c', '%S %b', path).split())
        result[path] = {'fsType':filesystem, 'options':options, 'superOptions':right[2].split(','),
                        'capacityBytes':frag * blocks, 'mode':format(int(str(mode), 8), '04o'), 'uid':uid, 'gid':gid}
    need(set(result) == set(targets), 'MOUNT_TARGETS')
    return result


def cgroup_data(identity):
    base = '/sys/fs/cgroup/'
    paths = ('memory.max','memory.swap.max','cpu.max','pids.max','memory.current','memory.peak',
             'memory.swap.current','memory.events')
    raw = docker('CONTAINER_CGROUPS', 'exec', identity, '/bin/cat', *(base + x for x in paths)).decode('ascii').splitlines()
    need(len(raw) >= 12 and re.fullmatch(r'\d+ \d+', raw[2]) and
         all(re.fullmatch(r'\d+', raw[i]) for i in (0, 1, 3, 4, 5, 6)) and
         all(re.fullmatch(r'[a-z_]+ \d+', line) for line in raw[7:]), 'CONTAINER_CGROUP_SHAPE')
    counters = dict(line.split() for line in raw[7:])
    need(len(counters) == len(raw) - 7 and 'oom_kill' in counters, 'CONTAINER_CGROUP_SHAPE')
    return {'memoryMax':int(raw[0]), 'memorySwapMax':int(raw[1]), 'cpuMax':raw[2], 'pidsMax':int(raw[3]),
            'memoryCurrent':int(raw[4]), 'memoryPeak':int(raw[5]), 'memorySwapCurrent':int(raw[6]),
            'oomKills':int(counters['oom_kill'])}


def erofs_probe(identity, targets):
    # Effective non-root process attempts one scoped path. A success would
    # itself be a failed RO check and leave a visible Docker diff entry.
    probe = '''LC_ALL=C; export LC_ALL; umask 077
for target do
    if [ ! -d "$target" ]; then printf 'MISSING\n'; continue; fi
    if e=$( ( : > "$target/.r07a3-ro-probe" ) 2>&1 ); then printf 'RW\n'
    elif case "$e" in *"Read-only file system"*) true;; *) false;; esac; then printf 'EROFS\n'
    else printf 'OTHER\n'; fi
done'''
    data = docker('CONTAINER_RO_PROBE', 'exec', identity, '/bin/sh', '-c', probe, 'probe', *targets).decode('ascii').splitlines()
    need(len(data) == len(targets), 'CONTAINER_RO_PROBE_SHAPE')
    return dict(zip(targets, data))


def log_safe(raw):
    return not re.search(rb'(Authorization|Cookie|X-Face-Internal-Token|Content-Disposition)\s*:|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|-----BEGIN|BEGIN (?:RSA |EC )?PRIVATE KEY', raw, re.I)


def valid_upstream_peer(peer):
    if peer == 'face_backend':
        return True
    address = re.fullmatch(r'(?:([0-9.]+)|\[([0-9a-fA-F:.]+)\]):([1-9][0-9]{0,4})', peer)
    if not address or int(address[3]) > 65535:
        return False
    try:
        return ipaddress.ip_address(address[1] or address[2]).version == (4 if address[1] else 6)
    except ValueError:
        return False


def valid_upstream_log(upstream, status, timing):
    if not all(isinstance(value, str) for value in (upstream, status, timing)):
        return False
    if upstream in ('', '-'):
        return status in ('', '-') and timing in ('', '-')
    peers, statuses, times = (value.split(', ') for value in (upstream, status or '-', timing or '-'))
    return (len(peers) == len(statuses) == len(times) and all(map(valid_upstream_peer, peers)) and
            all(re.fullmatch(r'-|[1-5][0-9]{2}', value) for value in statuses) and
            all(re.fullmatch(r'-|[0-9]+\.[0-9]{3}', value) for value in times))


def access_text(identity):
    raw = docker('ACCESS_LOG_READ', 'exec', identity, '/bin/cat', LOGS + '/access.log', limit=LOG_LIMIT)
    need(log_safe(raw) and (not raw or raw.endswith(b'\n')), 'ACCESS_LOG_UNSAFE')
    text = raw.decode('ascii')
    for row in text.splitlines():
        def strict_pairs(pairs):
            obj = dict(pairs)
            need(len(obj) == len(pairs), 'ACCESS_LOG_DUPLICATE')
            return obj
        obj = json.loads(row, object_pairs_hook=strict_pairs)
        need(isinstance(obj, dict) and set(obj) == ACCESS_KEYS and
             TRACE.fullmatch(obj['traceId']) and obj['method'] in SAFE_METHODS | {'OTHER'} and
             type(obj['status']) is int and 100 <= obj['status'] <= 599 and
             re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d', obj['time']) and
             type(obj['requestTime']) in (int, float) and 0 <= obj['requestTime'] <= 180 and
             valid_upstream_log(obj['upstream'], obj['upstreamStatus'], obj['upstreamTime']), 'ACCESS_LOG_SCHEMA')
    return text


def quiet_log(identity, kind):
    if kind == 'daemon':
        try:
            proc = subprocess.run(['docker', '--host=' + DOCKER_SOCKET, 'logs', identity],
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=8)
        except (OSError, subprocess.TimeoutExpired):
            raise Blocked('CONTAINER_DAEMON_LOG') from None
        need(not proc.returncode and len(proc.stdout) + len(proc.stderr) <= 4 * LOG_LIMIT, 'CONTAINER_DAEMON_LOG')
        raw = proc.stdout + proc.stderr
    else:
        raw = docker('ERROR_LOG_READ', 'exec', identity, '/bin/cat', LOGS + '/error.log', limit=LOG_LIMIT)
    need(not raw, 'CONTAINER_UNEXPECTED_' + kind.upper() + '_LOG')
    return ''


CONTAINER_FIELDS = {
    'id':'Id','name':'Name','image':'Image','configuredImage':'Config.Image','user':'Config.User',
    'pid':'State.Pid','status':'State.Status','oom':'State.OOMKilled','restarts':'RestartCount',
    'readOnlyRootfs':'HostConfig.ReadonlyRootfs','privileged':'HostConfig.Privileged','capDrop':'HostConfig.CapDrop',
    'capAdd':'HostConfig.CapAdd','securityOpt':'HostConfig.SecurityOpt','memory':'HostConfig.Memory',
    'memorySwap':'HostConfig.MemorySwap','nanoCpus':'HostConfig.NanoCpus','pidsLimit':'HostConfig.PidsLimit',
    'restartPolicy':'HostConfig.RestartPolicy.Name','networkMode':'HostConfig.NetworkMode','ports':'HostConfig.PortBindings',
    'declaredTmpfs':'HostConfig.Tmpfs','declaredMounts':'Mounts','logSettings':'HostConfig.LogConfig',
    'networks':'NetworkSettings.Networks',
}


def container_runtime(path, state, role):
    identity = check_ownership(path, state, role, state['owned'][role])
    obj = inspect_docker('container', identity, format_fields(CONTAINER_FIELDS))
    cpu, memory, pids = BUDGET[role]
    uid, gid = state['uid'], state['gid']
    target_image = state['images']['nginx' if role == 'nginx' else 'python']
    network = 'none' if role == 'watcher' else resource_name(path, 'network')
    ports = {f'{INGRESS_PORT}/tcp': [{'HostIp':'127.0.0.1','HostPort':str(HOST_PORT)}]} if role == 'nginx' else None
    need(obj['id'] == identity and obj['name'] == '/' + resource_name(path, role) and obj['status'] == 'running' and
         obj['pid'] > 0 and not obj['oom'] and obj['restarts'] == 0 and obj['image'] == target_image['id'] and
         obj['configuredImage'] == target_image['reference'] and obj['user'] == f'{uid}:{gid}' and obj['readOnlyRootfs'] and
         not obj['privileged'] and obj['capDrop'] == ['ALL'] and not obj['capAdd'] and
         obj['securityOpt'] == ['no-new-privileges:true'] and obj['memory'] == obj['memorySwap'] == memory * MIB and
         obj['pidsLimit'] == pids and obj['nanoCpus'] == int(cpu * 1e9) and obj['restartPolicy'] in ('no', '') and
         obj['networkMode'] == network and list(obj['networks']) == [network] and
         (obj['ports'] == ports if ports else not obj['ports']) and
         obj['logSettings'] == {'Type':'json-file','Config':{'max-size':'256k','max-file':'2','compress':'true'}},
         'CONTAINER_ATTESTATION')
    net = obj['networks'][network]
    obj['address'] = safe_ip(net['IPAddress']) if role != 'watcher' else None
    need(role == 'watcher' or obj['address'], 'CONTAINER_PRIVATE_ADDRESS')
    obj.pop('networks')

    expected = ({TEMP: ('volume', resource_name(path, 'volume'), True),
                 CONF: ('bind', str(path / 'nginx.conf'), False),
                 TLS + '/server.crt': ('bind', str(path / 'server.crt'), False),
                 TLS + '/server.key': ('bind', str(path / 'server.key'), False)} if role == 'nginx' else
                {SCRIPT: ('bind', str(path / 'agent.py'), False)})
    if role == 'watcher':
        expected[WATCH] = ('volume', resource_name(path, 'volume'), False)
    declared = {m['Destination']:(m['Type'], m.get('Name') if m['Type'] == 'volume' else m['Source'], m['RW'])
                for m in obj.pop('declaredMounts') if m['Type'] != 'tmpfs'}
    need(declared == expected, 'CONTAINER_DECLARED_MOUNTS')
    tmp_targets = {TEMP:16, RUNTIME:4, LOGS:8} if role == 'nginx' else {CONTROL_DIR:1}
    if role == 'watcher':
        tmp_targets[WATCH] = 16
    mounts = mount_data(identity, {'/', *expected, *tmp_targets})
    for target, size in tmp_targets.items():
        mount = mounts[target]
        options = set(mount['options'])
        need(mount['fsType'] == 'tmpfs' and mount['capacityBytes'] == size * MIB and
             ('ro' if target == WATCH else 'rw') in options and
             {'noexec','nosuid','nodev'} <= (options | set(mount['superOptions'])) and
             mount['mode'] == '0700' and mount['uid'] == uid and mount['gid'] == gid,
             'CONTAINER_TMPFS_ATTESTATION')
    need('ro' in mounts['/']['options'] and all('ro' in mounts[k]['options'] for k, spec in expected.items() if not spec[2]),
         'CONTAINER_READ_ONLY_MOUNTS')
    cgroups = cgroup_data(identity)
    quota, period = map(int, cgroups['cpuMax'].split())
    need(cgroups['memoryMax'] == memory * MIB and cgroups['memorySwapMax'] == 0 and
         quota == period * cpu and cgroups['pidsMax'] == pids and cgroups['oomKills'] == cgroups['memorySwapCurrent'] == 0 and
         0 < cgroups['memoryCurrent'] <= cgroups['memoryPeak'] <= cgroups['memoryMax'], 'CONTAINER_CGROUP_ATTESTATION')
    diff = runtime_container_diff(identity, state, role)
    ro = erofs_probe(identity, ('/', '/tmp', '/etc/nginx', '/var/cache/nginx') if role == 'nginx' else ('/', '/tmp'))
    obj.update(mounts=mounts, cgroups=cgroups, diff=diff, mountpointStubDiffEntries=diff, runtimeWritableLayerDelta=0,
               erofs=set(ro.values()) == {'EROFS'}, roProbes=ro,
               daemonLog=quiet_log(identity, 'daemon'))
    need(obj['erofs'], 'CONTAINER_EROFS')
    if role == 'nginx':
        process = docker('NGINX_PROCESSES', 'top', identity, '-eo', 'pid,comm,args').decode('utf-8').splitlines()[1:]
        workers = sum('nginx: worker process' in line for line in process)
        need(len(process) == workers + 1 and workers == state['workers'], 'NGINX_WORKER_COUNT')
        version = docker('NGINX_VERSION', 'exec', identity, '/bin/sh', '-c', 'nginx -V 2>&1').decode('utf-8')
        release = re.search(r'nginx version: nginx/([0-9.]+)', version)
        ssl = re.search(r'built with OpenSSL ([0-9.]+)', version)
        need(release and ssl, 'NGINX_VERSION_OUTPUT')
        obj.update(workers=workers, version=release[1], openssl=ssl[1],
                   accessLog=access_text(identity), errorLog=quiet_log(identity, 'error'))
    return obj


def snapshot_run(path, state, full):
    need(state['stage'] == 'running' and not state['removing'], 'SNAPSHOT_RUN_STAGE')
    observations = {'primary': [], 'secondary': []}
    for role in observations:
        if role in state['owned']:
            data = control_in(check_ownership(path, state, role, state['owned'][role]))
            need(data['healthy'] and len(data['rows']) <= MAX_OBSERVATIONS, 'UPSTREAM_OBSERVATION_OVERFLOW')
            observations[role] = data['rows']
    watcher = check_ownership(path, state, 'watcher', state['owned']['watcher'])
    sampler = control_in(watcher)
    need(sampler['healthy'] and not sampler['overflow'], 'WATCHER_NOT_HEALTHY')
    result = {'observations':observations, 'sampler':sampler}
    if full:
        result['runtime'] = {role: container_runtime(path, state, role) if role in state['owned'] else None
                             for role in ('nginx', 'primary', 'secondary', 'watcher')}
        result['temp'] = {'areas':sampler['areas'], 'finalFiles':sampler['finalFiles']}
        need(formal_state() == state['formal'], 'FORMAL_STATE_CHANGED')
    return result


def stop_container(path, state, role, identity):
    check_ownership(path, state, role, identity)
    view_fields = format_fields({'status':'State.Status', 'pid':'State.Pid'})
    view = inspect_docker('container', identity, view_fields)
    need(view['status'] in ('running', 'exited', 'created'), 'CONTAINER_STOP_STATE')
    if view['status'] == 'running':
        need(docker('CONTAINER_STOP', 'container', 'stop', '--timeout', '4', identity).strip() == identity.encode(),
             'CONTAINER_STOP_RECEIPT')
        check_ownership(path, state, role, identity)
        wait_until(lambda: inspect_docker('container', identity, view_fields) == {'status':'exited','pid':0},
                   'CONTAINER_STOP_VERIFY', timeout=3)
    elif view['pid'] != 0:
        wait_until(lambda: inspect_docker('container', identity, view_fields) == {'status':view['status'],'pid':0},
                   'CONTAINER_STOP_VERIFY', timeout=3)


def retire(path, state, role, identity):
    check_ownership(path, state, role, identity)
    kind = kind_for(role)
    state['removing'] = role
    save_state(path, state)
    if kind == 'container':
        stop_container(path, state, role, identity)
    elif kind == 'network':
        attachments = inspect_docker('network', identity, '{{json .Containers}}')
        need(not attachments, 'NETWORK_HAS_ATTACHMENTS')
    docker('DOCKER_REMOVE_' + role.upper(), kind, 'rm', identity)
    need((kind, resource_name(path, role)) not in resources_matching(path), 'DOCKER_REMOVE_VERIFY')
    del state['owned'][role]
    state['removing'] = None
    save_state(path, state)


def cleanup_run(path):
    removed = {'containers':[], 'network':False, 'volume':False, 'directory':False}
    if not path.exists() and not path.is_symlink():
        need(not resources_matching(path), 'RUN_STATE_MISSING_WITH_RESOURCES')
        released = not port_listeners(HOST_PORT) and not try_connect(HOST_PORT)
        need(released, 'INGRESS_PORT_NOT_RELEASED')
        return {'removed':removed, 'foreignBefore':None, 'foreignAfter':None, 'foreignUnchanged':True,
                'portReleased':True, 'stage':'absent'}
    with locked_run(path):
        state = load_state(path)
        allowed = {'state.json','state.new','nginx.conf','server.crt','server.key','agent.py'}
        for leaf in path.iterdir():
            need(leaf.name in allowed, 'RUN_UNKNOWN_FILE')
            path_check(leaf, 'key' if leaf.name == 'server.key' else 'file')
        # A pending atomic receipt indicates interruption before commit. Keep
        # it for inspection rather than making an ownership guess.
        need(not (path / 'state.new').exists(), 'RUN_STATE_WRITE_PENDING')
        matches = resources_matching(path)
        known = {(kind_for(role), resource_name(path, role)) for role in state['owned']}
        need(set(matches) <= known, 'FOREIGN_RUN_RESOURCE')
        # Validate every current resource before deleting any of them.
        for role, recorded in list(state['owned'].items()):
            observed = matches.get((kind_for(role), resource_name(path, role)))
            if not observed:
                need(state['removing'] == role, 'DOCKER_IDENTITY_INDETERMINATE')
                del state['owned'][role]
                state['removing'] = None
                save_state(path, state)
            else:
                need(recorded in (None, observed), 'DOCKER_IDENTITY_CHANGED')
                state['owned'][role] = check_ownership(path, state, role, observed)
        for role in (*PHASES, 'network', 'volume'):
            identity = state['owned'].get(role)
            if identity is not None:
                retire(path, state, role, identity)
                if role in PHASES:
                    removed['containers'].append(role)
                else:
                    removed[role] = True
        need(not resources_matching(path), 'RUN_RESOURCES_REMAIN')
        for name in sorted(allowed - {'state.new', 'state.json'}):
            leaf = path / name
            if leaf.exists():
                path_check(leaf, 'key' if name == 'server.key' else 'file')
                leaf.unlink()
        path_check(path / 'state.json', 'file')
        (path / 'state.json').unlink()
        path.rmdir()
        removed['directory'] = True
        foreign = inventory(set())
        unchanged = (state['foreign'] is None or foreign == state['foreign']) and (
            state['formal'] is None or formal_state() == state['formal'])
        released = not port_listeners(HOST_PORT) and not try_connect(HOST_PORT)
        need(unchanged, 'FOREIGN_RESOURCE_CHANGED')
        need(released, 'INGRESS_PORT_NOT_RELEASED')
        return {'removed':removed, 'foreignBefore':state['foreign'], 'foreignAfter':foreign,
                'foreignUnchanged':unchanged, 'portReleased':released}


def rpc(action, run_id, params):
    need(RUN.fullmatch(run_id) and isinstance(params, dict), 'RPC_PARAMS')
    check_host()
    path = ROOT / ('yixun-r07a3-' + run_id)
    if action == 'preflight' and not params:
        return preflight()
    if action == 'pull' and not params:
        host = preflight()
        # Python must already be cached. Pull only the authorized nginx pin,
        # and only when the exact image is absent from the daemon inventory.
        if not host['nginxImageCached']:
            docker('APPROVED_NGINX_IMAGE_PULL', 'image', 'pull', '--platform=linux/amd64', NGINX, timeout=140)
        nginx = image_identity(NGINX)
        before = set(host['foreign']['images'])
        current = inventory(set())
        after = set(current['images'])
        need(all(current[k] == v for k, v in host['foreign'].items() if k != 'images') and before <= after and
             all(line.partition('|')[0] == nginx['id'] for line in after - before), 'PULL_FOREIGN_RESOURCE_CHANGED')
        return {'images': [nginx, host['pythonImage']], 'nginxPulled':not host['nginxImageCached'],
                'imageInventoryBefore':sorted(before), 'imageInventoryAfter':sorted(after)}
    if action == 'start':
        return start_run(path, run_id, params)
    if action == 'cleanup' and not params:
        return cleanup_run(path)
    with locked_run(path):
        state = load_state(path)
        if action == 'snapshot' and set(params) <= {'full'} and type(params.get('full', True)) is bool:
            return snapshot_run(path, state, params.get('full', True))
        if action == 'stop' and not params:
            data = snapshot_run(path, state, True)
            stop_container(path, state, 'nginx', state['owned']['nginx'])
            state['stage'] = 'stopped'
            save_state(path, state)
            return {**data, 'stopped':True}
        if action == 'control' and set(params) == {'op'} and params['op'] in ('release','arm'):
            need(state['stage'] == 'running', 'CONTROL_RUN_STAGE')
            identity = check_ownership(path, state, 'primary', state['owned']['primary'])
            return {'control': params['op'], 'healthy': control_in(identity, params['op'])['healthy']}
    raise Blocked('RPC_ACTION')


def json_input(stream):
    data = stream.read(MAX_RPC + 1)
    need(0 < len(data) <= MAX_RPC, 'RPC_INPUT_SIZE')

    def strict_pairs(pairs):
        result = dict(pairs)
        need(len(result) == len(pairs), 'RPC_DUPLICATE_KEY')
        return result

    return json.loads(data, object_pairs_hook=strict_pairs)


def main(argv):
    if argv == ['watcher']:
        signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
        watcher = TempSampler(WATCH)
        control_listener(watcher.snapshot)
        watcher.run()
        return 0
    if len(argv) == 2 and argv[0] == 'upstream' and argv[1] in ('primary','secondary'):
        signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
        with SyntheticServer(('0.0.0.0', UPSTREAM_PORT), secondary=argv[1] == 'secondary') as server:
            control_listener(server.observations.snapshot, server.release)
            server.serve_forever()
        return 0
    if len(argv) == 2 and argv[0] == 'read-control' and argv[1] in ('snapshot','release','arm'):
        sys.stdout.buffer.write(encoded(control_read(argv[1])))
        return 0
    need(len(argv) == 2 and argv[0] in ('preflight','pull','start','snapshot','stop','cleanup','control'), 'RPC_ACTION')
    answer = encoded({'ok':True, **rpc(*argv, json_input(sys.stdin.buffer))})
    need(len(answer) <= 2 * MAX_CONTROL, 'RPC_OUTPUT_SIZE')
    sys.stdout.buffer.write(answer)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except Blocked as exc:
        sys.stdout.buffer.write(encoded({'ok':False, 'error':str(exc)}))
        sys.exit(2)
    except (OSError, KeyError, ValueError, TypeError, AttributeError):
        # Never echo sensitive stdin, file contents, or Docker diagnostics.
        sys.stdout.buffer.write(encoded({'ok':False,'error':'AGENT_OPERATION_FAILED'}))
        sys.exit(2)
