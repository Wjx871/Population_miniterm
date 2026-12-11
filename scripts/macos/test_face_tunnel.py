"""Offline regression tests; no SSH process, socket, or project service is started."""

import base64
from contextlib import ExitStack, nullcontext, redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import stat
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import face_tunnel as subject


TOKEN = "ab" * 32  # Synthetic.
PRIVATE_IP = "100.105.79.96"
PUBLIC_IP = "20.247.49.90"
PUBLIC_KEY = base64.b64encode(b"\0\0\0\x0bssh-ed25519\0\0\0\x20" + bytes(range(32))).decode()
LOCAL_DB = {
    "MYSQL_PORT": "3307",
    "DB_URL": "jdbc:mysql://127.0.0.1:3307/population_miniterm_local?useUnicode=true",
    "POLICY_RAG_ENABLED": "true",
    "DB_USERNAME": "app",
}
MASTER_KEY = b"m" * 32  # Synthetic, as are the rate limit and previous keys.
RATE_KEY = b"r" * 32
LEGACY_KEYS = {
    "FACE_TEMPLATE_KEY_VERSION": "r02.prod:legacy-02",
    "FACE_TEMPLATE_MASTER_KEY": MASTER_KEY.hex().upper(),
    "FACE_RATE_LIMIT_KEY": base64.b64encode(RATE_KEY).decode().rstrip("="),
}
PREVIOUS = {"FACE_TEMPLATE_PREVIOUS_KEYS": "legacy-01=" + (b"p" * 32).hex()}
FRESH = {"FACE_AUTH_LOCAL_DB_FRESH": "true"}
DEFAULT_ENV = {**LOCAL_DB, **LEGACY_KEYS}


class TunnelTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        enter = stack.enter_context
        temp = enter(tempfile.TemporaryDirectory(prefix="face tunnel test "))
        self.root = Path(temp)
        self.tunnel = subject.Tunnel(self.root)
        self.tunnel.tmp.mkdir()
        self.tunnel.identity.parent.mkdir()
        self.state = {"pid": 432, "started": "Tue Dec  1 12:34:56 2026", "host": PRIVATE_IP}
        enter(patch.object(subject.subprocess, "run",
                                       side_effect=AssertionError("Unexpected real command")))
        enter(patch.object(subject.subprocess, "Popen",
                                       side_effect=AssertionError("Unexpected real process")))
        enter(patch.object(subject.socket, "socket",
                                       side_effect=AssertionError("Unexpected real socket")))
        self.stdout = enter(redirect_stdout(io.StringIO()))
        self.stderr = enter(redirect_stderr(io.StringIO()))
        enter(patch.dict(os.environ, DEFAULT_ENV, clear=True))
        # Windows provides neither O_NOFOLLOW nor POSIX mode enforcement.
        # Real file creation / persistence is still exercised; file mode rules
        # are verified independently via synthetic fstat results below.
        if os.name == "nt":
            enter(patch.object(subject, "read_file", side_effect=lambda p, *a: p.read_bytes()))
            enter(patch.object(subject.os, "fchmod", create=True))
        self.tunnel.tmp.chmod(0o700)
        self.tunnel.identity.parent.chmod(0o700)

    def write(self, path, content):
        path.write_text(content, encoding="ascii")
        path.chmod(0o600)

    def authorization(self):
        self.write(self.tunnel.identity, "synthetic-key")
        self.write(self.tunnel.known, f"{PRIVATE_IP} ssh-ed25519 {PUBLIC_KEY}\n")

    def test_local_keys_once_then_reuse_and_preserve_existing_invalid_keyfile(self):
        with patch.object(self.tunnel, "enable", return_value=TOKEN):
            with patch.dict(os.environ, {**LOCAL_DB, **FRESH}, clear=True):
                self.tunnel.start()
            before = self.tunnel.keyfile.read_bytes()
            first = dict(line.split("=", 1) for line in before.decode("ascii").splitlines())
            runtime = self.tunnel.runtime.read_bytes()
            for line in before.splitlines():
                self.assertIn(line, runtime.splitlines())
            with patch.dict(os.environ, LOCAL_DB, clear=True), patch.object(
                subject.secrets, "token_bytes"
            ) as generate:
                self.tunnel.start()
                generate.assert_not_called()
            self.assertEqual(runtime, self.tunnel.runtime.read_bytes())
        for name in subject.LOCAL_KEY_NAMES:
            self.assertEqual(32, len(base64.b64decode(first[name], validate=True)))
        self.assertNotEqual(*(first[name] for name in subject.LOCAL_KEY_NAMES))
        self.assertEqual("v1", first["FACE_TEMPLATE_KEY_VERSION"])
        self.assertEqual(before, self.tunnel.keyfile.read_bytes())
        if os.name != "nt":
            self.assertEqual(0o600, stat.S_IMODE(self.tunnel.keyfile.stat().st_mode))
        self.write(self.tunnel.keyfile, "FACE_TEMPLATE_KEY_VERSION=unknown\n")
        with self.assertRaises(subject.Disabled):
            subject.local_keys(self.tunnel.keyfile, {**LEGACY_KEYS, **FRESH})
        self.assertEqual("FACE_TEMPLATE_KEY_VERSION=unknown", self.tunnel.keyfile.read_text().strip())

    def test_complete_legacy_environment_goes_to_backend_without_copying_keys(self):
        env = {**DEFAULT_ENV, **PREVIOUS, **FRESH}
        with patch.dict(os.environ, env, clear=True), patch.object(self.tunnel, "enable", return_value=TOKEN):
            self.tunnel.start()
            self.assertEqual(env, dict(os.environ))
        self.assertFalse(self.tunnel.keyfile.exists())
        runtime = self.tunnel.runtime.read_text()
        self.assertIn("FACE_AUTH_ENABLED=true", runtime)
        self.assertNotIn("FACE_TEMPLATE_", runtime)
        self.assertNotIn("FACE_RATE_LIMIT_KEY", runtime)

    def test_legacy_keyfile_preserves_bytes_and_matches_partial_environment_by_material(self):
        self.write(self.tunnel.keyfile, subject.as_env(LEGACY_KEYS).decode("ascii"))
        before = self.tunnel.keyfile.read_bytes()
        partial = {
            "FACE_TEMPLATE_MASTER_KEY": base64.b64encode(MASTER_KEY).decode().rstrip("="),
        }
        env = {**LOCAL_DB, **PREVIOUS, **partial}
        with patch.dict(os.environ, env, clear=True), patch.object(self.tunnel, "enable", return_value=TOKEN):
            self.tunnel.start()
            self.assertEqual(env, dict(os.environ))
        runtime = self.tunnel.runtime.read_text()
        self.assertIn("FACE_AUTH_ENABLED=true", runtime)
        self.assertIn("FACE_TEMPLATE_KEY_VERSION=" + LEGACY_KEYS["FACE_TEMPLATE_KEY_VERSION"], runtime)
        self.assertIn("FACE_RATE_LIMIT_KEY=" + LEGACY_KEYS["FACE_RATE_LIMIT_KEY"], runtime)
        self.assertNotIn("FACE_TEMPLATE_MASTER_KEY", runtime)
        self.assertNotIn("FACE_TEMPLATE_PREVIOUS_KEYS", runtime)
        self.assertEqual(before, self.tunnel.keyfile.read_bytes())

    def test_conflicting_or_invalid_environment_with_keyfile_disables_face_and_keeps_file(self):
        self.write(self.tunnel.keyfile, subject.as_env(LEGACY_KEYS).decode("ascii"))
        before = self.tunnel.keyfile.read_bytes()
        for override in (
            {"FACE_TEMPLATE_KEY_VERSION": "legacy-03"},
            {"FACE_TEMPLATE_MASTER_KEY": (b"x" * 32).hex()},
            {"FACE_RATE_LIMIT_KEY": ""},
        ):
            env = {**LOCAL_DB, **FRESH, **override}
            with self.subTest(override=override), patch.dict(os.environ, env, clear=True), \
                    patch.object(self.tunnel, "enable") as enable:
                self.tunnel.start()
                enable.assert_not_called()
                self.assertEqual(env, dict(os.environ))
                self.assertEqual(subject.as_env(subject.DISABLED), self.tunnel.runtime.read_bytes())
                self.assertEqual(before, self.tunnel.keyfile.read_bytes())

    def test_missing_or_invalid_environment_cannot_generate_for_an_existing_db(self):
        for override in (
            {},
            {"FACE_AUTH_LOCAL_DB_FRESH": "TRUE"},
            {**FRESH, **PREVIOUS},
            {**FRESH, "FACE_TEMPLATE_KEY_VERSION": LEGACY_KEYS["FACE_TEMPLATE_KEY_VERSION"]},
            {**LEGACY_KEYS, **FRESH, "FACE_RATE_LIMIT_KEY": RATE_KEY.hex()},
            {**LEGACY_KEYS, **FRESH, "FACE_TEMPLATE_KEY_VERSION": "-invalid"},
            {**LEGACY_KEYS, **FRESH, "FACE_RATE_LIMIT_KEY": base64.b64encode(MASTER_KEY).decode()},
        ):
            env = {**LOCAL_DB, **override}
            with self.subTest(override=override), patch.dict(os.environ, env, clear=True), \
                    patch.object(self.tunnel, "enable") as enable:
                self.tunnel.start()
                enable.assert_not_called()
                self.assertEqual(env, dict(os.environ))
                self.assertEqual(subject.as_env(subject.DISABLED), self.tunnel.runtime.read_bytes())
                self.assertFalse(self.tunnel.keyfile.exists())
        self.assertIn("FACE_AUTH_LOCAL_DB_FRESH=true", self.stderr.getvalue())

    def test_permission_rejects_readable_by_others_hardlinks_and_wrong_uid(self):
        permitted = dict(st_mode=stat.S_IFREG | 0o600, st_uid=501, st_nlink=1)
        with patch.object(subject.os, "geteuid", return_value=501, create=True):
            for change in ({}, {"st_mode": stat.S_IFREG | 0o644},
                           {"st_nlink": 2}, {"st_uid": 502}, {"st_mode": stat.S_IFIFO | 0o600}):
                with self.subTest(change=change), patch.object(
                    subject.os, "fstat", return_value=SimpleNamespace(**{**permitted, **change})
                ):
                    if change:
                        with self.assertRaises(subject.Disabled):
                            subject.private_file(5)
                    else:
                        subject.private_file(5)

    def test_missing_authorization_disables_both_flags_replacing_stale_ready_env(self):
        self.write(self.tunnel.runtime, "FACE_AUTH_ENABLED=true\nFACE_AUTH_SERVICE_AVAILABLE=true\n")
        self.tunnel.start()
        env = self.tunnel.runtime.read_text()
        self.assertIn("FACE_AUTH_ENABLED=false", env)
        self.assertIn("FACE_AUTH_SERVICE_AVAILABLE=false", env)
        self.assertNotIn("FACE_INTERNAL_TOKEN", env)
        self.assertIn("未找到授权", self.stderr.getvalue())
        self.assertEqual(DEFAULT_ENV, dict(os.environ))

    def test_known_hosts_accepts_one_pinned_ed25519_ip_only(self):
        for host in (PRIVATE_IP, PUBLIC_IP):
            self.write(self.tunnel.known, f"# comment\n{host} ssh-ed25519 {PUBLIC_KEY}\n")
            self.assertEqual(host, subject.pinned_host(self.tunnel.known))
        rejected = [
            "127.0.0.1", "example.test", f"{PRIVATE_IP},{PUBLIC_IP}", "*", f"[{PRIVATE_IP}]:22", "|1|x|y",
        ]
        for host in rejected:
            with self.subTest(host=host), self.assertRaises(subject.Disabled):
                self.write(self.tunnel.known, f"{host} ssh-ed25519 {PUBLIC_KEY}\n")
                subject.pinned_host(self.tunnel.known)
        for content in (
            f"{PRIVATE_IP} ssh-ed25519 {PUBLIC_KEY}\n{PUBLIC_IP} ssh-ed25519 {PUBLIC_KEY}\n",
            f"{PRIVATE_IP} ssh-ed25519 {PUBLIC_KEY}\n{PRIVATE_IP} ssh-ed25519 {PUBLIC_KEY}\n",
            f"{PRIVATE_IP} ssh-rsa {PUBLIC_KEY}\n",
            f"{PRIVATE_IP} ssh-ed25519 YWJj\n",
        ):
            with self.subTest(content=content), self.assertRaises(subject.Disabled):
                self.write(self.tunnel.known, content)
                subject.pinned_host(self.tunnel.known)

    def test_occupied_port_downgrades_without_ssh(self):
        self.authorization()
        with patch.object(subject, "port_free", return_value=False):
            self.tunnel.start()
        values = self.tunnel.runtime.read_text()
        self.assertIn("FACE_AUTH_ENABLED=false", values)
        self.assertIn("FACE_AUTH_SERVICE_AVAILABLE=false", values)
        self.assertIn("端口 18870 已被其他进程占用", self.stderr.getvalue())

    def test_darwin_procargs_parser_preserves_paths_with_spaces_and_excludes_environment(self):
        args = self.tunnel.forward_command(PRIVATE_IP)
        blob = (struct.pack("=i", len(args)) + subject.SSH.encode() + b"\0\0"
                + b"\0".join(arg.encode() for arg in args) + b"\0SSH_AUTH_SOCK=test\0")
        self.assertEqual((subject.SSH, args), subject.decode_darwin_argv(blob))
        self.assertIsNone(subject.decode_darwin_argv(blob[:20]))

    def test_owned_requires_pinned_executable_pid_exact_argv_and_same_start_time(self):
        expected = self.tunnel.forward_command(PRIVATE_IP)
        with patch.object(subject, "start_time", return_value=self.state["started"]) as started:
            with patch.object(subject, "darwin_argv", return_value=(subject.SSH, expected)):
                self.assertTrue(self.tunnel.owned(self.state))
                self.assertEqual([unittest.mock.call(432), unittest.mock.call(432)], started.call_args_list)
            sub_path = [arg + ".other" if arg == str(self.tunnel.identity) else arg for arg in expected]
            sub_forward = [arg + "0" if arg == subject.FORWARD else arg for arg in expected]
            for exe, args in (
                ("/tmp/ssh", expected), (subject.SSH, sub_path), (subject.SSH, sub_forward),
                (subject.SSH, [" ".join(expected)]), (subject.SSH, expected + ["unrelated"]),
            ):
                with self.subTest(exe=exe, args=args), patch.object(
                    subject, "darwin_argv", return_value=(exe, args)
                ):
                    self.assertFalse(self.tunnel.owned(self.state))
        with patch.object(subject, "start_time", side_effect=[self.state["started"], "reused later"]), \
                patch.object(subject, "darwin_argv", return_value=(subject.SSH, expected)):
            self.assertFalse(self.tunnel.owned(self.state))

    def test_stop_does_not_signal_a_foreign_or_reused_pid(self):
        self.write(self.tunnel.pidfile, "{}")
        with patch.object(self.tunnel, "state", return_value=self.state), \
                patch.object(subject, "start_time", return_value="different"), \
                patch.object(subject.os, "kill") as kill:
            self.tunnel.stop_process()
        kill.assert_not_called()
        self.assertFalse(self.tunnel.pidfile.exists())

    def test_stop_signals_owned_tunnel_and_removes_only_runtime_state(self):
        self.authorization()
        self.write(self.tunnel.pidfile, "{}")
        self.write(self.tunnel.runtime, "FACE_AUTH_ENABLED=false")
        self.write(self.tunnel.keyfile, "persistent")
        args = [str(self.root / "scripts/macos/face_tunnel.py"), str(self.root), "--stop"]
        with patch.object(subject.sys, "argv", args), patch.object(subject.sys, "platform", "darwin"), \
                patch.object(subject.os, "umask"), patch.object(subject.Tunnel, "exclusive", return_value=nullcontext()), \
                patch.object(subject.Tunnel, "state", return_value=self.state), \
                patch.object(subject, "start_time", side_effect=[self.state["started"], self.state["started"], None]), \
                patch.object(subject, "darwin_argv", return_value=(subject.SSH, self.tunnel.forward_command(PRIVATE_IP))), \
                patch.object(subject.os, "kill") as kill:
            self.assertEqual(0, subject.main())
        kill.assert_called_once_with(432, subject.signal.SIGTERM)
        self.assertFalse(self.tunnel.runtime.exists())
        self.assertFalse(self.tunnel.pidfile.exists())
        self.assertTrue(self.tunnel.keyfile.exists())
        self.assertTrue(self.tunnel.identity.exists())

    def test_success_reuses_exact_process_and_fetches_before_probing_both_paths(self):
        self.authorization()
        token_result = SimpleNamespace(returncode=0, stdout=(TOKEN + "\n").encode("ascii"))
        with patch.object(self.tunnel, "state", return_value=self.state), \
                patch.object(subject, "start_time", return_value=self.state["started"]), \
                patch.object(subject, "darwin_argv", return_value=(subject.SSH, self.tunnel.forward_command(PRIVATE_IP))), \
                patch.object(subject, "capture", return_value=token_result) as cmd, \
                patch.object(self.tunnel, "launch") as launch, \
                patch.object(subject, "listener_is_owned", return_value=True), \
                patch.object(subject, "probe", return_value=True) as probe:
            self.tunnel.start()
        launch.assert_not_called()
        self.assertEqual([
            unittest.mock.call("/internal/v1/health", "UP", TOKEN),
            unittest.mock.call("/internal/v1/ready", "READY", TOKEN),
        ], probe.call_args_list)
        ssh_args = cmd.call_args.args[0]
        self.assertEqual([subject.SSH, "-F", "/dev/null"], ssh_args[:3])
        self.assertEqual([f"{subject.ACCOUNT}@{PRIVATE_IP}", "get-face-token"], ssh_args[-2:])
        for option in ("StrictHostKeyChecking=yes", "BatchMode=yes", "IdentitiesOnly=yes",
                       "HostKeyAlgorithms=ssh-ed25519", "ForwardAgent=no", "GlobalKnownHostsFile=/dev/null"):
            self.assertIn(option, ssh_args)
        self.assertNotIn(TOKEN, " ".join(ssh_args) + self.stdout.getvalue() + self.stderr.getvalue())
        runtime_lines = self.tunnel.runtime.read_text().splitlines()
        for expected in ("FACE_AUTH_ENABLED=true", "FACE_AUTH_SERVICE_AVAILABLE=true",
                         "FACE_INFERENCE_BASE_URL=http://127.0.0.1:18870", "FACE_INTERNAL_TOKEN=" + TOKEN,
                         "FACE_MODEL_BUNDLE_VERSION=r02-bundle-v1",
                         "FACE_PREPROCESS_VERSION=r02-bgr112-sface-minifas80-v1",
                         "FACE_POLICY_VERSION=r02-policy-v1"):
            self.assertIn(expected, runtime_lines)
        self.assertEqual(DEFAULT_ENV, dict(os.environ))
        if os.name != "nt":
            self.assertEqual(0o600, stat.S_IMODE(self.tunnel.runtime.stat().st_mode))

    def test_unowned_listener_never_receives_token_and_new_failed_tunnel_is_stopped(self):
        self.authorization()
        token_result = SimpleNamespace(returncode=0, stdout=TOKEN.encode())
        with patch.object(subject, "capture", return_value=token_result), \
                patch.object(subject, "port_free", return_value=True), \
                patch.object(self.tunnel, "owned", side_effect=lambda state: state is not None), \
                patch.object(self.tunnel, "launch", return_value=self.state), \
                patch.object(subject, "listener_is_owned", return_value=False), \
                patch.object(subject, "probe") as probe, patch.object(subject.time, "sleep"), \
                patch.object(self.tunnel, "stop_process") as stop:
            self.tunnel.start()
        probe.assert_not_called()
        stop.assert_called_once()
        values = self.tunnel.runtime.read_text()
        self.assertIn("FACE_AUTH_ENABLED=false", values)
        self.assertNotIn(TOKEN, values + self.stdout.getvalue() + self.stderr.getvalue())

    def test_failed_private_ip_ssh_never_falls_back_to_public_ip(self):
        self.authorization()
        result = SimpleNamespace(returncode=255, stdout=b"")
        with patch.object(subject, "port_free", return_value=True), \
                patch.object(subject, "capture", return_value=result) as command, \
                patch.object(self.tunnel, "launch") as launch:
            self.tunnel.start()
        command.assert_called_once()
        args = command.call_args.args[0]
        self.assertIn(f"{subject.ACCOUNT}@{PRIVATE_IP}", args)
        self.assertNotIn(f"{subject.ACCOUNT}@{PUBLIC_IP}", args)
        launch.assert_not_called()
        self.assertIn("FACE_AUTH_ENABLED=false", self.tunnel.runtime.read_text())

    def test_malformed_ssh_token_fails_closed_without_output_or_forward(self):
        self.authorization()
        message = (TOKEN + " && unexpected\n").encode()
        with patch.object(subject, "port_free", return_value=True), \
                patch.object(subject, "capture", return_value=SimpleNamespace(returncode=0, stdout=message)), \
                patch.object(self.tunnel, "launch") as launch:
            self.tunnel.start()
        launch.assert_not_called()
        self.assertIn("FACE_AUTH_ENABLED=false", self.tunnel.runtime.read_text())
        self.assertNotIn(TOKEN, self.stdout.getvalue() + self.stderr.getvalue())

    def test_probe_uses_direct_loopback_and_checks_status_body_size(self):
        response = Mock()
        conn = Mock()
        conn.getresponse.return_value = response
        with patch.object(subject, "HTTPConnection", return_value=conn) as connect:
            response.status = 200
            response.read.return_value = b'{"status":"UP"}'
            self.assertTrue(subject.probe("/internal/v1/health", "UP", TOKEN))
            conn.request.assert_called_once_with(
                "GET", "/internal/v1/health", headers={"X-Face-Internal-Token": TOKEN})
            response.status = 302
            self.assertFalse(subject.probe("/internal/v1/health", "UP", TOKEN))
            response.status = 503
            self.assertFalse(subject.probe("/internal/v1/ready", "READY", TOKEN))
            response.status = 200
            response.read.return_value = b'{"status":"READY"}' + (b" " * 4096)
            self.assertFalse(subject.probe("/internal/v1/ready", "READY", TOKEN))
            response.read.assert_called_with(4097)
            connect.assert_called_with("127.0.0.1", 18870, timeout=1)
            self.assertEqual(4, conn.request.call_count)

    def test_external_datasource_and_custom_spring_overrides_leave_rag_and_db_unchanged(self):
        self.assertTrue(subject.project_database(LOCAL_DB))
        for override in (
            {"DB_URL": "jdbc:mysql://shared.example.test:3307/population_miniterm_local"},
            {"DB_URL": "jdbc:mysql://127.0.0.1:3307/population_miniterm"},
            {"SPRING_DATASOURCE_URL": "jdbc:mysql://127.0.0.1:3306/population_miniterm_local"},
            {"SPRING_DATASOURCE_HIKARI_JDBCURL": "jdbc:mysql://shared.example.test:3307/primary"},
            {"SPRING_APPLICATION_JSON": "{}"},
            {"JDK_JAVA_OPTIONS": "-Dspring.datasource.url=jdbc:mysql://shared.example.test:3307/primary"},
        ):
            env = {**LOCAL_DB, **FRESH, **override}
            with self.subTest(override=override), patch.dict(os.environ, env, clear=True):
                before = dict(os.environ)
                self.tunnel.start()
                self.assertEqual(before, dict(os.environ))
                self.assertEqual(subject.as_env(subject.DISABLED), self.tunnel.runtime.read_bytes())
                self.assertFalse(self.tunnel.keyfile.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
