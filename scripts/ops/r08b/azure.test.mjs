import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createAzureContainerController, proveAzureTunnel, readAzureDumpLimits } from '../r07a/real-azure.mjs';

const id = 'a'.repeat(64);
const image = 'sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d';
const baseline = '0001-01-01T00:00:00Z';
const first = '2026-12-08T10:11:12.123456789Z';
const second = '2026-12-08T10:12:12.987654321Z';
const audit = { diff: 0, tmpEntries: 0, logLines: 5, logHits: 0 };
const ok = (started, rest = {}) => ({ id, started, ...rest });
const after = (started) => ok(started, { assets: 5, portReleased: true });
const actual = (state, started, fields = {}) => ok(started, { image, state, restartCount: 0, pid: state === 'running' ? 888 : 0, ...fields });
const unavailable = 'UNAVAILABLE';
const declaredZero = { state: 'ZERO', soft: '0', hard: '0' };
const nullDevice = { type: 'CHARACTER', major: 1, minor: 3, isChar1_3: true };
const unknownDevice = { type: unavailable, major: unavailable, minor: unavailable, isChar1_3: unavailable };
const dump = { pid: 888, coreSoft: '0', coreHard: '0', dumpable: unavailable, corePattern: 'FILE_ABSOLUTE', suidDumpable: 0,
  declaredCoreLimit: declaredZero, corePatternRaw: '/dev/null', corePatternIsDevNull: true, coreUsesPid: 0,
  hostDevNull: nullDevice, processDevNull: nullDevice };

function scenario(sequence, { proveFailure, onAssert, onRemote } = {}) {
  const original = Object.freeze({ pid: 4128 });
  let tunnel = original;
  const calls = [];
  const events = [];
  let assertionCount = 0;
  const controller = createAzureContainerController({ id, started: baseline, record: (...event) => events.push(event),
    getTunnel: () => tunnel,
    assertTunnel: async (handle) => {
      calls.push(['listener', handle?.pid]);
      assert.equal(handle, tunnel);
      assert.ok(handle);
      return onAssert?.(++assertionCount, handle) ?? handle.pid;
    },
    proveTunnel: async (handle) => {
      calls.push(['probes', handle?.pid]);
      assert.equal(handle, original);
      if (proveFailure) throw proveFailure;
      return 1;
    },
    remote: async (phase, identity, started) => {
      calls.push([phase, started]);
      assert.equal(identity, id);
      const expected = sequence.shift();
      assert.deepEqual([phase, started], expected?.slice(0, 2), 'unexpected remote call');
      onRemote?.(phase, controller.snapshot());
      if (expected[2] instanceof Error) throw expected[2];
      return expected[2];
    } });
  return { controller, calls, events, swapTunnel: () => { tunnel = { pid: original.pid }; },
    done: () => assert.deepEqual(sequence, []) };
}

test('stop retains the original 18870 listener; repeated stop is idempotent; restart proves the same tunnel', async () => {
  const fake = scenario([
    ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)],
    ['start', first, ok(second)], ['running', second, ok(second, { assets: 5 })],
    ['audit', second, audit], ['stop', second, ok(second)], ['after', second, after(second)],
  ]);
  const c = fake.controller;
  await c.startInitial();
  await assert.rejects(c.restartContainer(), /AZURE_CONTAINER_NOT_EXITED/u);
  const stopped = await c.stopContainer();
  assert.deepEqual(stopped, { state: 'exited', started: first, tunnelPid: 4128, localPort: 18870, port8870Free: true });
  assert.deepEqual(await c.stopContainer(), stopped);
  const restarted = await c.restartContainer();
  assert.deepEqual(restarted, { state: 'running', started: second, tunnelPid: 4128, localPort: 18870,
    probes: [401, 404, 200, 200], readOnlyProbeTransportRetries: 1 });
  assert.deepEqual(fake.calls.map(([phase]) => phase), ['start', 'listener', 'audit', 'stop', 'after', 'listener',
    'listener', 'listener', 'listener', 'start', 'running', 'probes', 'listener']);
  await c.cleanup();
  assert.deepEqual(c.snapshot(), { state: 'exited', started: second });
  assert.deepEqual(fake.events.at(-1), ['azure-restored', { state: 'exited', sameContainer: true, assetCount: 5, port8870Free: true }]);
  fake.done();
});

test('restart rejects replacement of the original tunnel even if the PID is reused', async () => {
  const fake = scenario([['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)],
    ['after', first, after(first)], ['after', first, after(first)]]);
  await fake.controller.startInitial();
  await fake.controller.stopContainer();
  fake.swapTunnel();
  await assert.rejects(fake.controller.restartContainer(), /AZURE_TUNNEL_CHANGED/u);
  await fake.controller.cleanup();
  fake.done();
});

test('stop rejects changed listener ownership and cleanup still proves the exited container', async () => {
  const fake = scenario([['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)],
    ['after', first, after(first)], ['after', first, after(first)]], { onAssert: (count, owner) => count === 2 ? 7777 : owner.pid });
  await fake.controller.startInitial();
  await assert.rejects(fake.controller.stopContainer(), /AZURE_TUNNEL_CHANGED/u);
  await fake.controller.cleanup();
  fake.done();
});

test('probe failure preserves the latest accepted StartedAt for running cleanup', async () => {
  const failure = new Error('fixture readiness failed');
  const fake = scenario([
    ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)],
    ['start', first, ok(second)], ['running', second, ok(second, { assets: 5 })],
    ['audit', second, audit], ['stop', second, ok(second)], ['after', second, after(second)],
  ], { proveFailure: failure, onRemote: (phase, state) => {
    if (phase === 'running') assert.deepEqual(state, { state: 'running', started: second });
  } });
  await fake.controller.startInitial();
  await fake.controller.stopContainer();
  await assert.rejects(fake.controller.restartContainer(), (error) => error === failure);
  assert.deepEqual(fake.controller.snapshot(), { state: 'running', started: second });
  await fake.controller.cleanup();
  fake.done();
});

test('lost start is uncertain; cleanup reconciles an owned running container and uses the latest start', async () => {
  const failure = new Error('fixture lost start receipt');
  const fake = scenario([['start', baseline, failure], ['reconcile', baseline, actual('running', first)],
    ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)]]);
  await assert.rejects(fake.controller.startInitial(), (error) => error === failure);
  assert.deepEqual(fake.controller.snapshot(), { state: 'uncertain', started: baseline });
  await assert.rejects(fake.controller.stopContainer(), /AZURE_CONTAINER_UNCERTAIN/u);
  await assert.rejects(fake.controller.restartContainer(), /AZURE_CONTAINER_UNCERTAIN/u);
  await fake.controller.cleanup();
  assert.deepEqual(fake.controller.snapshot(), { state: 'exited', started: first });
  fake.done();
});

test('malformed restart receipt is uncertain; cleanup accepts a proven exited container without stopping', async () => {
  const fake = scenario([
    ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)],
    ['start', first, ok('2026-02-31T10:12:12Z')], ['reconcile', first, actual('exited', second)], ['after', second, after(second)],
  ]);
  await fake.controller.startInitial();
  await fake.controller.stopContainer();
  await assert.rejects(fake.controller.restartContainer(), /AZURE_START_RECEIPT/u);
  assert.deepEqual(fake.controller.snapshot(), { state: 'uncertain', started: first });
  await fake.controller.cleanup();
  assert.deepEqual(fake.controller.snapshot(), { state: 'exited', started: second });
  fake.done();
});

for (const [name, phase, receipt, expected] of [
  ['lost stop', 'stop', new Error('fixture lost stop receipt'), /fixture lost stop receipt/u],
  ['malformed stop', 'stop', ok(baseline), /AZURE_STOP_RECEIPT/u],
  ['malformed after', 'after', ok(first, { assets: 5 }), /AZURE_AFTER_RECEIPT/u],
]) {
  test(`${name} stays uncertain until cleanup reconciles actual ownership`, async () => {
    const fake = scenario([
      ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, phase === 'stop' ? receipt : ok(first)],
      ['after', first, phase === 'after' ? receipt : after(first)],
      ['reconcile', first, actual('exited', first)], ['after', first, after(first)],
    ]);
    await fake.controller.startInitial();
    await assert.rejects(fake.controller.stopContainer(), expected);
    assert.equal(fake.controller.snapshot().state, 'uncertain');
    await assert.rejects(fake.controller.restartContainer(), /AZURE_CONTAINER_UNCERTAIN/u);
    await fake.controller.cleanup();
    assert.equal(fake.controller.snapshot().state, 'exited');
    fake.done();
  });
}

for (const changed of [{ id: 'b'.repeat(64) }, { image: 'sha256:' + 'c'.repeat(64) }, { restartCount: 1 },
  { pid: 0 }, { started: 'bad' }, { state: 'dead' }]) {
  test(`cleanup refuses ownership drift (${Object.keys(changed)[0]}) and still performs after check`, async () => {
    const fake = scenario([['start', baseline, new Error('fixture lost start receipt')],
      ['reconcile', baseline, actual('running', first, changed)], ['after', baseline, new Error('fixture after failed')]]);
    await assert.rejects(fake.controller.startInitial(), /fixture lost start receipt/u);
    await assert.rejects(fake.controller.cleanup(), /AZURE_RECONCILE_RECEIPT/u);
    assert.equal(fake.controller.snapshot().state, 'uncertain');
    fake.done();
  });
}

test('cleanup attempts stop and after even when audit fails, retaining the first failure', async () => {
  const failure = new Error('fixture audit failed');
  const fake = scenario([['start', baseline, ok(first)], ['audit', first, failure],
    ['stop', first, new Error('fixture stop failed')], ['after', first, new Error('fixture after failed')]]);
  await fake.controller.startInitial();
  await assert.rejects(fake.controller.cleanup(), (error) => error === failure);
  assert.equal(fake.controller.snapshot().state, 'uncertain');
  fake.done();
});

test('dump limits are available only while running and return selected typed summaries only', async () => {
  const valid = { ...dump, coreHard: 'unlimited', corePattern: 'PIPE_SYSTEMD_COREDUMP', corePatternIsDevNull: false,
    corePatternRaw: '|/usr/lib/systemd/systemd-coredump %P', suidDumpable: 2 };
  const receipt = (started, overrides = {}) => ok(started, { image, ...valid, ...overrides });
  const fake = scenario([['start', baseline, ok(first)], ['dump-limits', first, receipt(first, { raw: 'ignored' })],
    ['dump-limits', first, receipt(baseline)], ['dump-limits', first, receipt(first, { coreSoft: 0 })],
    ['dump-limits', first, receipt(first, { corePattern: '|/unreviewed/host/command' })]]);
  await assert.rejects(fake.controller.readDumpLimits(), /AZURE_DUMP_NOT_RUNNING/u);
  await fake.controller.startInitial();
  const expected = { ...valid, effectiveCoreLimitZero: false };
  delete expected.corePatternRaw;
  assert.deepEqual(await fake.controller.readDumpLimits(), expected);
  for (let i = 0; i < 3; i++) await assert.rejects(fake.controller.readDumpLimits(), /AZURE_DUMP_RECEIPT/u);
  fake.done();
});

const repo = 'C:\\fixture\\repo';
const peer = 'azureuser@100.105.79.96';
const ssh = 'C:\\fixture\\OpenSSH\\ssh.exe';
const sshOptions = ['-F', 'none', '-i', 'C:\\fixture\\.ssh\\yixun_azure_ed25519', '-o', 'Port=22', '-o', 'BatchMode=yes',
  '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'HostKeyAlias=20.247.49.90',
  '-o', 'UserKnownHostsFile=~/.ssh/known_hosts', '-o', 'GlobalKnownHostsFile=none', '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=10',
  '-o', 'ConnectionAttempts=1'];
const sshConnection = { Address: '100.105.79.96', Target: peer, Ssh: ssh, Options: sshOptions };
const dumpReply = (fields = {}) => ({ code: 0, output: JSON.stringify({ ok: true, id, image, started: first, ...dump, ...fields }) });

function dumpTransport({ connection = sshConnection, run = () => dumpReply() } = {}) {
  const calls = [];
  const events = [];
  const probe = (identity = { id, started: first }) => readAzureDumpLimits(repo, identity, (...event) => events.push(event), {
    runPowerShell: async (source, cwd) => {
      assert.equal(source, "$c = & 'C:\\fixture\\repo\\scripts\\windows\\get-walker-azure-ssh.ps1' -UserName 'azureuser'; $c | ConvertTo-Json -Compress -Depth 4");
      assert.equal(cwd, repo);
      calls.push('pin');
      return { code: 0, output: JSON.stringify(connection) };
    },
    runCommand: async (executable, args, { cwd, input, timeout }) => {
      calls.push('ssh');
      assert.equal(executable, ssh);
      assert.deepEqual(args, [...sshOptions, '-T', peer, `python3 -I -B - dump-limits ${id} ${first}`]);
      assert.equal(cwd, repo);
      assert.equal(timeout, 40_000);
      assert.match(input, /HostConfig\.Ulimits/u);
      assert.doesNotMatch(input, /DOCKER_START|DOCKER_STOP|DOCKER_LOGS|TOKEN_FILE_OPEN|ASSET_OPEN/u);
      return run(input);
    },
  });
  return { probe, calls, events };
}

test('standalone dump uses exactly one pinned SSH query with no lifecycle, secret or tunnel operation', async () => {
  const fake = dumpTransport({ run: () => dumpReply({ token: 'fixture-extra', stage: 'fixture-extra' }) });
  assert.deepEqual(await fake.probe(), { id, image, started: first, ...dump, effectiveCoreLimitZero: true });
  assert.deepEqual(fake.calls, ['pin', 'ssh']);
  assert.deepEqual(fake.events, [['azure-ssh', { target: '100.105.79.96:22', strictEd25519: true, publicFallback: false }]]);
});

test('standalone dump rejects malformed input and a foreign route or added SSH forwarding before connecting', async () => {
  const input = dumpTransport();
  for (const identity of [{ id: id.slice(1), started: first }, { id: `${id}\n`, started: first }, { id, started: '' },
    { id, started: '2026-02-31T10:12:12Z' }, { id, started: `${first} ; unexpected` }]) {
    await assert.rejects(input.probe(identity), /AZURE_COMMAND_INPUT/u);
  }
  assert.deepEqual(input.calls, []);
  for (const connection of [{ ...sshConnection, Address: '20.247.49.90', Target: 'azureuser@20.247.49.90' },
    { ...sshConnection, Target: 'fixture-invalid@100.105.79.96' }, { ...sshConnection, Ssh: 'ssh.exe' },
    { ...sshConnection, Options: [...sshOptions, '-R', 'random-forward'] },
    { ...sshConnection, Options: sshOptions.map((option) => option === 'StrictHostKeyChecking=yes' ? 'StrictHostKeyChecking=no' : option) }]) {
    const fake = dumpTransport({ connection });
    await assert.rejects(fake.probe(), /AZURE_SSH_PIN/u);
    assert.deepEqual(fake.calls, ['pin']);
  }
});

test('standalone dump rejects a foreign identity or an inconsistent security receipt', async () => {
  for (const fields of [{ id: 'b'.repeat(64) }, { image: 'sha256:' + 'c'.repeat(64) }, { started: first.replace('789Z', '788Z') },
    { corePatternRaw: '/dev/null ' }, { coreUsesPid: '0' }, { processDevNull: { ...nullDevice, minor: 5 } },
    { declaredCoreLimit: { ...declaredZero, soft: '1' } }, { dumpable: true }]) {
    const fake = dumpTransport({ run: () => dumpReply(fields) });
    await assert.rejects(fake.probe(), /AZURE_DUMP_RECEIPT/u);
    assert.deepEqual(fake.calls, ['pin', 'ssh']);
  }
  const invalid = dumpTransport({ run: () => ({ code: 0, output: 'unexpected fixture output' }) });
  await assert.rejects(invalid.probe(), /AZURE_DUMP_LIMITS_SSH_OR_RECEIPT/u);
});

// Exercise the shipped Python text with simulated Docker, proc, and stat calls only.
const pythonFixture = String.raw`
import io
import json
from pathlib import PurePosixPath
import stat
import sys
from types import SimpleNamespace as Obj

source, identity, started, fixed_image, options = json.load(sys.stdin)
entry = '\noutput(read_only, *sys.argv[1:])'
assert source.endswith(entry + '\n')
pwd = Obj(getpwnam=lambda name: Obj(pw_uid=1000, pw_gid=1000) if name == 'azureuser' else None)
sys.modules['pwd'] = pwd
scope = {}
exec(source.removesuffix(entry + '\n'), scope)
events = []
data = dict(id=identity, image=fixed_image, started=started, name='/yixun-face-auth-p2-c', status='running', pid=888,
    cmd=['uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '8870', '--workers', '1', '--no-access-log'],
    user='10001:10001', oom=False, restart_count=0, ulimits=options.get('ulimits', [dict(Name='core', Soft=0, Hard=0)]))
inspects = [data | options.get('before', {}), data | options.get('after', {})]
uvicorn = ['/opt/venv/bin/python', '/opt/venv/bin/uvicorn', *data['cmd'][1:]]
cmdlines = [options.get('cmdline', uvicorn), options.get('cmdline_after', uvicorn)]

def run(args, capture_output, timeout, env):
    assert capture_output and timeout == 20
    if args == ('hostname', '-s'):
        assert env is None
        events.append('hostname')
        return Obj(stdout=b'yixun-face-auth\n', returncode=0)
    if args[0] == 'docker':
        assert args[1] == '--host=unix:///var/run/docker.sock' and env == {'PATH': 'fixture-path'}
    if args[2:5] == ('container', 'inspect', '--format'):
        assert args[6:] == ('yixun-face-auth-p2-c',) and '{{json .HostConfig.Ulimits}}' in args[5]
        events.append('container-inspect')
        return Obj(stdout=json.dumps(inspects.pop(0)).encode(), returncode=0)
    if args[2:] == ('image', 'inspect', '--format', '{{.Id}}', fixed_image):
        events.append('image-inspect')
        return Obj(stdout=options.get('image_result', fixed_image).encode(), returncode=0)
    assert args == ('ss', '-Hltn', 'sport = :8870') and env is None, args
    events.append('listener')
    return Obj(stdout=b'LISTEN 0 1024 127.0.0.1:8870 0.0.0.0:*\n', returncode=0)

class Paths(PurePosixPath):
    def resolve(self, strict):
        assert strict and self.as_posix() in ('/opt/yixun/face-auth/deploy/p2-c', '/opt/yixun/face-auth/models')
        return self

    def read_bytes(self):
        assert self.as_posix() == '/proc/sys/kernel/core_pattern'
        events.append('core-pattern')
        return options.get('pattern', '/dev/null\n').encode('ascii')

    def read_text(self, encoding):
        assert encoding == 'ascii'
        if self.as_posix() == '/proc/sys/fs/suid_dumpable':
            events.append('suid')
            return '0\n'
        assert self.as_posix() == '/proc/sys/kernel/core_uses_pid'
        events.append('core-uses-pid')
        uses_pid = options.get('uses_pid', '0\n')
        if uses_pid is None:
            raise PermissionError()
        return uses_pid

def open_fd(path, flags, dir_fd=None):
    allowed = {('/proc/888', 3, None): 10, ('limits', 1, 10): 11, ('status', 1, 10): 12,
               ('root', 6, 10): 13, ('dev', 7, 13): 14, ('cmdline', 1, 10): 15}
    events.append(['open', path, flags, dir_fd])
    if path == 'root' and options.get('root_denied'):
        raise PermissionError()
    return allowed[(path, flags, dir_fd)]

def fdopen(fd, mode='r', encoding=None):
    if fd == 15:
        assert mode == 'rb' and encoding is None
        return io.BytesIO(('\0'.join(cmdlines.pop(0)) + '\0').encode('ascii'))
    assert encoding == 'ascii'
    if fd == 11:
        return io.StringIO('Max core file size  ' + options.get('limits', '0 0') + '  bytes\n')
    assert fd == 12
    return io.StringIO('Pid: 888\n' + options.get('status', 'CoreDumping: 0\n'))

def device(path, dir_fd, follow_symlinks):
    assert not follow_symlinks and (path, dir_fd) in (('/dev/null', None), ('null', 14))
    events.append(['stat', path, dir_fd])
    mode, major, minor = options.get('process_device' if dir_fd else 'host_device', ['S_IFCHR', 1, 3])
    return Obj(st_mode=getattr(stat, mode), st_rdev=(major, minor))

scope.update(Path=Paths, DEPLOY=Paths('/opt/yixun/face-auth/deploy/p2-c'), MODELS=Paths('/opt/yixun/face-auth/models'),
    subprocess=Obj(run=run), os=Obj(O_RDONLY=0, O_NOFOLLOW=1, O_DIRECTORY=2, O_PATH=4,
    environ={'PATH': 'fixture-path', 'DOCKER_HOST': 'fixture-foreign', 'DOCKER_CONTEXT': 'fixture-foreign'},
    getuid=lambda:1000, getgid=lambda:1000, open=open_fd, close=lambda fd:events.append(['close', fd]),
    fdopen=fdopen, stat=device, major=lambda rdev:rdev[0], minor=lambda rdev:rdev[1]))
sys.argv = ['fixture', options.get('phase', 'dump-limits'), identity, options.get('expected_started', started)]
try:
    exec(entry, scope)
finally:
    print(json.dumps(events), file=sys.stderr)
`;

function pythonDump(options = {}) {
  let events;
  const fake = dumpTransport({ run: (input) => {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-c', pythonFixture], {
      input: JSON.stringify([input, id, first, image, options]), encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    events = JSON.parse(result.stderr);
    return { code: result.status, output: result.stdout };
  } });
  return { probe: fake.probe, calls: () => events };
}

test('Python audit reads actual Docker and PID limits and resolves null in the pinned PID root', async () => {
  const fake = pythonDump();
  assert.deepEqual(await fake.probe(), { id, image, started: first, ...dump, effectiveCoreLimitZero: true });
  assert.deepEqual(fake.calls(), ['hostname', 'container-inspect', 'image-inspect', 'listener',
    ['open', '/proc/888', 3, null], ['open', 'cmdline', 1, 10], ['open', 'limits', 1, 10], ['open', 'status', 1, 10],
    ['open', 'root', 6, 10], ['open', 'dev', 7, 13], ['stat', 'null', 14], ['close', 14], ['close', 13],
    ['open', 'cmdline', 1, 10], ['close', 10], 'core-pattern', 'suid', 'core-uses-pid', ['stat', '/dev/null', null], 'container-inspect']);
});

test('Python audit keeps Docker and process failures distinct with raw host policy and device evidence', async () => {
  const missing = { state: 'NOT_FOUND', soft: unavailable, hard: unavailable };
  const malformed = { ...missing, state: 'MALFORMED' };
  for (const [options, expected] of [
    [{ ulimits: null }, { declaredCoreLimit: missing, effectiveCoreLimitZero: false }],
    [{ ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }, { Name: 'core', Soft: 0, Hard: 0 }] },
      { declaredCoreLimit: malformed, effectiveCoreLimitZero: unavailable }],
    [{ ulimits: [{ Name: 'core', Soft: false, Hard: 0 }] }, { declaredCoreLimit: malformed, effectiveCoreLimitZero: unavailable }],
    [{ ulimits: [{ Name: 'core', Soft: -1, Hard: -1 }] },
      { declaredCoreLimit: { state: 'NONZERO', soft: '-1', hard: '-1' }, effectiveCoreLimitZero: false }],
    [{ limits: '0 unlimited', uses_pid: '1\n', pattern: '/dev/null \n', status: 'Dumpable: 1\nCoreDumping: 0\n' },
      { coreHard: 'unlimited', dumpable: 1, coreUsesPid: 1, corePatternRaw: '/dev/null ', corePatternIsDevNull: false, effectiveCoreLimitZero: false }],
    [{ pattern: '|/usr/share/apport/apport %p\n', uses_pid: null, root_denied: true },
      { corePattern: 'PIPE_APPORT', corePatternRaw: '|/usr/share/apport/apport %p', corePatternIsDevNull: false,
        coreUsesPid: unavailable, processDevNull: unknownDevice }],
    [{ uses_pid: '2\n', host_device: ['S_IFCHR', 1, 5], process_device: ['S_IFLNK', 1, 3] },
      { coreUsesPid: unavailable, hostDevNull: { ...nullDevice, minor: 5, isChar1_3: false },
        processDevNull: { ...unknownDevice, type: 'SYMLINK' } }],
  ]) {
    assert.deepEqual(await pythonDump(options).probe(), { id, image, started: first, ...dump, effectiveCoreLimitZero: true, ...expected });
  }
});

test('Python audit refuses lifecycle requests, foreign containers and PID or identity drift', async () => {
  for (const [options, expected] of [
    [{ phase: 'start' }, 'ACTION'],
    [{ expected_started: '' }, 'DUMP_INPUT'],
    [{ before: { id: 'b'.repeat(64) } }, 'DUMP_OWNERSHIP'],
    [{ before: { name: '/foreign-container' } }, 'DUMP_OWNERSHIP'],
    [{ before: { started: second } }, 'DUMP_OWNERSHIP'],
    [{ before: { image: 'sha256:' + 'b'.repeat(64) } }, 'DUMP_OWNERSHIP'],
    [{ image_result: 'sha256:' + 'b'.repeat(64) }, 'IMAGE_ID'],
    [{ cmdline: ['/sbin/docker-init', '--', 'uvicorn'] }, 'DUMP_PROCESS_IDENTITY'],
    [{ cmdline_after: ['/bin/sh'] }, 'DUMP_PROCESS_IDENTITY'],
    [{ after: { started: second } }, 'DUMP_OWNERSHIP_CHANGED'],
    [{ after: { pid: 889 } }, 'DUMP_PID_CHANGED'],
    [{ after: { ulimits: [] } }, 'DUMP_ULIMITS_CHANGED'],
    [{ after: { ulimits: [{ Name: 'core', Soft: false, Hard: 0 }] } }, 'DUMP_ULIMITS_CHANGED'],
  ]) {
    const fake = pythonDump(options);
    await assert.rejects(fake.probe(), { message: `AZURE_DUMP_LIMITS_${expected}` });
    if (expected === 'ACTION' || expected === 'DUMP_INPUT') assert.deepEqual(fake.calls(), []);
  }
});

const replies = [{ status: 401, body: '' }, { status: 404 }, { status: 200, json: { status: 'UP' } },
  { status: 200, json: { status: 'READY' } }];

function probeFixture(responses) {
  const calls = [];
  const run = () => proveAzureTunnel({ inferenceToken: 'fixture-only',
    assertTunnel: async () => calls.push('listener'),
    request: async (path, headers) => {
      calls.push([path, headers]);
      assert.ok(responses.length);
      const reply = responses.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    waitFor: async (trial, timeout, code) => {
      assert.ok(timeout > 0 && timeout <= 40_000);
      for (let attempt = 0; attempt < 3; attempt++) if (await trial()) return;
      assert.fail(code);
    } });
  return { run, calls };
}

test('the exact four probes retry a transport failure only and prove listener ownership each time', async () => {
  const retry = Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' });
  const fake = probeFixture([retry, ...replies]);
  assert.equal(await fake.run(), 1);
  const auth = { 'X-Face-Internal-Token': 'fixture-only' };
  assert.deepEqual(fake.calls, ['listener', ['/internal/v1/health', {}], 'listener', ['/internal/v1/health', {}],
    'listener', ['/diag/v1/health', {}], 'listener', ['/internal/v1/health', auth],
    'listener', ['/internal/v1/ready', auth], 'listener']);
});

for (const [i, reply, reason] of [
  [0, { status: 401, body: 'unexpected body' }, 'ANONYMOUS_HEALTH'], [1, { status: 403 }, 'DIAGNOSTIC_ABSENT'],
  [2, { status: 200, json: { status: 'UP', extra: true } }, 'AUTHENTICATED_UP'],
  [3, { status: 200, json: { status: 'UP' } }, 'AUTHENTICATED_READY'],
]) {
  test(`probe contract failure ${reason} is never retried`, async () => {
    const fake = probeFixture([...replies.slice(0, i), reply]);
    await assert.rejects(fake.run(), { message: `AZURE_PROBE_CONTRACT_${reason}` });
    assert.equal(fake.calls.length, 2 * (i + 1));
  });
}
