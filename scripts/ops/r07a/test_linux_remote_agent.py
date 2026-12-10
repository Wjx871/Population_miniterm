"""Offline assertions for the A3 remote helper. Run with Python -B unittest."""

from contextlib import contextmanager, nullcontext
import hashlib
import http.client
import importlib.util
import io
import json
from pathlib import Path
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch, Mock


SPEC = importlib.util.spec_from_file_location('linux_remote_agent', Path(__file__).with_name('linux-remote-agent.py'))
agent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def eventually(check, timeout=2):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        found = check()
        if found:
            return found
        time.sleep(.01)
    raise AssertionError('condition was never observed')


@contextmanager
def serve(**kw):
    with agent.SyntheticServer(('127.0.0.1', 0), **kw) as server:
        # Poll fast in unit tests; production server uses its normal default.
        process = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02}, daemon=True)
        process.start()
        try:
            yield server
        finally:
            server.release.set()
            server.shutdown()
            process.join(1)


def connection(server):
    return socket.create_connection(server.server_address, timeout=2)


def record(server, field, key=None):
    candidates = server.observations.snapshot()['rows']
    return next((row for row in candidates if row.get(field) and (key is None or row['caseId'] == key)), None)


def request(server, case_id, body=b'', fault='normal', method='POST', path='/api/auth/face/login', headers=None):
    client = http.client.HTTPConnection(*server.server_address, timeout=2)
    try:
        fields = {'X-R07-Case':case_id, 'X-R07-Fault':fault,
                  'Content-Length': str(len(body)), **(headers or {})}
        client.request(method, path, body, fields)
        response = client.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        client.close()


class SyntheticLoopbackTests(unittest.TestCase):
    def test_length_prefix_observed_before_remaining_bytes_sent(self):
        with serve() as server, connection(server) as client:
            client.sendall(b'POST /api/auth/face/login HTTP/1.1\r\nHost: local\r\n'
                           b'Content-Length: 8\r\nX-R07-Case: length\r\n\r\nabc')
            first = eventually(lambda: record(server, 'firstSegmentAtNs'))
            self.assertEqual((first['framing'], first['declaredLength'], first['bytes']), ('length', 8, 3))
            self.assertFalse(first['complete'])
            client.sendall(b'defgh')
            response = http.client.HTTPResponse(client)
            response.begin()
            self.assertEqual(response.status, 200)
            response.read()
            final = eventually(lambda: record(server, 'complete'))
            self.assertEqual(final['sha256'], digest(b'abcdefgh'))
            self.assertLessEqual(first['firstSegmentAtNs'], final['finishedAtNs'])

    def test_chunked_prefix_seen_and_digest_excludes_wire_framing(self):
        with serve() as server, connection(server) as client:
            client.sendall(b'POST /api/auth/face/login HTTP/1.1\r\nHost: local\r\n'
                           b'Transfer-Encoding: chunked\r\nX-R07-Case: chunked\r\n\r\n4\r\nab')
            first = eventually(lambda: record(server, 'firstSegmentAtNs'))
            self.assertEqual((first['framing'], first['declaredLength'], first['bytes']), ('chunked', None, 2))
            self.assertFalse(first['complete'])
            client.sendall(b'cd\r\n3;safe=value\r\nefg\r\n0\r\nX-Ignored: trailer-marker\r\n\r\n')
            response = http.client.HTTPResponse(client)
            response.begin()
            self.assertEqual(response.status, 200)
            response.read()
            final = eventually(lambda: record(server, 'complete'))
            self.assertEqual((final['bytes'], final['sha256']), (7, digest(b'abcdefg')))
            self.assertNotIn('trailer-marker', json.dumps(final))

    def test_abort_keeps_partial_receipt_and_rejects_framing_conflict(self):
        with serve() as server:
            with connection(server) as client:
                client.sendall(b'POST /api/auth/face/login HTTP/1.1\r\nHost: local\r\n'
                               b'Content-Length: 8\r\nX-R07-Case: abort\r\n\r\nabc')
                eventually(lambda: record(server, 'firstSegmentAtNs'))
                client.shutdown(socket.SHUT_WR)
            final = eventually(lambda: record(server, 'aborted'))
            self.assertEqual((final['complete'], final['bytes'], final['sha256']), (False, 3, digest(b'abc')))
            with connection(server) as client:
                client.sendall(b'POST /api/health HTTP/1.1\r\nHost: local\r\nContent-Length: 0\r\n'
                               b'Transfer-Encoding: chunked\r\nX-R07-Case: framing\r\n\r\n')
                response = http.client.HTTPResponse(client)
                response.begin()
                self.assertEqual(response.status, 400)
                response.read()
            bad = record(server, 'status', 'framing')
            self.assertEqual(bad['framing'], 'invalid')
            self.assertFalse(bad['complete'])

    def test_ordered_frame_metadata_no_raw_content_or_identifiers(self):
        boundary = 'r07-12345'
        marker = 'SYNTHETIC-MARKER-NOT-IN-RECEIPT'
        parts = [('challengeId', None, marker.encode()), ('frames', 'one.jpg', b'first-frame'),
                 ('frames', 'two.jpg', b'second-frame'), ('frames', 'three.jpg', b'third-frame')]
        headers = {'Content-Type': f'multipart/form-data; boundary={boundary}', 'Cookie': marker,
                   'X-Real-IP': '127.0.0.1', 'X-Forwarded-For': marker, 'Forwarded': marker,
                   'X-Forwarded-Proto':'https', 'X-Trace-Id':'f' * 32}
        pieces = []
        for name, filename, body in parts:
            disposition = f'Content-Disposition: form-data; name="{name}"'
            if filename:
                disposition += f'; filename="{filename}"\r\nContent-Type: image/jpeg'
            pieces += [f'--{boundary}\r\n{disposition}\r\n\r\n'.encode(), body, b'\r\n']
        raw = b''.join(pieces) + f'--{boundary}--\r\n'.encode()
        with serve() as server:
            status, _, _ = request(server, 'multipart', raw, path='/api/auth/face/login?' + marker, headers=headers)
            self.assertEqual(status, 200)
            row = record(server, 'complete')
        self.assertEqual(row['route'], '/api/auth/face/login')
        self.assertEqual(row['sha256'], digest(raw))
        self.assertTrue(row['multipart']['valid'])
        self.assertEqual(row['headers'], {'realIp':'127.0.0.1', 'forwardedFor':None, 'forwardedPresent':True,
                         'forwardedProto':'https', 'traceId':'f' * 32, 'contentType':'multipart/form-data',
                         'contentTypeSha256':digest(headers['Content-Type'].encode())})
        meta = row['multipart']['parts']
        self.assertEqual(meta[0], {'kind':'field', 'index':None, 'bytes':len(marker), 'sha256':None})
        self.assertEqual([p['index'] for p in meta[1:]], [0, 1, 2])
        self.assertEqual([p['sha256'] for p in meta[1:]], [digest(p[2]) for p in parts[1:]])
        projected = json.dumps(row)
        for raw_text in (marker, boundary, 'one.jpg', 'first-frame', 'challengeId'):
            self.assertNotIn(raw_text, projected)

    def test_large_response_and_redirects(self):
        with serve() as server:
            code, headers, body = request(server, 'large', b'synthetic', fault='large')
            self.assertEqual((code, int(headers['Content-Length']), len(body)), (200, 4 * agent.MIB, 4 * agent.MIB))
            self.assertEqual(digest(body), digest(b'Z' * (4 * agent.MIB)))
            for status in (301, 302, 307):
                code, headers, _ = request(server, 'redirect-' + str(status), b'redirect-probe', str(status))
                self.assertEqual(code, status)
                self.assertEqual(headers['Location'], 'http://face_backend/api/target/' + str(status))
                self.assertEqual(record(server, 'complete', 'redirect-' + str(status))['method'], 'POST')

    def test_four_mib_material_request_reports_exact_body_digest(self):
        material = b'M' * (4 * agent.MIB)
        body = b'--big\r\nContent-Disposition: form-data; name="file"; filename="material.bin"\r\n\r\n' + material + b'\r\n--big--\r\n'
        with serve() as server:
            status, _, _ = request(server, 'material', body, path='/api/applications/7/materials',
                                   headers={'Content-Type':'multipart/form-data; boundary=big'})
            self.assertEqual(status, 200)
            row = record(server, 'complete')
        self.assertEqual((row['bytes'], row['sha256']), (len(body), digest(body)))
        self.assertEqual(row['route'], '/api/*')
        self.assertEqual(row['multipart']['parts'], [])  # bounded metadata parser did not retain the whole body

    def test_fault_receipts_distinguish_dropped_response_and_backup(self):
        with serve() as primary, serve(secondary=True) as secondary:
            with self.assertRaises(http.client.RemoteDisconnected):
                request(primary, 'drop', b'disconnect-on-complete', 'disconnect')
            row = record(primary, 'complete', 'drop')
            self.assertEqual((row['sha256'], row['aborted'], row['status']), (digest(b'disconnect-on-complete'), False, None))
            for status in (502, 503):
                self.assertEqual(request(primary, str(status), fault=str(status))[0], status)
                self.assertEqual(request(secondary, str(status), fault=str(status))[0], 200)
                self.assertEqual(record(secondary, 'complete', str(status))['fault'], 'normal')

    def test_hold_records_body_before_reply_and_can_be_released(self):
        with serve(timeout_seconds=1.8) as server, connection(server) as client:
            client.sendall(b'POST /api/auth/face/login HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\n'
                           b'X-R07-Case: held\r\nX-R07-Fault: hold\r\n\r\nbody')
            row = eventually(lambda: record(server, 'complete'))
            self.assertEqual(row['sha256'], digest(b'body'))
            client.settimeout(.05)
            with self.assertRaises(TimeoutError):
                client.recv(1)
            server.release.set()
            client.settimeout(1)
            response = http.client.HTTPResponse(client)
            response.begin()
            self.assertEqual(response.status, 200)
            response.read()

    def test_timeout_fault_is_not_released_by_hold_control(self):
        with serve(timeout_seconds=.4) as server, connection(server) as client:
            server.release.set()
            client.sendall(b'GET /api/health HTTP/1.1\r\nHost: local\r\n'
                           b'X-R07-Case: timeout\r\nX-R07-Fault: timeout\r\n\r\n')
            self.assertEqual(eventually(lambda: record(server, 'complete'))['fault'], 'timeout')
            client.settimeout(.06)
            with self.assertRaises(TimeoutError):
                client.recv(1)
            client.settimeout(1)
            response = http.client.HTTPResponse(client)
            response.begin()
            self.assertEqual(response.status, 200)
            response.read()


class AgentInputTests(unittest.TestCase):
    def test_rpc_payload_rejects_duplicate_keys_and_oversize(self):
        self.assertEqual(agent.json_input(io.BytesIO(b'{"full":false}')), {'full':False})
        with self.assertRaisesRegex(agent.Blocked, 'RPC_DUPLICATE_KEY'):
            agent.json_input(io.BytesIO(b'{"full":true,"full":false}'))
        with self.assertRaisesRegex(agent.Blocked, 'RPC_INPUT_SIZE'):
            agent.json_input(io.BytesIO(b' ' * (agent.MAX_RPC + 1)))

    def test_actual_render_inputs_and_mount_invariants_before_docker(self):
        repo = Path(__file__).resolve().parents[3]
        template = (repo / 'config/nginx/face-auth-https-linux-dual-isolated.conf.template').read_text('utf-8')
        config = template.replace('@@HTTPS_PORT@@', '8443').replace('@@WORKER_PROCESSES@@', '2')
        config = config.replace('@@UPSTREAM_1@@', 'r07a3-u1:18082').replace('@@UPSTREAM_2@@', 'r07a3-u2:18081')
        payload = {'hostPort':18443,'config':config,'dual':True,'primaryDown':True,
                   'certPem':'-----BEGIN CERTIFICATE-----\nY2VydA==\n-----END CERTIFICATE-----\n',
                   'keyPem':'-----BEGIN PRIVATE KEY-----\na2V5\n-----END PRIVATE KEY-----\n'}
        self.assertEqual(agent.start_params(payload)[-1], 2)
        with self.assertRaisesRegex(agent.Blocked, 'START_UPSTREAMS'):
            agent.start_params({**payload, 'config':config.replace('r07a3-u1:18082', '127.0.0.1:8870')})
        with self.assertRaisesRegex(agent.Blocked, 'START_CONFIG_SHAPE'):
            agent.start_params({**payload, 'config':config + '\ninclude /etc/nginx/conf.d/*.conf;\n'})


class AccessLogTests(unittest.TestCase):
    def row(self, upstream='face_backend', status='502', elapsed='0.002'):
        return agent.encoded({'time':'2026-12-10T00:00:00+00:00','method':'POST','status':502,
                              'requestTime':.002,'traceId':'a' * 32,'upstream':upstream,
                              'upstreamStatus':status,'upstreamTime':elapsed}) + b'\n'

    def test_access_text_accepts_nginx_group_ip_peers_and_no_dispatch(self):
        text = b''.join(self.row(*row) for row in (
            ('face_backend', '502', '0.002'), ('172.16.0.3:18081', '503', '0.001'),
            ('[2001:db8::2]:18081', '200', '0.004'),
            ('172.16.0.3:18081, [::ffff:172.16.0.4]:18081', '502, 200', '-, 0.015'),
            ('', '-', ''), ('-', '', '-'),
        ))
        with patch.object(agent, 'docker', return_value=text):
            self.assertEqual(agent.access_text('nginx-id'), text.decode('ascii'))

    def test_access_text_rejects_ambiguous_peers_counts_and_secret_bait(self):
        bad_rows = (
            (self.row('172.16.0.3:18081, [::1]:18081', '502', '-, 0.015'), 'ACCESS_LOG_SCHEMA'),
            (self.row('172.16.0.3:18081', '502', '0.002, 0.003'), 'ACCESS_LOG_SCHEMA'),
            (self.row('', '502', '-'), 'ACCESS_LOG_SCHEMA'),
            (self.row('172.16.0.999:18081'), 'ACCESS_LOG_SCHEMA'),
            (self.row('[2001:::1]:18081'), 'ACCESS_LOG_SCHEMA'),
            (self.row('[::1]:65536'), 'ACCESS_LOG_SCHEMA'),
            (self.row('example.test:18081'), 'ACCESS_LOG_SCHEMA'),
            (self.row(None), 'ACCESS_LOG_SCHEMA'),
            (self.row().replace(b'{', b'{"upstream":"-",', 1), 'ACCESS_LOG_DUPLICATE'),
            (self.row('Authorization: Bearer R07A3-SENTINEL-FAKE'), 'ACCESS_LOG_UNSAFE'),
        )
        for row, code in bad_rows:
            with self.subTest(row=row), patch.object(agent, 'docker', return_value=row):
                with self.assertRaisesRegex(agent.Blocked, code):
                    agent.access_text('nginx-id')


class MockedLinuxDriverTests(unittest.TestCase):
    RUN_ID = 'a' * 16
    CONTAINER_ID = 'b' * 64

    def keys(self):
        return {'runId':self.RUN_ID,'uid':1000,'gid':1000,'nonce':'1' * 64,'removing':None,
                'owned':{'nginx':self.CONTAINER_ID}}

    def test_docker_args_are_scoped_to_exact_host_daemon_and_role(self):
        path = Path('/tmp/yixun-r07a3-' + self.RUN_ID)
        state = self.keys()
        args = agent.container_args(path, state, 'watcher', 'none')
        self.assertEqual(args[:5], ['container','create','--pull=never','--name',path.name + '-watcher'])
        for flag, value in (('--user','1000:1000'),('--network','none'),('--cpus','0.25'),('--memory','64m'),('--pids-limit','32')):
            self.assertEqual(args[args.index(flag) + 1], value)
        self.assertIn('com.yixun.r07a3.managed=true', args)
        self.assertIn('com.yixun.r07a3.run=' + self.RUN_ID, args)
        self.assertIn('com.yixun.r07a3.nonce=' + state['nonce'], args)
        self.assertNotIn('--publish', args)
        with patch.object(agent, 'external', return_value=b'') as command:
            agent.docker('TEST', *args)
        self.assertEqual(command.call_args.args[1][:4], ['docker','--host=unix:///var/run/docker.sock','container','create'])

    def test_nginx_launch_directs_startup_errors_to_mounted_tmpfs(self):
        path = Path('/tmp/yixun-r07a3-' + self.RUN_ID)
        network, volume = (agent.resource_name(path, name) for name in ('network', 'volume'))
        args = agent.nginx_container_args(path, self.keys(), network, volume)
        self.assertEqual(args[args.index('--entrypoint'):],
                         ['--entrypoint', '/usr/sbin/nginx', agent.NGINX, '-e', agent.LOGS + '/error.log',
                          '-c', agent.CONF, '-g', 'daemon off;'])
        self.assertIn(agent.LOGS + ':' + agent.tmpfs(8, 1000, 1000), args)

    def test_mount_stub_allowlist_only_contains_exact_targets_and_parents(self):
        observations = {
            'setup': ['A /watch'],
            'watcher': ['C /run', 'A /run/r07-control', 'A /watch', 'A /agent.py'],
            'nginx': ['C /etc', 'A /etc/r07a3', 'A /etc/r07a3/nginx.conf', 'A /etc/r07a3/tls',
                      'A /etc/r07a3/tls/server.crt', 'A /etc/r07a3/tls/server.key', 'C /run',
                      'A /run/r07a3', 'A /run/r07a3/logs', 'A /run/r07a3/runtime', 'A /run/r07a3/temp'],
            'primary': ['A /agent.py', 'A /run/r07-control', 'C /run'],
            'secondary': ['A /agent.py', 'A /run/r07-control', 'C /run'],
        }
        for role, diff in observations.items():
            with self.subTest(role=role), patch.object(agent, 'docker', return_value=('\n'.join(diff) + '\n').encode()):
                allowed = agent.allowed_mount_stub_diff(agent.MOUNT_STUB_TARGETS[role])
                self.assertTrue(set(diff) <= allowed)
                self.assertTrue(allowed.isdisjoint({'C /', 'A /tmp/x', 'C /etc/nginx/nginx.conf',
                                                   'D /watch', 'A /var/cache/nginx/x', 'C /agent.py'}))
                self.assertEqual(agent.checked_container_diff(self.CONTAINER_ID, role), sorted(diff))
        self.assertEqual(agent.allowed_mount_stub_diff({agent.WATCH}), {'A /watch'})
        for row in ('A /tmp/x', 'D /watch', 'C /watch'):
            with self.subTest(row=row), patch.object(agent, 'docker', return_value=row.encode()):
                with self.assertRaisesRegex(agent.Blocked, 'SETUP_WRITABLE_LAYER'):
                    agent.checked_container_diff(self.CONTAINER_ID, 'setup', 'SETUP_WRITABLE_LAYER')

    def test_runtime_diff_rejects_even_whitelisted_additions_and_missing_baseline(self):
        state = {**self.keys(), 'baselineDiff': {'nginx':['A /etc/r07a3/tls', 'C /etc']}}
        with patch.object(agent, 'docker', return_value=b'C /etc\nA /etc/r07a3/tls\n'):
            self.assertEqual(agent.runtime_container_diff(self.CONTAINER_ID, state, 'nginx'),
                             state['baselineDiff']['nginx'])
            with self.assertRaisesRegex(agent.Blocked, 'CONTAINER_WRITABLE_LAYER_CHANGED'):
                agent.runtime_container_diff(self.CONTAINER_ID, self.keys(), 'nginx')
        for actual in (b'C /etc\nA /etc/r07a3/tls\nA /run/r07a3/logs\n', b'C /etc\n',
                       b'A /etc\nA /etc/r07a3/tls\n', b'C /etc\nA /etc/r07a3/tls\nA /var/cache/nginx/x\n'):
            with self.subTest(actual=actual), patch.object(agent, 'docker', return_value=actual):
                with self.assertRaisesRegex(agent.Blocked, 'CONTAINER_WRITABLE_LAYER_CHANGED'):
                    agent.runtime_container_diff(self.CONTAINER_ID, state, 'nginx')

    def test_container_stop_waits_for_exited_state_and_zero_pid(self):
        path = Path('/tmp/yixun-r07a3-' + self.RUN_ID)
        views = [{'status':'running', 'pid':120}, {'status':'running', 'pid':120},
                 {'status':'exited', 'pid':120}, {'status':'exited', 'pid':0}]
        with patch.object(agent, 'check_ownership') as owned, patch.object(agent, 'inspect_docker', side_effect=views) as inspect, \
             patch.object(agent, 'docker', return_value=self.CONTAINER_ID.encode()) as docker, patch.object(agent.time, 'sleep'):
            agent.stop_container(path, self.keys(), 'nginx', self.CONTAINER_ID)
            docker.assert_called_once_with('CONTAINER_STOP', 'container', 'stop', '--timeout', '4', self.CONTAINER_ID)
            self.assertEqual(owned.call_count, 2)
            self.assertEqual(inspect.call_count, 4)
        for status in ('exited', 'created'):
            with self.subTest(status=status), patch.object(agent, 'check_ownership'), \
                 patch.object(agent, 'inspect_docker', return_value={'status':status, 'pid':0}), patch.object(agent, 'docker') as docker:
                agent.stop_container(path, self.keys(), 'nginx', self.CONTAINER_ID)
                docker.assert_not_called()

    def test_container_stop_blocks_if_exit_receipt_never_arrives(self):
        path = Path('/tmp/yixun-r07a3-' + self.RUN_ID)
        with patch.object(agent, 'check_ownership'), patch.object(agent, 'inspect_docker', return_value={'status':'running', 'pid':120}), \
             patch.object(agent, 'docker', return_value=self.CONTAINER_ID.encode()) as docker, \
             patch.object(agent.time, 'sleep'), patch.object(agent.time, 'monotonic', side_effect=[0, 0, 3]):
            with self.assertRaisesRegex(agent.Blocked, 'CONTAINER_STOP_VERIFY'):
                agent.stop_container(path, self.keys(), 'nginx', self.CONTAINER_ID)
            docker.assert_called_once_with('CONTAINER_STOP', 'container', 'stop', '--timeout', '4', self.CONTAINER_ID)

    def test_container_stop_rejects_stdout_other_than_exact_container_id(self):
        path = Path('/tmp/yixun-r07a3-' + self.RUN_ID)
        warning = b'Flag --time has been deprecated, use --timeout instead\n'
        for stdout in (b'c' * 64 + b'\n', warning + self.CONTAINER_ID.encode() + b'\n'):
            with self.subTest(stdout=stdout), patch.object(agent, 'check_ownership'), \
                 patch.object(agent, 'inspect_docker', return_value={'status':'running', 'pid':120}) as inspect, \
                 patch.object(agent, 'docker', return_value=stdout) as docker:
                with self.assertRaisesRegex(agent.Blocked, '^CONTAINER_STOP_RECEIPT$'):
                    agent.stop_container(path, self.keys(), 'nginx', self.CONTAINER_ID)
                docker.assert_called_once_with('CONTAINER_STOP', 'container', 'stop', '--timeout', '4', self.CONTAINER_ID)
                self.assertEqual(inspect.call_count, 1)

    def test_container_main_handles_sigterm_with_clean_exit(self):
        for args in (['watcher'], ['upstream', 'primary'], ['upstream', 'secondary']):
            with self.subTest(args=args), patch.object(agent, 'TempSampler'), patch.object(agent, 'SyntheticServer'), \
                 patch.object(agent, 'control_listener'), patch.object(agent.signal, 'signal') as sig, \
                 patch.object(agent.os, '_exit') as clean_exit:
                self.assertEqual(agent.main(args), 0)
                sig.assert_called_once()
                signum, handler = sig.call_args.args
                self.assertEqual(signum, agent.signal.SIGTERM)
                handler(signum, None)
                clean_exit.assert_called_once_with(0)

    def test_cleanup_blocks_foreign_formal_resource_even_when_tagged(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / ('yixun-r07a3-' + self.RUN_ID)
            path.mkdir()
            marked = {('container', path.name + '-nginx'): self.CONTAINER_ID,
                      ('container', agent.FORMAL):'c' * 64}
            with patch.object(agent, 'locked_run', return_value=nullcontext()), \
                 patch.object(agent, 'load_state', return_value=self.keys()), \
                 patch.object(agent, 'resources_matching', return_value=marked), \
                 patch.object(agent, 'retire') as retire, patch.object(agent, 'docker') as docker:
                with self.assertRaisesRegex(agent.Blocked, 'FOREIGN_RUN_RESOURCE'):
                    agent.cleanup_run(path)
                retire.assert_not_called()
                docker.assert_not_called()
            self.assertTrue(path.is_dir())

    def test_cleanup_refuses_id_replacement_and_bad_ownership_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / ('yixun-r07a3-' + self.RUN_ID)
            path.mkdir()
            marked = {('container', path.name + '-nginx'):'c' * 64}
            with patch.object(agent, 'locked_run', return_value=nullcontext()), \
                 patch.object(agent, 'load_state', return_value=self.keys()), \
                 patch.object(agent, 'resources_matching', return_value=marked), \
                 patch.object(agent, 'docker') as docker:
                with self.assertRaisesRegex(agent.Blocked, 'DOCKER_IDENTITY_CHANGED'):
                    agent.cleanup_run(path)
                docker.assert_not_called()
            state = self.keys()
            good = agent.labels(state, 'nginx')
            missing_or_tampered = (('managed',None), ('run','wrong'), ('nonce','2'*64), ('role','primary'))
            name = '/' + path.name + '-nginx'
            for suffix, value in missing_or_tampered:
                with self.subTest(suffix=suffix):
                    receipt = {'id':self.CONTAINER_ID,'name':name,'labels':{**good, 'com.yixun.r07a3.' + suffix:value}}
                    with patch.object(agent, 'inspect_docker', return_value=receipt):
                        with self.assertRaisesRegex(agent.Blocked, 'DOCKER_OWNERSHIP'):
                            agent.check_ownership(path, state, 'nginx', self.CONTAINER_ID)
            for identity, resource_name in (('c' * 64, name), (self.CONTAINER_ID, '/' + agent.FORMAL)):
                with patch.object(agent, 'inspect_docker', return_value={'id':identity,'name':resource_name,'labels':good}):
                    with self.assertRaisesRegex(agent.Blocked, 'DOCKER_OWNERSHIP'):
                        agent.check_ownership(path, state, 'nginx', self.CONTAINER_ID)

    def test_preflight_rejects_low_memory_and_disk_before_mutation(self):
        port_probe = Mock(side_effect=AssertionError('must stop before checking ports'))
        daemon_facts = {'root':'/var/lib/docker','os':'linux','arch':'x86_64','cgroupVersion':'2',
                        'security':['name=seccomp,profile=builtin']}

        def read(path, *_):
            return {'/proc/swaps':'header\n','/etc/os-release':'ID=ubuntu\n',
                    '/proc/meminfo':f'MemAvailable: {available_kb} kB\n'}[str(path).replace('\\','/')]

        def external(code, args):
            return b'' if code == 'HOST_SWAPON' else b'Mem: 2100000000 100000000 2000000000 0 0 2000000000\n'

        with patch.object(agent, 'check_host', return_value=(1000,1000)), \
             patch.object(agent, 'os') as os_fake, patch.object(agent, 'external', side_effect=external), \
             patch.object(agent, 'docker', return_value=agent.encoded(daemon_facts)) as docker, \
             patch.object(agent.Path, 'read_text', read), patch.object(agent.Path, 'is_file', return_value=True), \
             patch.object(agent.Path, 'is_dir', return_value=True), patch.object(agent.Path, 'is_absolute', return_value=True), \
             patch.object(agent, 'formal_state', port_probe):
            os_fake.uname.return_value.machine = 'x86_64'
            available_kb = 100 * 1024
            with self.assertRaisesRegex(agent.Blocked, 'HOST_MEMORY_HEADROOM'):
                agent.preflight()
            docker.assert_not_called()
            available_kb = 1700 * 1024
            os_fake.statvfs.return_value.f_bavail = 1024
            os_fake.statvfs.return_value.f_frsize = 4096
            with self.assertRaisesRegex(agent.Blocked, 'HOST_DISK_HEADROOM'):
                agent.preflight()
            self.assertEqual(docker.call_args.args[:3], ('DOCKER_DAEMON_INFO','info','--format'))
            port_probe.assert_not_called()

    def test_cgroup_malformed_or_unbounded_values_fail_closed(self):
        raw = b'268435456\n0\n100000 100000\n64\n7471104\n9273344\n0\nlow 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n'
        with patch.object(agent, 'docker', return_value=raw):
            result = agent.cgroup_data(self.CONTAINER_ID)
        self.assertEqual(result['memoryPeak'], 9273344)
        self.assertEqual(result['memorySwapCurrent'], 0)
        for invalid in (raw.replace(b'268435456', b'max'), raw.replace(b'oom_kill 0',b'oom 0'),
                        raw.replace(b'100000 100000', b'max 100000')):
            with patch.object(agent, 'docker', return_value=invalid):
                with self.assertRaisesRegex(agent.Blocked, 'CONTAINER_CGROUP_SHAPE'):
                    agent.cgroup_data(self.CONTAINER_ID)

    def test_daemon_and_listener_receipts_keep_only_permitted_metadata(self):
        secret = 'SHOULD-NOT-APPEAR'
        declaration = {'log-driver':'json-file','live-restore':True,'registry-mirrors':[secret],
                       'log-opts':{'max-file':'2','max-size':'256k','aws-secret-access-key':secret}}
        projected = agent.daemon_projection(agent.encoded(declaration))
        self.assertEqual(projected, {'present':True,'liveRestore':True,'logDriver':'json-file',
                                    'logOptions':{'max-size':'256k','max-file':'2'},'otherLogOptionCount':1})
        original = b'LISTEN 0 4096 192.0.2.9:22 0.0.0.0:*\nLISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*\n'
        for inventory, predicate in ((original, self.assertEqual),
                (original.replace(b'0 4096', b'12 512'), self.assertEqual),
                (original.replace(b'192.0.2.9:22', b'192.0.2.9:443'), self.assertNotEqual)):
            with patch.object(agent, 'external', return_value=original) as ext_base:
                baseline = agent.listener_receipt()
            ext_base.assert_called_once_with('HOST_LISTENER_INVENTORY', ['ss', '-H', '-l', '-t', '-n'])
            with patch.object(agent, 'external', return_value=inventory):
                now = agent.listener_receipt()
            self.assertEqual(now['count'], 2)
            predicate(now['sha256'], baseline['sha256'])
            self.assertNotIn('192.0.2.9', json.dumps(now))

    def test_inotify_binary_events_include_quiet_positive_and_overflow_controls(self):
        sampler = agent.TempSampler.__new__(agent.TempSampler)
        sampler.fd = 10
        sampler.lock = threading.Lock()
        sampler.watches = {1:Path('/watch')}
        sampler.state = {'events':dict.fromkeys(agent.TempSampler.EVENT_BITS.values(), 0),
                         'fileEvents':0,'healthy':True,'overflow':False}

        def event(mask, name=b'', wd=1):
            padded = (name + b'\x00' * (16 - len(name))) if name else b''
            return struct.pack('iIII', wd, mask, 0, len(padded)) + padded

        def ingest(*events):
            with patch.object(agent.os, 'read', side_effect=[b''.join(events), BlockingIOError()]):
                sampler.drain()
            return sampler.snapshot()

        quiet = ingest(event(0x40000000 | 0x100, b'client'), event(0x20))
        self.assertEqual(quiet['fileEvents'], 0)
        positive = ingest(event(0x100 | 0x20,b'file-name'), event(0x2,b'file-name'), event(0x200,b'file-name'))
        self.assertEqual(positive['fileEvents'], 3)
        self.assertEqual([positive['events'][name] for name in ('create','open','write','delete')], [1,1,1,1])
        self.assertNotIn('file-name', json.dumps(positive))
        overflow = ingest(event(0x4000,wd=-1), event(0x8000))
        self.assertFalse(overflow['healthy'])
        self.assertTrue(overflow['overflow'])
        self.assertEqual(sampler.watches, {})


@unittest.skipUnless(sys.platform == 'linux', 'Linux inotify is unavailable on this host')
class TempSamplerTests(unittest.TestCase):
    def test_transient_file_events_remain_after_file_is_gone(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            for name in agent.TempSampler.AREAS:
                (path / name).mkdir()
            sampler = agent.TempSampler(path)
            try:
                baseline = sampler.snapshot()
                self.assertEqual(baseline['watchedDirectories'], 6)
                self.assertEqual((baseline['fileEvents'], baseline['peakFiles']), (0, 0))
                file = path / 'client' / 'synthetic'
                file.write_bytes(b'Z' * 32768)
                sampler.sample()
                file.unlink()
                sampler.drain()
                sampler.sample()
                observed = sampler.snapshot()
                self.assertEqual((observed['peakFiles'], observed['finalFiles']), (1, 0))
                self.assertGreater(observed['events']['write'], 0)
                self.assertGreater(observed['events']['delete'], 0)
                self.assertGreaterEqual(observed['peakFileBytes'], 32768)
                self.assertFalse(observed['overflow'])
            finally:
                agent.os.close(sampler.fd)


if __name__ == '__main__':
    unittest.main()
