"""Offline tests: no subprocesses, Docker daemon, SSH, or application."""

import base64
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import socket
import stat
import sys
from types import SimpleNamespace

import pytest


FILE = Path(__file__).with_name('r08-remote-agent.py')
SPEC = importlib.util.spec_from_file_location('r08_test_agent', FILE)
agent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent)
ROOT = FILE.resolve().parents[3]
TEMPLATE = ROOT / 'config/nginx/face-auth-https-linux-r08-dual-isolated.conf.template'
RUN_ID = '01234567abcdef00'


@pytest.fixture(autouse=True)
def prohibit_external_commands(monkeypatch):
    def prohibited(*args, **kwargs):
        pytest.fail('An offline test attempted to run a subprocess')

    monkeypatch.setattr(agent.subprocess, 'run', prohibited)
    monkeypatch.setattr(agent.subprocess, 'Popen', prohibited)


def configuration(mode='active-active', workers=1):
    return (TEMPLATE.read_text('utf-8').replace('@@WORKER_PROCESSES@@', str(workers))
            .replace('@@HTTPS_PORT@@', '8443')
            .replace(' @@UPSTREAM_2_FLAGS@@', ' backup' if mode == 'active-backup' else ''))


def pem(label):
    # Structural DER sentinel; only live native nginx -t checks the real key pair.
    body = base64.b64encode(b'\x30' + b'\x00' * 31).decode('ascii')
    return f'-----BEGIN {label}-----\n{body}\n-----END {label}-----\n'


def start_input(mode='active-active', workers=1):
    return {'config': configuration(mode, workers), 'mode': mode, 'workerProcesses': workers,
            'cert': pem('CERTIFICATE'), 'key': pem('PRIVATE KEY')}


@pytest.mark.parametrize('mode', ('active-active', 'active-backup'))
@pytest.mark.parametrize('workers', (1, 2))
def test_template_and_tls_canonical_variants(mode, workers):
    inputs = start_input(mode, workers)
    inputs['config'] = inputs['config'].replace('\n', '\r\n')
    inputs['key'] = inputs['key'].replace('\n', '\r\n')
    actual = agent.start_params(inputs)
    assert actual[:3] == (mode, workers, False)
    assert actual[3] == configuration(mode, workers).encode('ascii')
    assert actual[5] == pem('PRIVATE KEY').encode('ascii')


@pytest.mark.parametrize('changes,code', [
    ({'primaryDown': True}, 'R08_START_TOPOLOGY'),
    ({'workerProcesses': True}, 'R08_START_TOPOLOGY'),
    ({'workerProcesses': 2}, 'R08_CONFIG_PIN'),
    ({'hostPort': 18444}, 'R08_START_FIELDS'),
    ({'key': pem('ENCRYPTED PRIVATE KEY')}, 'R08_TLS_FORMAT'),
    ({'cert': pem('CERTIFICATE') + pem('CERTIFICATE')}, 'R08_TLS_FORMAT'),
    ({'config': configuration() + 'include /etc/nginx/conf.d/*.conf;\n'}, 'R08_CONFIG_PIN'),
    ({'config': configuration().replace('max_fails=0;', 'max_fails=1;')}, 'R08_CONFIG_PIN'),
])
def test_rejects_changed_exec_configuration_or_private_material(changes, code):
    with pytest.raises(agent.Blocked, match=code):
        agent.start_params({**start_input(), **changes})


def test_transport_documentation_is_required_for_fallback():
    assert agent.prepare_params({}) == 'A'
    assert agent.prepare_params({'scheme': 'A'}) == 'A'
    assert agent.prepare_params({'scheme': 'A', 'formalState': 'exited'}) == 'A'
    for params in ({'scheme': 'B'}, {'scheme': 'B', 'streamLocalUnsupported': True},
                   {'scheme': 'A', 'streamLocalUnsupported': False},
                   {'scheme': 'A', 'formalState': 'running'}, {'scheme': 'A', 'formalState': False},
                   {'scheme': 'B', 'formalState': 'exited', 'streamLocalUnsupported': True,
                    'streamLocalDiagnostic': 'REMOTE_STREAMLOCAL_UNSUPPORTED'},
                   {'scheme': 'B', 'streamLocalUnsupported': True, 'streamLocalDiagnostic': 'TIMEOUT'}):
        with pytest.raises(agent.Blocked, match='R08_STREAMLOCAL_PREFLIGHT_REQUIRED'):
            agent.prepare_params(params)
    assert agent.prepare_params({'scheme': 'B', 'streamLocalUnsupported': True,
                                 'streamLocalDiagnostic': 'REMOTE_STREAMLOCAL_UNSUPPORTED'}) == 'B'
    assert agent.start_params({**start_input('active-backup'), 'primaryDown': True})[2] is True


FORMAL_ID = 'f' * 64
STARTED_A = '2026-12-10T00:01:00.123456789Z'
STARTED_B = '2026-12-10T00:02:00.987654321Z'


def formal_fixture(status='exited', started=STARTED_A, **changes):
    return {**dict(id=FORMAL_ID, status=status, started=started, pid=412 if status == 'running' else 0,
                   image=agent.FORMAL_IMAGE, restarts=0, oom=False), **changes}


def sync_input(status='running', previous=STARTED_A, started=STARTED_B, **changes):
    return {**dict(expectedId=FORMAL_ID, expectedPreviousStarted=previous, expectedStarted=started,
                   expectedStatus=status), **changes}


@pytest.fixture
def formal_run(monkeypatch):
    lib = agent.support()
    event = SimpleNamespace(locked=False, form=formal_fixture(), ports={8870: [], 8879: []},
                            state={'stage': 'running', 'removing': None, 'formal': formal_fixture()}, saves=[])

    @contextmanager
    def locked(_path, create=False):
        assert not event.locked
        event.locked = True
        try:
            yield
        finally:
            event.locked = False

    def saved(path, state):
        assert event.locked
        event.saves.append((path, state))
        event.state = state

    monkeypatch.setattr(lib, 'check_host', lambda: (1000, 1000))
    monkeypatch.setattr(lib, 'port_listeners', lambda port: event.ports.get(port, []))
    monkeypatch.setattr(lib, 'locked_run', locked)
    monkeypatch.setattr(lib, 'save_state', saved)
    monkeypatch.setattr(agent, 'load_state', lambda _: event.state if event.locked else pytest.fail('no lock'))
    monkeypatch.setattr(agent, 'inspect', lambda kind, name, fields: event.form.copy())
    return event


def test_prepare_exited_is_explicit_and_does_not_weaken_running_default(formal_run, monkeypatch, tmp_path):
    lib = agent.support()
    monkeypatch.setattr(lib, 'image_identity', lambda image: {'reference': image})
    monkeypatch.setattr(lib, 'path_check', lambda *args: None)
    monkeypatch.setattr(agent, 'swap_zero', lambda: True)
    monkeypatch.setattr(agent, 'external_inventory', lambda: {'frozen': True})
    monkeypatch.setattr(agent, 'discover', lambda _: {})
    monkeypatch.setattr(agent, 'port_free', lambda: True)
    with pytest.raises(agent.Blocked, match='R08_FORMAL_NOT_RUNNING'):
        agent.prepare_sockets(tmp_path, RUN_ID, {})
    assert formal_run.saves == []
    receipt = agent.prepare_sockets(tmp_path, RUN_ID, {'scheme': 'A', 'formalState': 'exited'})
    assert receipt['formal'] == formal_fixture()
    assert formal_run.state['formal'] == receipt['formal'] and formal_run.state['stage'] == 'prepared'
    assert receipt['socketPaths'] == [str(tmp_path / 'upstreams' / leaf) for leaf in agent.SOCKETS]


@pytest.mark.parametrize('form_changes,ports,code', [
    ({'status': 'created'}, {}, 'R08_FORMAL_NOT_EXITED'),
    ({'restarts': 1}, {}, 'R08_FORMAL_NOT_EXITED'),
    ({'restarts': False}, {}, 'R08_FORMAL_NOT_EXITED'),
    ({'started': 'invalid'}, {}, 'R08_FORMAL_NOT_EXITED'),
    ({'pid': 1}, {}, 'R08_FORMAL_SERVICE_STATE'),
    ({'oom': True}, {}, 'R08_FORMAL_SERVICE_STATE'),
    ({'image': 'sha256:' + 'a' * 64}, {}, 'R08_FORMAL_SERVICE_STATE'),
    ({}, {8870: ['127.0.0.1:8870']}, 'R08_FORMAL_SERVICE_STATE'),
    ({}, {8879: ['127.0.0.1:8879']}, 'R08_FORMAL_SERVICE_STATE'),
])
def test_prepare_exited_refuses_invalid_formal_receipts(formal_run, monkeypatch, tmp_path, form_changes, ports, code):
    lib = agent.support()
    monkeypatch.setattr(lib, 'image_identity', lambda image: {'reference': image})
    monkeypatch.setattr(agent, 'swap_zero', lambda: True)
    monkeypatch.setattr(agent, 'external_inventory', lambda: {})
    formal_run.form.update(form_changes)
    formal_run.ports.update(ports)
    with pytest.raises(agent.Blocked, match=code):
        agent.prepare_sockets(tmp_path, RUN_ID, {'scheme': 'A', 'formalState': 'exited'})
    assert formal_run.saves == []


def test_formal_sync_only_updates_the_baseline_for_an_attested_transition(formal_run, monkeypatch):
    monkeypatch.setattr(agent.sys, 'platform', 'linux')
    monkeypatch.setattr(agent.os, 'umask', lambda _: None)
    formal_run.state.update(formal=formal_fixture('running'), foreign={'initial': 'pin'})
    with pytest.raises(agent.Blocked, match='R08_FORMAL_CHANGED'):
        agent.same_formal(formal_run.state)
    assert agent.rpc('sync-formal', RUN_ID, sync_input('exited', started=STARTED_A)) == {'formal': formal_fixture()}
    agent.same_formal(formal_run.state)
    formal_run.form = formal_fixture('running', STARTED_B)
    formal_run.ports[8870] = ['127.0.0.1:8870']
    with pytest.raises(agent.Blocked, match='R08_FORMAL_CHANGED'):
        agent.same_formal(formal_run.state)
    assert agent.rpc('sync-formal', RUN_ID, sync_input()) == {'formal': formal_run.form}
    agent.same_formal(formal_run.state)
    assert formal_run.state['foreign'] == {'initial': 'pin'}
    assert len(formal_run.saves) == 2 and not formal_run.locked


@pytest.mark.parametrize('changes,code', [
    ({'extra': 'anything'}, 'R08_RPC_FIELDS'),
    ({'expectedId': None}, 'R08_FORMAL_SYNC_PARAMS'),
    ({'expectedStatus': 'created'}, 'R08_FORMAL_SYNC_PARAMS'),
    ({'expectedStarted': ['stamp']}, 'R08_FORMAL_SYNC_PARAMS'),
    ({'expectedPreviousStarted': '2026-02-29T00:00:00Z'}, 'R08_FORMAL_SYNC_PARAMS'),
])
def test_formal_sync_rejects_bad_requests_before_host_dispatch(monkeypatch, changes, code):
    monkeypatch.setattr(agent, 'support', lambda: pytest.fail('unexpected host dispatch'))
    with pytest.raises(agent.Blocked, match=code):
        agent.rpc('sync-formal', RUN_ID, sync_input(**changes))


@pytest.mark.parametrize('state_changes,form_changes,request_changes,code', [
    ({'stage': 'starting'}, {}, {}, 'R08_FORMAL_SYNC_STAGE'),
    ({'removing': 'nginx'}, {}, {}, 'R08_FORMAL_SYNC_STAGE'),
    ({}, {}, {'expectedId': 'b' * 64}, 'R08_FORMAL_SYNC_BASELINE'),
    ({}, {}, {'expectedPreviousStarted': STARTED_B}, 'R08_FORMAL_SYNC_BASELINE'),
    ({}, {}, {'expectedStarted': STARTED_A}, 'R08_FORMAL_SYNC_STARTED'),
    ({}, {'id': 'b' * 64}, {}, 'R08_FORMAL_SYNC_STATE'),
    ({}, {'restarts': 1}, {}, 'R08_FORMAL_SYNC_STATE'),
    ({}, {'started': STARTED_A}, {}, 'R08_FORMAL_SYNC_STATE'),
    ({'formal': formal_fixture('running')}, {}, {'expectedStatus': 'exited'}, 'R08_FORMAL_SYNC_STARTED'),
])
def test_formal_sync_does_not_write_on_drift(formal_run, monkeypatch, state_changes, form_changes, request_changes, code):
    monkeypatch.setattr(agent.sys, 'platform', 'linux')
    monkeypatch.setattr(agent.os, 'umask', lambda _: None)
    formal_run.state.update(state_changes)
    formal_run.form = formal_fixture(**{'status': 'running', 'started': STARTED_B, **form_changes})
    formal_run.ports[8870] = ['127.0.0.1:8870']
    with pytest.raises(agent.Blocked, match=code):
        agent.rpc('sync-formal', RUN_ID, sync_input(**request_changes))
    assert formal_run.saves == []


def test_reuse_support_is_pinned_and_lazy(monkeypatch):
    assert agent.support().NGINX.startswith('docker.io/library/nginx@sha256:')
    assert agent.support().PYTHON.startswith('docker.io/library/python@sha256:')
    monkeypatch.setattr(agent, 'R07_SOURCE', agent.support_bytes() + b'\n', raising=False)
    with pytest.raises(agent.Blocked, match='R08_R07_SOURCE_PIN'):
        agent.support_bytes()


def test_in_memory_loader_rejects_unknown_action_before_host_dispatch(monkeypatch, capsys):
    monkeypatch.setattr(sys, 'argv', ['-c', 'not-permitted', RUN_ID])
    source = FILE.read_bytes()
    with pytest.raises(SystemExit) as raised:
        exec(compile(source, '<r08a>', 'exec'), {'__name__': '__main__', 'AGENT_SOURCE': source,
                                               'R07_SOURCE': agent.support_bytes()})
    assert raised.value.code == 2
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'error': 'R08_RPC_ACTION'}


@pytest.mark.parametrize('params', [{}, {'hostOnly': True}])
def test_dump_rpc_accepts_only_two_modes_and_does_not_change_umask(monkeypatch, params):
    monkeypatch.setattr(agent.sys, 'platform', 'linux')
    monkeypatch.setattr(agent.support(), 'check_host', lambda: None)
    monkeypatch.setattr(agent.os, 'umask', lambda _: pytest.fail('read-only audit changed umask'))
    monkeypatch.setattr(agent, 'dump_audit', lambda path, host_only: (path, host_only))
    assert agent.rpc('dump_audit', RUN_ID, params) == (agent.run_path(RUN_ID), bool(params))


@pytest.mark.parametrize('params', [{'hostOnly': False}, {'hostOnly': 1}, {'hostOnly': 'true'},
                                    {'hostOnly': None}, {'hostOnly': True, 'pid': 55}, {'pid': 55}])
def test_dump_rpc_rejects_other_fields_before_host_dispatch(monkeypatch, params):
    monkeypatch.setattr(agent, 'support', lambda: pytest.fail('unexpected host dispatch'))
    with pytest.raises(agent.Blocked, match='R08_RPC_FIELDS'):
        agent.rpc('dump_audit', RUN_ID, params)


DUMP_UNAVAILABLE = 'UNAVAILABLE'
UNKNOWN_DEVICE = {'type': DUMP_UNAVAILABLE, 'major': DUMP_UNAVAILABLE, 'minor': DUMP_UNAVAILABLE,
                  'isChar1_3': DUMP_UNAVAILABLE}
NULL_DEVICE = {'type': 'CHARACTER', 'major': 1, 'minor': 3, 'isChar1_3': True}


def test_dump_host_only_reports_piped_and_distinguishes_missing_and_unavailable(monkeypatch):
    raw = {'core_pattern': '|/usr/lib/systemd/systemd-coredump %P\n', 'core_uses_pid': '1\n',
           'suid_dumpable': '2\n'}
    monkeypatch.setattr(agent, 'dump_text', lambda path: raw[path.name])
    monkeypatch.setattr(agent, 'dump_directory', lambda path: {'exists': False, 'entries': 'NOT_FOUND'})
    monkeypatch.setattr(agent, 'dump_null_device', lambda: NULL_DEVICE)
    monkeypatch.setattr(agent, 'support', lambda: pytest.fail('host-only audit attempted run access'))

    def systemctl(args, **kwargs):
        assert args[:-1] == ['systemctl', '--no-pager', 'show', '--property=LoadState', '--property=ActiveState', '--']
        if args[-1] == 'systemd-coredump.socket':
            return SimpleNamespace(returncode=1, stdout=b'LoadState=not-found\nActiveState=inactive\n')
        assert args[-1] == 'apport.service'
        raise FileNotFoundError

    monkeypatch.setattr(agent.subprocess, 'run', systemctl)
    report = agent.dump_audit(agent.run_path(RUN_ID), host_only=True)
    assert report['hostOnly'] and report['processes'] == []
    assert report['declaredCoreLimit'] == {'state': DUMP_UNAVAILABLE, 'soft': DUMP_UNAVAILABLE, 'hard': DUMP_UNAVAILABLE}
    host = report['host']
    assert host['corePattern'] == '|/usr/lib/systemd/systemd-coredump %P'
    assert host['isPiped'] is True and host['suidDumpable'] == 2
    assert host['corePatternIsDevNull'] is False and host['coreUsesPid'] == 1 and host['devNull'] == NULL_DEVICE
    assert set(host['directories']) == {'/var/lib/systemd/coredump', '/var/crash'}
    assert host['services'] == {'systemd-coredump.socket': {'loadState': 'NOT_FOUND', 'activeState': 'inactive', 'active': False},
                                'apport.service': {'loadState': 'UNAVAILABLE', 'activeState': 'UNAVAILABLE', 'active': 'UNAVAILABLE'}}
    assert report['assessment'] == {'effectiveCoreLimitZero': 'UNAVAILABLE', 'corePatternPiped': True,
                                    'dumpableState': 'NO_PROCESSES', 'coredumpServiceActive': 'UNAVAILABLE',
                                    'pipedCorePatternCaveat': True, 'hardeningRequired': True}


@pytest.mark.parametrize(('pattern', 'uses_pid', 'target', 'pid_suffix'), [
    ('/dev/null\n', '0\n', True, 0),
    ('/dev/null \n', '1\n', False, 1),
    ('/dev/null.%p\n', '2\n', False, DUMP_UNAVAILABLE),
    (' /dev/null\n', '0 1\n', False, DUMP_UNAVAILABLE),
    (None, None, DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
])
def test_dump_host_pattern_is_exact_and_pid_suffix_is_independent(monkeypatch, pattern, uses_pid, target, pid_suffix):
    raw = {Path('/proc/sys/kernel/core_pattern'): pattern, Path('/proc/sys/kernel/core_uses_pid'): uses_pid,
           Path('/proc/sys/fs/suid_dumpable'): '0\n'}
    monkeypatch.setattr(agent, 'dump_text', lambda path: raw[path])
    monkeypatch.setattr(agent, 'dump_service', lambda unit: {})
    monkeypatch.setattr(agent, 'dump_directory', lambda path: {})
    monkeypatch.setattr(agent, 'dump_null_device', lambda: UNKNOWN_DEVICE)
    host = agent.host_dump_view()
    assert host['corePattern'] == (pattern.removesuffix('\n') if pattern is not None else DUMP_UNAVAILABLE)
    assert host['corePatternIsDevNull'] == target and host['coreUsesPid'] == pid_suffix
    assert host['devNull'] == UNKNOWN_DEVICE


@pytest.mark.parametrize(('mode', 'rdev', 'expected'), [
    (stat.S_IFCHR, (1, 3), NULL_DEVICE),
    (stat.S_IFCHR, (1, 5), {'type': 'CHARACTER', 'major': 1, 'minor': 5, 'isChar1_3': False}),
    (stat.S_IFBLK, (1, 3), {'type': 'BLOCK', 'major': 1, 'minor': 3, 'isChar1_3': False}),
    (stat.S_IFREG, None, {**UNKNOWN_DEVICE, 'type': 'REGULAR', 'isChar1_3': False}),
    (stat.S_IFLNK, None, {**UNKNOWN_DEVICE, 'type': 'SYMLINK'}),
    (None, None, UNKNOWN_DEVICE),
])
def test_dump_host_null_device_requires_character_1_3(monkeypatch, mode, rdev, expected):
    def lstat(path):
        assert path == Path('/dev/null')
        if mode is None:
            raise FileNotFoundError
        return SimpleNamespace(st_mode=mode | 0o666, st_rdev=rdev)

    monkeypatch.setattr(Path, 'lstat', lstat)
    monkeypatch.setattr(agent, 'os', SimpleNamespace(major=lambda rdev: rdev[0], minor=lambda rdev: rdev[1]))
    assert agent.dump_null_device() == expected


@pytest.mark.parametrize('failure', [None, 'root', 'dev', 'null'])
def test_dump_process_null_device_uses_only_the_pid_mount_namespace(monkeypatch, failure):
    calls = []

    def open_dir(path, flags, *, dir_fd=None):
        calls.append((path, flags, dir_fd))
        if Path(path).name == failure:
            raise PermissionError
        return 11 if dir_fd is None else 12

    def lstat(path, *, follow_symlinks, dir_fd):
        calls.append((path, follow_symlinks, dir_fd))
        if path == failure:
            raise FileNotFoundError
        return SimpleNamespace(st_mode=stat.S_IFCHR | 0o666, st_rdev=(1, 3))

    monkeypatch.setattr(agent, 'os', SimpleNamespace(O_PATH=1, O_DIRECTORY=2, O_NOFOLLOW=4, open=open_dir,
                        stat=lstat, close=lambda fd: calls.append(('close', fd)),
                        major=lambda rdev: rdev[0], minor=lambda rdev: rdev[1]))
    monkeypatch.setattr(Path, 'lstat', lambda path: pytest.fail('PID inspection fell back to the host null device'))
    assert agent.dump_null_device(Path('/proc/521')) == (NULL_DEVICE if failure is None else UNKNOWN_DEVICE)
    expected = [(Path('/proc/521/root'), 3, None)]
    if failure != 'root':
        expected += [('dev', 7, 11)]
        if failure != 'dev':
            expected += [('null', False, 12), ('close', 12)]
        expected += [('close', 11)]
    assert calls == expected


@pytest.mark.parametrize(('ulimits', 'state', 'soft', 'hard'), [
    ([{'Name': 'core', 'Soft': 0, 'Hard': 0}], 'ZERO', '0', '0'),
    ([{'Name': 'core', 'Soft': 0, 'Hard': -1}], 'NONZERO', '0', '-1'),
    ([{'Name': 'core', 'Soft': 4096, 'Hard': 2**63 - 1}], 'NONZERO', '4096', '9223372036854775807'),
    (None, 'NOT_FOUND', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([], 'NOT_FOUND', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([{'Name': 'nofile', 'Soft': 1024, 'Hard': 1024}], 'NOT_FOUND', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ({'Name': 'core', 'Soft': 0, 'Hard': 0}, 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([False], 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([{'Name': 'core', 'Soft': False, 'Hard': 0}], 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([{'Name': 'core', 'Soft': '0', 'Hard': 0}], 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([{'Name': 'core', 'Soft': 0}], 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([{'Name': 'core', 'Soft': 1024, 'Hard': 0}], 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
    ([{'Name': 'core', 'Soft': 0, 'Hard': 0}] * 2, 'MALFORMED', DUMP_UNAVAILABLE, DUMP_UNAVAILABLE),
])
def test_dump_normalizes_docker_core_declaration_without_returning_inspect_details(ulimits, state, soft, hard):
    assert agent.declared_core_limit({'ulimits': ulimits}) == {'state': state, 'soft': soft, 'hard': hard}


def test_dump_directory_distinguishes_empty_populated_missing_and_unreadable(monkeypatch, tmp_path):
    assert agent.dump_directory(tmp_path / 'missing') == {'exists': False, 'entries': 'NOT_FOUND'}
    assert agent.dump_directory(tmp_path) == {'exists': True, 'entries': 0}
    (tmp_path / 'fixture.1').touch()
    (tmp_path / 'fixture.2').mkdir()
    assert agent.dump_directory(tmp_path) == {'exists': True, 'entries': 2}

    def unreadable(_):
        raise PermissionError

    monkeypatch.setattr(agent.os, 'scandir', unreadable)
    assert agent.dump_directory(tmp_path) == {'exists': True, 'entries': 'UNAVAILABLE'}


@pytest.fixture
def dump_run(monkeypatch):
    path = agent.run_path(RUN_ID)
    identity = 'a' * 64
    state = {'runId': RUN_ID, 'nonce': 'b' * 64, 'owned': {'nginx': identity}, 'stage': 'running',
             'removing': None, 'workers': 2}
    event = SimpleNamespace(locked=False, proc_reads=[], device_reads=[], declared_reads=0, tops=0, host_pid=510, running=True,
                            labels=agent.labels(state, 'nginx'), worker_parent=510, changed=False,
                            core_pattern='core.%P\n', ulimits=[{'Name': 'core', 'Soft': 0, 'Hard': 0}],
                            active=False, limits={}, status={}, devices={})

    @contextmanager
    def lock(actual, create=False):
        assert actual == path and not create and not event.locked
        event.locked = True
        try:
            yield
        finally:
            event.locked = False

    def load(actual):
        assert actual == path and event.locked
        return state

    def inspect(kind, actual, fields):
        assert event.locked and kind == 'container' and actual == identity
        if fields == {'ulimits': 'HostConfig.Ulimits'}:
            event.declared_reads += 1
            if isinstance(event.ulimits, Exception):
                raise event.ulimits
            return {'ulimits': event.ulimits}
        rows = {'id': identity, 'name': '/' + agent.name(path, 'nginx'), 'labels': event.labels,
                'running': event.running, 'status': 'running' if event.running else 'exited', 'pid': event.host_pid}
        return {field: rows[field] for field in fields}

    def docker(code, *args, **kwargs):
        assert event.locked and code == 'R08_DUMP_NGINX_PROCESSES'
        assert args == ('top', identity, '-eo', 'pid,ppid,comm,args')
        event.tops += 1
        worker_pid = 622 if event.tops > 1 and event.changed else 522
        return ('  PID  PPID COMMAND COMMAND\n'
                f'{worker_pid} {event.worker_parent} nginx nginx: worker process\n'
                '510 44 nginx nginx: master process /usr/sbin/nginx\n'
                '521 510 nginx nginx: worker process\n').encode('ascii')

    def read(target):
        if target.name == 'core_pattern':
            return event.core_pattern
        if target.name in ('core_uses_pid', 'suid_dumpable'):
            return '0\n'
        assert event.locked and target.parent.parent == Path('/proc') and target.name in ('limits', 'status')
        event.proc_reads.append((target.parent.name, target.name))
        cache = event.limits if target.name == 'limits' else event.status
        default = 'Max core file size   0    0     bytes\n' if target.name == 'limits' else 'Dumpable:\t0\n'
        return cache.get(int(target.parent.name), default)

    def null_device(proc=None):
        if proc is None:
            return NULL_DEVICE
        assert event.locked and proc.parent == Path('/proc')
        event.device_reads.append(int(proc.name))
        return event.devices.get(int(proc.name), NULL_DEVICE)

    lib = agent.support()
    monkeypatch.setattr(lib, 'locked_run', lock)
    monkeypatch.setattr(lib, 'save_state', lambda *a: pytest.fail('read-only audit wrote state'))
    monkeypatch.setattr(agent, 'load_state', load)
    monkeypatch.setattr(agent, 'dump_text', read)
    monkeypatch.setattr(agent, 'dump_null_device', null_device)
    monkeypatch.setattr(agent, 'dump_directory', lambda p: {'exists': True, 'entries': 0})
    monkeypatch.setattr(agent.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=0,
                        stdout=b'LoadState=loaded\nActiveState=active\n' if event.active else b'LoadState=loaded\nActiveState=inactive\n'))
    monkeypatch.setattr(agent, 'inspect', inspect)
    monkeypatch.setattr(agent, 'docker', docker)
    return path, state, event


def test_dump_full_reports_each_owned_nginx_pid_and_nonzero_bounds(dump_run):
    path, _, event = dump_run
    event.limits[521] = 'Max core file size  4096    unlimited   bytes\n'
    event.status[521] = 'CoreDumping:\t0\n'
    event.status[522] = 'Dumpable:\t2\n'
    event.devices[521] = UNKNOWN_DEVICE
    event.devices[522] = {**NULL_DEVICE, 'minor': 5, 'isChar1_3': False}
    event.active = True
    report = agent.dump_audit(path, host_only=False)
    assert report['hostOnly'] is False
    assert report['declaredCoreLimit'] == {'state': 'ZERO', 'soft': '0', 'hard': '0'}
    assert report['containerAndProcessCoreLimitZero'] is False
    assert report['processes'] == [
        {'role': 'master', 'pid': 510, 'coreSoft': '0', 'coreHard': '0', 'dumpable': 0, 'devNull': NULL_DEVICE},
        {'role': 'worker', 'pid': 521, 'coreSoft': '4096', 'coreHard': 'unlimited', 'dumpable': 'UNAVAILABLE',
         'devNull': UNKNOWN_DEVICE},
        {'role': 'worker', 'pid': 522, 'coreSoft': '0', 'coreHard': '0', 'dumpable': 2, 'devNull': event.devices[522]}]
    assert event.tops == 2 and len(event.proc_reads) == 6 and not event.locked
    assert event.declared_reads == 1 and event.device_reads == [510, 521, 522]
    assert report['assessment'] == {'effectiveCoreLimitZero': False, 'corePatternPiped': False,
                                    'dumpableState': 'NONZERO', 'coredumpServiceActive': True,
                                    'pipedCorePatternCaveat': False, 'hardeningRequired': True}


@pytest.mark.parametrize(('declaration', 'expected'), [
    ([{'Name': 'core', 'Soft': 1024, 'Hard': 4096}], 'NONZERO'),
    (None, 'NOT_FOUND'),
    ([{'Name': 'core', 'Soft': 0}], 'MALFORMED'),
    (agent.Blocked('DOCKER_INSPECT_CONTAINER'), DUMP_UNAVAILABLE),
])
def test_dump_disagrees_with_docker_declaration_without_altering_effective_assessment(dump_run, declaration, expected):
    path, _, event = dump_run
    event.ulimits = declaration
    report = agent.dump_audit(path, host_only=False)
    assert report['declaredCoreLimit']['state'] == expected
    assert report['containerAndProcessCoreLimitZero'] == (
        False if expected in ('NONZERO', 'NOT_FOUND') else DUMP_UNAVAILABLE)
    assert report['assessment']['effectiveCoreLimitZero'] is True
    assert report['assessment']['hardeningRequired'] is False


def test_dump_piped_host_still_requires_hardening_when_every_limit_is_zero(dump_run):
    path, _, event = dump_run
    event.core_pattern = '|/usr/share/apport/apport %p\n'
    report = agent.dump_audit(path, host_only=False)
    assert report['containerAndProcessCoreLimitZero'] is True  # Only the limits, not the piped host, pass this check.
    assert report['assessment'] == {'effectiveCoreLimitZero': True, 'corePatternPiped': True,
                                    'dumpableState': 'ALL_ZERO', 'coredumpServiceActive': False,
                                    'pipedCorePatternCaveat': True, 'hardeningRequired': True}


def test_dump_requires_known_zero_and_no_active_handlers_for_clear_assessment(dump_run):
    path, _, event = dump_run
    assert agent.dump_audit(path, host_only=False)['assessment']['hardeningRequired'] is False
    event.status[510] = 'CoreDumping:\t0\n'
    assert agent.dump_audit(path, host_only=False)['assessment']['hardeningRequired'] == 'UNAVAILABLE'


def test_dump_unknown_proc_fields_and_host_settings_are_not_zero(dump_run):
    path, _, event = dump_run
    event.core_pattern = None
    event.limits[510] = None
    event.status[510] = 'CoreDumping:\t0\n'
    report = agent.dump_audit(path, host_only=False)
    assert report['processes'][0] == {'role': 'master', 'pid': 510, 'coreSoft': 'UNAVAILABLE',
                                      'coreHard': 'UNAVAILABLE', 'dumpable': 'UNAVAILABLE', 'devNull': NULL_DEVICE}
    assert report['assessment'] == {'effectiveCoreLimitZero': 'UNAVAILABLE', 'corePatternPiped': 'UNAVAILABLE',
                                    'dumpableState': 'UNAVAILABLE', 'coredumpServiceActive': False,
                                    'pipedCorePatternCaveat': 'UNAVAILABLE', 'hardeningRequired': 'UNAVAILABLE'}


@pytest.mark.parametrize(('attr', 'value', 'code'), [
    ('labels', {}, 'R08_RESOURCE_OWNERSHIP'), ('running', False, 'R08_DUMP_NGINX_NOT_RUNNING'),
    ('host_pid', 811, 'R08_DUMP_NGINX_PROCESS_IDENTITY'), ('worker_parent', 811, 'R08_DUMP_NGINX_PROCESS_IDENTITY')])
def test_dump_stops_before_proc_reads_on_ownership_or_pid_mismatch(dump_run, attr, value, code):
    path, _, event = dump_run
    setattr(event, attr, value)
    with pytest.raises(agent.Blocked, match=code):
        agent.dump_audit(path, host_only=False)
    assert not event.proc_reads and not event.device_reads and not event.declared_reads and not event.locked


def test_dump_rejects_pid_replacement_during_probe(dump_run):
    path, _, event = dump_run
    event.changed = True
    with pytest.raises(agent.Blocked, match='R08_DUMP_NGINX_PROCESSES_CHANGED'):
        agent.dump_audit(path, host_only=False)


def sample_log(**updates):
    row = {'time': '2026-12-10T00:00:00+00:00', 'method': 'GET', 'status': 200,
           'requestTime': 0.032, 'traceId': '0' * 32,
           'upstream': 'unix:/run/r08a/upstreams/u1.sock, unix:/run/r08a/upstreams/u2.sock',
           'upstreamStatus': '502, 200', 'upstreamTime': '0.001, 0.031'}
    row.update(updates)
    return (json.dumps(row) + '\n').encode('ascii')


def test_access_allowlist_accepts_retried_unix_and_rejected_routes():
    rejected = sample_log(method='OTHER', status=405, upstream='', upstreamStatus='', upstreamTime='')
    raw = rejected + sample_log()
    assert agent.access_text(raw) == raw.decode('ascii')


@pytest.mark.parametrize('raw,code', [
    (sample_log()[:-1], 'R08_ACCESS_LOG_BOUND'),
    (sample_log(uri='/img/fixture.jpg'), 'R08_ACCESS_LOG_SCHEMA'),
    (sample_log(status=200.0), 'R08_ACCESS_LOG_SCHEMA'),
    (sample_log(requestTime=float('nan')), 'R08_ACCESS_LOG_SCHEMA'),
    (sample_log(upstream='127.0.0.1:8870', upstreamStatus='200', upstreamTime='0.001'), 'R08_ACCESS_LOG_UPSTREAM'),
    (sample_log(upstreamStatus='200'), 'R08_ACCESS_LOG_UPSTREAM'),
    (sample_log(upstream='-', upstreamStatus='200', upstreamTime='-'), 'R08_ACCESS_LOG_UPSTREAM'),
    (sample_log(method='Bearer testing-value'), 'R08_ACCESS_LOG_SENSITIVE'),
    (sample_log(method='Cookie: testing-value').replace(b'Cookie', b'Co\\u006fkie'), 'R08_ACCESS_LOG_SENSITIVE'),
    (sample_log().replace(b'"status": 200', b'"status": 200, "status": 200'), 'R08_ACCESS_LOG_DUPLICATE'),
    (b'\n', 'R08_ACCESS_LOG_JSON'),
])
def test_access_rejects_and_does_not_echo_raw_text(raw, code):
    with pytest.raises(agent.Blocked) as raised:
        agent.access_text(raw)
    assert str(raised.value) == code


def test_native_and_runtime_nginx_commands_are_strictly_scoped():
    path = agent.run_path(RUN_ID)
    state = dict(uid=1000, gid=1000, runId=RUN_ID, nonce='a' * 64)
    run = agent.nginx_command(path, state)
    validate = agent.nginx_command(path, state, test=True)
    for args in (run, validate):
        assert args[:2] == ['container', 'create']
        assert {'--pull=never', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true'} <= set(args)
        assert args.count('--ulimit') == args.count('core=0:0') == 1
        assert args[args.index('--ulimit') + 1] == 'core=0:0'
        assert args[args.index('--pids-limit') + 1] == '128'
        assert args[args.index('--memory') + 1] == args[args.index('--memory-swap') + 1] == '256m'
        assert 'yixun.r08a.run=' + RUN_ID in args
        assert f'type=bind,src={path / "upstreams"},dst=/run/r08a/upstreams,readonly' in args
        assert '--add-host' not in args and 'host' not in args
        assert args[args.index('-e') + 1] == '/run/r08a/logs/error.log'
    assert run[run.index('--publish') + 1] == '127.0.0.1:18443:8443/tcp'
    assert '--publish' not in validate and validate[-2:] == ['-t', '-q']
    assert validate[validate.index('--network') + 1] == 'none'
    for role in ('setup', 'watcher'):
        args = agent.container(path, state, role, 'none')
        assert '--ulimit' not in args and 'core=0:0' not in args


def test_bridge_has_fixed_user_unit_caps_and_loopback_ports(monkeypatch, tmp_path):
    lib = agent.support()
    (tmp_path / 'upstreams').mkdir()
    state = dict(runId=RUN_ID, nonce='a' * 64, uid=1000, bridgeIntent=False)
    calls = []
    monkeypatch.setattr(lib, 'port_listeners', lambda port: [f'127.0.0.1:{port}'])
    monkeypatch.setattr(lib, 'new_file', lambda *_: None)
    monkeypatch.setattr(lib, 'save_state', lambda _, s: calls.append(('intent', s['bridgeIntent'])))
    monkeypatch.setattr(agent.subprocess, 'Popen', lambda args, **kw: calls.append((tuple(args), kw)))
    monkeypatch.setattr(agent, 'systemd_state', lambda _: {'LoadState': 'not-found'})
    monkeypatch.setattr(agent, 'attested_bridge', lambda *args: {'attested': True})
    assert agent.start_bridge(tmp_path, state, False) == {'attested': True}
    assert calls[0] == ('intent', True)
    launch, options = calls[1]
    assert launch[:3] == ('/usr/bin/systemd-run', '--user', '--scope')
    assert {'MemoryMax=64M', 'MemorySwapMax=0', 'TasksMax=32', '--unit=' + agent.bridge_unit(tmp_path)} <= set(launch)
    assert agent.bridge_unit(tmp_path).endswith('.scope')
    assert options['start_new_session'] and options['close_fds']
    assert options['stdin'] == options['stdout'] == options['stderr'] == agent.subprocess.DEVNULL
    assert launch[-6:] == ('/usr/bin/python3', '-I', '-B', str(tmp_path / 'bridge.py'), 'bridge', RUN_ID)
    monkeypatch.setattr(lib, 'port_listeners', lambda port: [f'0.0.0.0:{port}'])
    with pytest.raises(agent.Blocked, match='R08_RELAY_NOT_LOOPBACK'):
        agent.start_bridge(tmp_path, state, False)


def test_bridge_requires_its_own_user_cgroup_scope():
    path = agent.run_path(RUN_ID)
    group = f'/user.slice/user-1000.slice/user@1000.service/app.slice/{agent.bridge_unit(path)}'
    assert agent.bridge_cgroup_path(path, 1000, group).name == agent.bridge_unit(path)
    for foreign in (group.replace('1000', '2000'), group.replace('app.slice', '..'), group + '.other'):
        with pytest.raises(agent.Blocked, match='R08_BRIDGE_CGROUP'):
            agent.bridge_cgroup_path(path, 1000, foreign)


def test_preflight_enforces_both_memory_measurements_and_cached_pins(monkeypatch):
    lib = agent.support()
    driver = dict(host='yixun-face-auth', arch='amd64', uid=1000, gid=1000, diskAvailableBytes=4 * 1024 ** 3,
                  portFree=True, formal={'status': 'exited'}, nginxImageCached=True, swapEnabled=False,
                  memAvailableBytes=2304 * agent.MIB, freeAvailableBytes=2304 * agent.MIB,
                  swap={'procTotalBytes': 0}, pythonImage={'reference': lib.PYTHON})
    monkeypatch.setattr(lib, 'preflight', lambda: driver.copy())
    monkeypatch.setattr(lib, 'image_identity', lambda ref: {'reference': ref})
    monkeypatch.setattr(agent, 'formal_view', lambda: {'id': 'f' * 64, 'status': 'exited', 'image': agent.FORMAL_IMAGE, 'pid': 0})
    monkeypatch.setattr(agent, 'external_inventory', lambda: {})
    card = agent.preflight()
    assert card['availableMemoryBytes'] == 2304 * agent.MIB and card['images']['nginx']['reference'] == lib.NGINX
    assert card['formal']['image'] == agent.FORMAL_IMAGE and card['formal']['status'] == 'exited'
    for key in ('memAvailableBytes', 'freeAvailableBytes'):
        with monkeypatch.context() as patch:
            patch.setitem(driver, key, 2304 * agent.MIB - 1)
            with pytest.raises(agent.Blocked, match='R08_HOST_MEMORY_HEADROOM'):
                agent.preflight()
    driver['nginxImageCached'] = False
    with pytest.raises(agent.Blocked, match='R08_NGINX_NOT_CACHED'):
        agent.preflight()


def test_socket_must_be_owned_real_and_0600():
    meta = dict(st_uid=1234, st_gid=1234, st_nlink=1, st_ino=55, st_mode=stat.S_IFSOCK | 0o600)
    fake_path = SimpleNamespace(lstat=lambda: SimpleNamespace(**meta))
    assert agent.socket_identity(fake_path, 1234, 1234)['mode'] == '0600'
    for mode in (stat.S_IFSOCK | 0o660, stat.S_IFLNK | 0o600, stat.S_IFREG | 0o600):
        meta['st_mode'] = mode
        with pytest.raises(agent.Blocked, match='R08_SOCKET_OWNERSHIP'):
            agent.socket_identity(fake_path, 1234, 1234)


def test_missing_u1_only_when_explicit_primary_down(monkeypatch, tmp_path):
    upstreams = tmp_path / 'upstreams'
    upstreams.mkdir()
    (upstreams / 'u2.sock').touch()
    monkeypatch.setattr(agent.support(), 'path_check', lambda *args: None)
    monkeypatch.setattr(agent, 'unix_listeners', lambda: {str(upstreams / 'u2.sock')})

    def sock(path, *_):
        if not path.exists():
            raise FileNotFoundError
        return {'inode': 123, 'mode': '0600'}

    monkeypatch.setattr(agent, 'socket_identity', sock)
    state = dict(uid=1000, gid=1000)
    assert agent.ready_sockets(tmp_path, state, False) is None
    assert agent.ready_sockets(tmp_path, state, True) == [None, {'inode': 123, 'mode': '0600'}]


def test_unknown_or_replaced_container_has_no_cleanup_dispatch(monkeypatch):
    path = agent.run_path(RUN_ID)
    state = {'owned': {'nginx': 'a' * 64}, 'removing': None}
    side_effects = []
    monkeypatch.setattr(agent.support(), 'save_state', lambda *args: side_effects.append('save'))
    monkeypatch.setattr(agent, 'owned', lambda *args: side_effects.append('inspect'))
    monkeypatch.setattr(agent, 'docker', lambda *args, **kw: side_effects.append('docker'))
    monkeypatch.setattr(agent, 'discover', lambda _: {('container', path.name + '-nginx'): 'b' * 64})
    with pytest.raises(agent.Blocked, match='R08_RESOURCE_ID_CHANGED'):
        agent.validate_discovery(path, state)
    monkeypatch.setattr(agent, 'discover', lambda _: {('container', path.name + '-unowned'): 'c' * 64})
    with pytest.raises(agent.Blocked, match='R08_FOREIGN_RUN_RESOURCE'):
        agent.validate_discovery(path, state)
    assert side_effects == []


def test_stop_never_changes_the_container_or_timeout(monkeypatch):
    identity = 'a' * 64
    calls = []
    views = iter([{'status': 'running', 'pid': 412}, {'status': 'exited', 'pid': 0}])
    monkeypatch.setattr(agent, 'inspect', lambda *args: next(views))
    monkeypatch.setattr(agent, 'owned', lambda *args: calls.append(('owned', args[-1])))

    def fake_docker(code, *args):
        calls.append(args)
        return (identity + '\n').encode('ascii')

    monkeypatch.setattr(agent, 'docker', fake_docker)
    result = agent.stop_owned(agent.run_path(RUN_ID), {}, 'nginx', identity)
    assert calls == [('owned', identity), ('container', 'stop', '--timeout', '4', identity), ('owned', identity)]
    assert result == {'status': 'exited', 'pid': 0, 'timeoutSeconds': 4}


def test_even_failed_snapshot_stops_owned_nginx_before_returning_error(monkeypatch, tmp_path):
    state = dict(stage='running', owned={'nginx': 'a' * 64})
    calls = []

    def fail_snapshot(*args):
        raise agent.Blocked('R08_NGINX_ERROR_LOG_NONEMPTY')

    monkeypatch.setattr(agent, 'snapshot', fail_snapshot)
    monkeypatch.setattr(agent, 'stop_owned', lambda *args: calls.append(('stop', args[-1])))
    monkeypatch.setattr(agent.support(), 'save_state', lambda _, current: calls.append(('save', current['stage'])))
    monkeypatch.setattr(agent, 'port_free', lambda: True)
    with pytest.raises(agent.Blocked, match='R08_NGINX_ERROR_LOG_NONEMPTY'):
        agent.stop(tmp_path, state)
    assert calls == [('stop', 'a' * 64), ('save', 'stopped')]


@pytest.mark.skipif(sys.platform != 'linux', reason='Linux AF_UNIX and inotify kernel evidence')
def test_linux_observer_tracks_transient_writes_and_socket(tmp_path):
    stage = tmp_path / 'upstreams'
    stage.mkdir(mode=0o700)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        path = stage / 'u1.sock'
        sock.bind(str(path))
        path.chmod(0o600)
        sock.listen(1)
        assert str(path) in agent.unix_listeners()
        assert agent.socket_identity(path, os.getuid(), os.getgid())['mode'] == '0600'
    temporary = tmp_path / 'temp'
    temporary.mkdir()
    (temporary / 'client').mkdir()
    sampler = agent.support().TempSampler(temporary)
    try:
        assert agent.no_temp_writes(sampler.snapshot())
        transient = temporary / 'client' / 'test.fixture'
        transient.write_bytes(b'fixture')
        transient.unlink()
        sampler.drain()
        sampler.sample()
        proof = sampler.snapshot()
        assert proof['finalFiles'] == 0 and proof['events']['write'] > 0
        assert not agent.no_temp_writes(proof)
    finally:
        os.close(sampler.fd)
