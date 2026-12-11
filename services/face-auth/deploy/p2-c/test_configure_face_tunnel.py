"""Offline provisioning tests: temporary files and stubbed Linux commands."""
import argparse
import base64
from contextlib import redirect_stdout
import importlib.util
import io
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location(
    "configure_face_tunnel", Path(__file__).with_name("configure-face-tunnel.py"),
)
face = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(face)

# Representative sshd -T output, independently specified from the renderer.
EFFECTIVE = """\
authenticationmethods publickey
pubkeyauthentication yes
passwordauthentication no
kbdinteractiveauthentication no
permitemptypasswords no
authorizedkeysfile /var/lib/yixun-face-tunnel/.ssh/authorized_keys
authorizedkeyscommand none
trustedusercakeys none
authorizedprincipalsfile none
authorizedprincipalscommand none
allowtcpforwarding local
allowstreamlocalforwarding no
disableforwarding no
permitopen 127.0.0.1:8870
permitlisten none
allowagentforwarding no
x11forwarding no
permittty no
permittunnel no
permituserrc no
permituserenvironment no
forcecommand /usr/local/libexec/yixun-face-tunnel-command
"""
ORIGINAL_MAIN = (
    b"Port 22\nPermitRootLogin prohibit-password\n"
    b"Match User yixun-tunnel\n    AllowTcpForwarding local\n"
)
HOST = "/bin/hostname", "-I"
SYNTAX = "/usr/sbin/sshd", "-t"
EVALUATE = "/usr/sbin/sshd", "-T", "-C", "user=yixun-face-tunnel,host=localhost,addr=127.0.0.1"
RELOAD = "/bin/systemctl", "reload", "ssh"
TOKEN = b"f" * 64
AZURE_UID, AZURE_GID = 1000, 1001
NATIVE_NOFOLLOW = hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_NONBLOCK")


def public_key(fill):
    key_blob = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + bytes([fill]) * 32
    return b"ssh-ed25519 " + base64.b64encode(key_blob)


class ConfiguratorTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.paths = face.Paths(self.root)
        for path in (self.paths.config, self.paths.runtime, self.paths.manifest,
                     self.paths.home, self.paths.helper.parent):
            path.parent.mkdir(parents=True, exist_ok=True)
        self.paths.config.write_bytes(ORIGINAL_MAIN)
        self.paths.runtime.write_bytes(b"FACE_AUTH_INTERNAL_TOKEN=" + TOKEN + b"\nOTHER=do-not-copy\n")
        self.paths.manifest.write_bytes(b"{}")
        self.paths.host_key.write_bytes(public_key(1) + b" host-comment\n")
        self.commands = []
        self.command_failures = []
        self.effective = EFFECTIVE + "acceptenv LANG LC_*\nacceptenv LC_TIME\n"
        self.account_exists = False
        self.enterContext(patch.object(face.subprocess, "run", side_effect=self.run_command))
        self.enterContext(patch.object(face, "lookup_account", side_effect=self.account))
        # Tests run unprivileged and never make real ownership changes or Linux calls.
        self.enterContext(patch.object(face, "ownership_is_safe", return_value=True))
        self.file_permissions = self.enterContext(patch.object(face, "update_metadata"))
        self.dir_permissions = self.enterContext(patch.object(face, "set_directory_permissions"))

        self.getpwnam = Mock(return_value=SimpleNamespace(pw_uid=AZURE_UID, pw_gid=AZURE_GID))
        self.enterContext(patch.dict(sys.modules, pwd=SimpleNamespace(getpwnam=self.getpwnam)))
        self.runtime_descriptor = None
        self.runtime_opens = []
        self.runtime_metadata = dict(st_uid=AZURE_UID, st_gid=AZURE_GID, st_mode=stat.S_IFREG | 0o600)
        self.open_error = None
        self.original_open, self.original_fstat = os.open, os.fstat
        # Exercise real file-descriptor I/O on Windows with synthetic POSIX metadata and flags.
        self.synthetic_flags = 0
        for name, flag in (("O_NOFOLLOW", 0x40000000), ("O_NONBLOCK", 0x20000000)):
            if not hasattr(os, name):
                self.enterContext(patch.object(os, name, flag, create=True))
                self.synthetic_flags |= flag
        self.enterContext(patch.object(face.os, "open", side_effect=self.open_descriptor))
        self.enterContext(patch.object(face.os, "fstat", side_effect=self.descriptor_metadata))

    def open_descriptor(self, path, flags, *args, **kwargs):
        is_runtime = path == self.paths.runtime
        if is_runtime:
            self.runtime_opens.append(flags)
            if self.open_error is not None:
                raise self.open_error
        desc = self.original_open(path, flags & ~self.synthetic_flags, *args, **kwargs)
        self.runtime_descriptor = desc if is_runtime else None
        return desc

    def descriptor_metadata(self, descriptor):
        actual = self.original_fstat(descriptor)
        if descriptor != self.runtime_descriptor:
            return actual
        return SimpleNamespace(**({"st_size": actual.st_size} | self.runtime_metadata))

    def run_command(self, args, **kwargs):
        self.commands.append(args)
        self.assertTrue(kwargs["check"])
        self.assertTrue(kwargs["capture_output"])
        self.assertEqual(kwargs["timeout"], 30)
        if self.command_failures and self.command_failures[0] == args:
            self.command_failures.pop(0)
            raise subprocess.CalledProcessError(1, args, stderr="DO-NOT-PRINT-SSH-DIAGNOSTICS")
        if args == HOST:
            stdout = "10.0.0.12 100.105.79.96 "
        elif args in (SYNTAX, RELOAD):
            stdout = ""
        elif args == EVALUATE:
            self.assertTrue(self.paths.config.read_bytes().endswith(
                b"\nMatch all\nInclude /etc/ssh/yixun-face-tunnel.conf\n"
            ))
            stdout = self.effective
        elif args[0] == "/usr/sbin/useradd":
            self.assertEqual(args[1:], (
                "--system", "--user-group", "--no-create-home", "--home-dir",
                "/var/lib/yixun-face-tunnel", "--shell", "/bin/sh", "yixun-face-tunnel",
            ))
            self.account_exists = True
            stdout = ""
        else:
            self.fail(f"Unexpected system command: {args!r}")
        return subprocess.CompletedProcess(args, 0, stdout=stdout)

    def account(self):
        return SimpleNamespace(pw_gid=123) if self.account_exists else None

    def invoke(self, action, *, member=None, key=None):
        stream = io.StringIO()
        with redirect_stdout(stream):
            face.check_target(self.paths, "100.105.79.96")
            face.operate(self.paths, argparse.Namespace(action=action, member=member, public_key=key))
        return stream.getvalue()

    def key_file(self, name, key):
        path = self.root / name
        path.write_bytes(key)
        return path

    def test_init_renders_limits_and_preserves_unrelated_match(self):
        self.paths.helper.parent.mkdir(mode=0o755)
        output = self.invoke("init")
        self.assertNotIn(TOKEN.decode(), output)
        self.assertIn("YIXUN_FACE_HOST_PUBLIC_KEY_BEGIN\n" + public_key(1).decode(), output)
        self.assertTrue(output.endswith("YIXUN_FACE_HOST_PUBLIC_KEY_END\n"))
        self.assertEqual(self.paths.marker.read_bytes(), b"yixun-face-tunnel v1\n")
        self.assertEqual(self.paths.backup.read_bytes(), ORIGINAL_MAIN)
        self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN +
                         b"\n# YIXUN_FACE_TUNNEL\nMatch all\nInclude /etc/ssh/yixun-face-tunnel.conf\n")
        self.assertEqual(self.commands[-3:], [SYNTAX, EVALUATE, RELOAD])
        self.assertEqual(self.paths.token.read_bytes(), TOKEN + b"\n")
        self.assertTrue(any(call.args[1:] == (0o640, 123) for call in self.file_permissions.call_args_list))
        self.dir_permissions.assert_any_call(self.paths.home, 0o755, 0)
        self.dir_permissions.assert_any_call(self.paths.ssh_dir, 0o755, 0)
        self.assertNotIn(self.paths.helper.parent, [call.args[0] for call in self.dir_permissions.call_args_list])
        self.assertEqual(
            self.paths.helper.read_bytes(),
            b'#!/bin/sh\ncase "${SSH_ORIGINAL_COMMAND:-}" in\n'
            b"    get-face-token) exec /bin/cat /etc/yixun-face-tunnel/internal.token ;;\n"
            b"    *) exit 1 ;;\nesac\n"
        )
        expected = {
            "AuthenticationMethods publickey", "PasswordAuthentication no",
            "KbdInteractiveAuthentication no", "AllowTcpForwarding local",
            "AllowStreamLocalForwarding no", "PermitOpen 127.0.0.1:8870", "PermitListen none",
            "AllowAgentForwarding no", "X11Forwarding no", "PermitTTY no", "PermitTunnel no",
            "PermitUserRC no", "ForceCommand /usr/local/libexec/yixun-face-tunnel-command",
            "AuthorizedKeysFile /var/lib/yixun-face-tunnel/.ssh/authorized_keys",
            "AuthorizedKeysCommand none", "TrustedUserCAKeys none",
        }
        profile = self.paths.profile.read_text(encoding="ascii").splitlines()
        self.assertEqual(profile[0], "Match User yixun-face-tunnel")
        self.assertTrue(expected.issubset([line.strip() for line in profile[1:]]))
        self.assertEqual(self.paths.authorized.read_bytes(), b"")

    def test_two_members_rotate_reinitialize_and_revoke_without_affecting_peer(self):
        self.invoke("init")
        ava = self.key_file("ava-ed25519.pub", public_key(2) + b" developer-comment\n")
        bo = self.key_file("bo-ed25519.pub", public_key(3) + b"\n")
        self.invoke("grant", member="ava", key=ava)
        self.invoke("grant", member="bo", key=bo)
        prefix = (
            b'restrict,port-forwarding,permitopen="127.0.0.1:8870",'
            b'command="/usr/local/libexec/yixun-face-tunnel-command" '
        )
        lines = self.paths.authorized.read_bytes().splitlines()
        self.assertEqual(lines, [
            prefix + public_key(2) + b" yixun-face-tunnel:ava",
            prefix + public_key(3) + b" yixun-face-tunnel:bo",
        ])
        self.assertEqual((self.paths.keys / "bo.pub").read_bytes(), public_key(3) + b"\n")
        self.invoke("init")
        self.assertEqual(self.paths.authorized.read_bytes().splitlines(), lines)
        self.assertEqual(self.paths.backup.read_bytes(), ORIGINAL_MAIN)
        self.assertEqual(self.paths.config.read_bytes().count(b"YIXUN_FACE_TUNNEL"), 1)
        ava.write_bytes(public_key(4) + b"\n")
        self.invoke("grant", member="ava", key=ava)
        self.assertRegex(self.invoke("list"), r"ava\tSHA256:[A-Za-z0-9+/]{43}\nbo\tSHA256:[A-Za-z0-9+/]{43}\n")
        self.invoke("revoke", member="ava")
        self.assertFalse((self.paths.keys / "ava.pub").exists())
        self.assertTrue((self.paths.keys / "bo.pub").exists())
        self.assertEqual(self.paths.authorized.read_bytes().splitlines(), [lines[1]])

    def test_rejects_other_key_type_injected_record_bad_blob_and_duplicate(self):
        self.invoke("init")
        a = self.key_file("a.pub", public_key(2))
        self.invoke("grant", member="ava", key=a)
        original = self.paths.authorized.read_bytes()
        for invalid in (b"ssh-rsa AAAA\n", b"ssh-ed25519 AAAA\n",
                        public_key(3) + b"\n" + public_key(4),
                        b"command=run " + public_key(3), public_key(2)):
            with self.subTest(key=invalid):
                b = self.key_file("b.pub", invalid)
                with self.assertRaises(face.ConfigError):
                    self.invoke("grant", member="bo", key=b)
                self.assertFalse((self.paths.keys / "bo.pub").exists())
                self.assertEqual(self.paths.authorized.read_bytes(), original)
        for invalid in ("../ava", "./ava", "a.pub", "Ava", "x" * 33):
            with self.assertRaises(argparse.ArgumentTypeError):
                face.member_name(invalid)

    def test_syntax_or_effective_command_failure_restores_main_and_removes_new_profile(self):
        for command in (SYNTAX, EVALUATE):
            with self.subTest(command=command):
                self.command_failures.append(command)
                with self.assertRaisesRegex(face.ConfigError, "Command failed") as error:
                    self.invoke("init")
                self.assertNotIn("DO-NOT-PRINT", str(error.exception))
                self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN)
                self.assertEqual(self.paths.backup.read_bytes(), ORIGINAL_MAIN)
                self.assertFalse(self.paths.profile.exists())
                self.assertFalse(self.paths.authorized.exists())
                self.assertNotIn(RELOAD, self.commands)

    def test_mismatch_missing_or_duplicate_option_and_unsafe_accept_env_roll_back(self):
        for bad in (
            EFFECTIVE.replace("permitopen 127.0.0.1:8870", "permitopen any"),
            EFFECTIVE.replace("allowtcpforwarding local\n", ""),
            EFFECTIVE + "permitopen 127.0.0.1:8870\n",
            EFFECTIVE + "acceptenv LANG *\n",
            EFFECTIVE + "acceptenv LD_*\n",
            EFFECTIVE.replace("permituserenvironment no", "permituserenvironment yes"),
        ):
            with self.subTest(settings=bad):
                self.effective = bad
                with self.assertRaises(face.ConfigError):
                    self.invoke("init")
                self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN)
                self.assertFalse(self.paths.profile.exists())
                self.assertNotIn(RELOAD, self.commands)

    def test_first_reload_failure_restores_both_ssh_paths(self):
        self.command_failures.append(RELOAD)
        with self.assertRaisesRegex(face.ConfigError, "Command failed"):
            self.invoke("init")
        self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN)
        self.assertFalse(self.paths.profile.exists())
        self.assertFalse(self.paths.authorized.exists())
        self.assertEqual(self.commands[-5:], [SYNTAX, EVALUATE, RELOAD, SYNTAX, RELOAD])

    def test_member_file_rollback_preserves_authorized_keys_on_write_error(self):
        self.invoke("init")
        ava = self.key_file("a.pub", public_key(2))
        self.invoke("grant", member="ava", key=ava)
        original_authorized = self.paths.authorized.read_bytes()
        original_member = (self.paths.keys / "ava.pub").read_bytes()
        with patch.object(face, "write_authorized", side_effect=OSError("stubbed atomic write failure")):
            with self.assertRaisesRegex(OSError, "stubbed atomic write failure"):
                self.invoke("revoke", member="ava")
        self.assertEqual(self.paths.authorized.read_bytes(), original_authorized)
        self.assertEqual((self.paths.keys / "ava.pub").read_bytes(), original_member)

    def test_failed_reload_restores_existing_profile_and_checks_restored_daemon_config(self):
        self.effective = EFFECTIVE  # No AcceptEnv lines is also safe.
        self.invoke("init")
        old_profile = self.paths.profile.read_bytes() + b"# managed host comment\n"
        self.paths.profile.write_bytes(old_profile)
        old_main = self.paths.config.read_bytes()
        self.command_failures.append(RELOAD)
        with self.assertRaisesRegex(face.ConfigError, "Command failed"):
            self.invoke("init")
        self.assertEqual(self.paths.config.read_bytes(), old_main)
        self.assertEqual(self.paths.profile.read_bytes(), old_profile)
        self.assertEqual(self.commands[-5:], [SYNTAX, EVALUATE, RELOAD, SYNTAX, RELOAD])

    def test_rejects_unmarked_account_bad_target_and_untrusted_include(self):
        with self.assertRaisesRegex(face.ConfigError, "does not match"):
            face.check_target(self.paths, "100.105.79.9")
        with self.assertRaisesRegex(face.ConfigError, "location"):
            face.with_managed_include(ORIGINAL_MAIN + b"\nInclude /etc/ssh/yixun-face-tunnel.conf\n")
        self.account_exists = True
        with self.assertRaisesRegex(face.ConfigError, "Refusing to adopt"):
            self.invoke("init")
        self.assertFalse(self.paths.manager.exists())
        self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN)

    def test_only_face_runtime_token_read_and_no_runtime_reads_for_list(self):
        unrelated = self.root / "etc/yixun-ai/service.env"
        unrelated.parent.mkdir(parents=True)
        unrelated.write_bytes(b"PROVIDER_API_KEY=do-not-read\n")
        attempts = []
        original_open = Path.open

        def guard_open(path, *args, **kwargs):
            attempts.append(path)
            self.assertNotEqual(path, unrelated)
            return original_open(path, *args, **kwargs)

        runtime_streams = []
        original_fdopen = os.fdopen

        def track_fdopen(descriptor, *args, **kwargs):
            if descriptor == self.runtime_descriptor:
                runtime_streams.append(descriptor)
            return original_fdopen(descriptor, *args, **kwargs)

        with patch.object(Path, "open", new=guard_open), patch.object(os, "fdopen", new=track_fdopen):
            out = self.invoke("init")
            self.assertNotIn(self.paths.runtime, attempts)
            self.assertNotIn("do-not-copy", out)
            self.assertEqual(len(runtime_streams), 1)
            self.runtime_opens.clear()
            runtime_streams.clear()
            self.invoke("list")
            self.assertNotIn(self.paths.runtime, attempts)
            self.assertEqual(self.runtime_opens, [os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK])
            self.assertEqual(runtime_streams, [])
        self.assertEqual(self.paths.token.read_bytes(), TOKEN + b"\n")

    def test_accepts_azureuser_private_runtime_without_changing_it(self):
        original = self.paths.runtime.read_bytes()
        initial = self.paths.runtime.stat()
        original_trusted = face.trusted

        def root_paths_only(path, **kwargs):
            if path == self.paths.runtime:
                raise face.ConfigError("Path must be root-owned.")
            return original_trusted(path, **kwargs)

        with patch.object(face, "trusted", side_effect=root_paths_only) as root_guard:
            self.invoke("init")
        self.assertTrue(any(call.args == (self.paths.manifest,) for call in root_guard.call_args_list))
        self.assertEqual(self.paths.token.read_bytes(), TOKEN + b"\n")
        self.getpwnam.assert_called_with("azureuser")
        self.assertEqual(self.paths.runtime.read_bytes(), original)
        final = self.paths.runtime.stat()
        attrs = ("st_ino", "st_uid", "st_gid", "st_mode", "st_size", "st_mtime_ns", "st_ctime_ns")
        self.assertEqual(tuple(getattr(initial, item) for item in attrs),
                         tuple(getattr(final, item) for item in attrs))
        self.assertEqual(self.runtime_opens, [os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK] * 2)

    def test_rejects_runtime_with_foreign_identity_loose_mode_or_wrong_file_type(self):
        for changes in ({"st_uid": 0}, {"st_uid": 1002}, {"st_gid": 0}, {"st_gid": 1002},
                        {"st_mode": stat.S_IFREG | 0o640}, {"st_mode": stat.S_IFREG | 0o400},
                        {"st_mode": stat.S_IFIFO | 0o600}, {"st_size": 4097}):
            with self.subTest(metadata=changes), patch.dict(self.runtime_metadata, changes):
                with self.assertRaisesRegex(face.ConfigError, "Face runtime environment"):
                    self.invoke("init")
                self.assertEqual(self.commands, [])
                self.assertFalse(self.paths.manager.exists())
                self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN)

    def test_rechecks_metadata_on_descriptor_used_to_read_token(self):
        face.check_target(self.paths, "100.105.79.96")
        with patch.dict(self.runtime_metadata, st_uid=1002):
            with self.assertRaisesRegex(face.ConfigError, "Face runtime environment"):
                face.operate(self.paths, argparse.Namespace(action="init"))
        self.assertEqual(self.commands, [HOST])
        self.assertFalse(self.paths.manager.exists())

    def test_fails_closed_when_runtime_open_rejects_symlink(self):
        self.open_error = OSError("stubbed symlink rejection")
        with self.assertRaisesRegex(face.ConfigError, "without following symlinks"):
            self.invoke("init")
        self.assertEqual(self.runtime_opens, [os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK])
        self.assertEqual(self.commands, [])
        self.assertFalse(self.paths.manager.exists())

    @unittest.skipUnless(NATIVE_NOFOLLOW, "POSIX O_NOFOLLOW is required for the real symlink check")
    def test_rejects_real_runtime_symlink(self):
        destination = self.paths.runtime.with_name("real.env")
        self.paths.runtime.rename(destination)
        self.paths.runtime.symlink_to(destination)
        with self.assertRaisesRegex(face.ConfigError, "without following symlinks"):
            self.invoke("init")
        self.assertEqual(self.commands, [])
        self.assertFalse(self.paths.manager.exists())

    def test_malformed_or_duplicate_token_never_changes_ssh_state(self):
        for value in (b"UNRELATED=abc\n",
                      b"FACE_AUTH_INTERNAL_TOKEN=do-not-print\n",
                      b"FACE_AUTH_INTERNAL_TOKEN=" + TOKEN.upper() + b"\n",
                      b"FACE_AUTH_INTERNAL_TOKEN=" + TOKEN[:-1] + b"\n",
                      b"FACE_AUTH_INTERNAL_TOKEN=" + TOKEN + b"f\n",
                      b"FACE_AUTH_INTERNAL_TOKEN=" + TOKEN + b"\nFACE_AUTH_INTERNAL_TOKEN=" + TOKEN):
            with self.subTest(value=value):
                self.paths.runtime.write_bytes(value)
                with self.assertRaisesRegex(face.ConfigError, "FACE_AUTH_INTERNAL_TOKEN") as error:
                    self.invoke("init")
                self.assertNotIn("do-not-print", str(error.exception))
                self.assertFalse(self.account_exists)
                self.assertEqual(self.paths.config.read_bytes(), ORIGINAL_MAIN)


if __name__ == "__main__":
    unittest.main()
