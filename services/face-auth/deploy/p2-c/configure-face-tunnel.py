"""Provision the dedicated SSH account for the face inference tunnel (Linux only)."""
import argparse
import base64
import binascii
from contextlib import contextmanager
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import sys
import tempfile

ACCOUNT = "yixun-face-tunnel"
HOME = f"/var/lib/{ACCOUNT}"
HELPER = f"/usr/local/libexec/{ACCOUNT}-command"
PROFILE = f"/etc/ssh/{ACCOUNT}.conf"
TOKEN_FILE = f"/etc/{ACCOUNT}/internal.token"
AUTH_KEYS = f"{HOME}/.ssh/authorized_keys"
TARGET = "127.0.0.1:8870"
MANAGED = b"yixun-face-tunnel v1\n"
INCLUDE = f"# YIXUN_FACE_TUNNEL\nMatch all\nInclude {PROFILE}\n".encode("ascii")
MEMBER_RE = re.compile(r"[a-z][a-z0-9_-]{0,31}")
TOKEN_RE = re.compile(rb"[0-9a-f]{64}")
RUNTIME_OWNER = "azureuser"
RUNTIME_MAX_BYTES = 4096
KEY_TYPE = b"ssh-ed25519"
KEY_HEADER = struct.pack(">I", len(KEY_TYPE)) + KEY_TYPE + struct.pack(">I", 32)
FORCED_COMMAND = f"""#!/bin/sh
case "${{SSH_ORIGINAL_COMMAND:-}}" in
    get-face-token) exec /bin/cat {TOKEN_FILE} ;;
    *) exit 1 ;;
esac
""".encode("ascii")
KEY_PREFIX = f'restrict,port-forwarding,permitopen="{TARGET}",command="{HELPER}"'
MATCH_OPTIONS = {
    "AuthenticationMethods": "publickey",
    "PubkeyAuthentication": "yes",
    "PasswordAuthentication": "no",
    "KbdInteractiveAuthentication": "no",
    "PermitEmptyPasswords": "no",
    "AuthorizedKeysFile": AUTH_KEYS,
    "AuthorizedKeysCommand": "none",
    "TrustedUserCAKeys": "none",
    "AuthorizedPrincipalsFile": "none",
    "AuthorizedPrincipalsCommand": "none",
    "AllowTcpForwarding": "local",
    "AllowStreamLocalForwarding": "no",
    "DisableForwarding": "no",
    "PermitOpen": TARGET,
    "PermitListen": "none",
    "AllowAgentForwarding": "no",
    "X11Forwarding": "no",
    "PermitTTY": "no",
    "PermitTunnel": "no",
    "PermitUserRC": "no",
    "ForceCommand": HELPER,
}
EXPECTED_SETTINGS = {key.lower(): value for key, value in MATCH_OPTIONS.items()}
# PermitUserEnvironment is global-only; reject an unsafe inherited value.
EXPECTED_SETTINGS["permituserenvironment"] = "no"
PROFILE_BODY = (
    f"Match User {ACCOUNT}\n" +
    "".join(f"    {key} {value}\n" for key, value in MATCH_OPTIONS.items())
).encode("ascii")


class ConfigError(Exception):
    """A safe error message that does not include runtime credentials."""


class Paths:
    def __init__(self, root=Path("/")):
        self.manager = root / f"etc/{ACCOUNT}"
        self.lock = root / f"etc/{ACCOUNT}.lock"
        self.marker = self.manager / ".managed"
        self.keys = self.manager / "keys"
        self.token = self.manager / "internal.token"
        self.backup = self.manager / "sshd_config.before-yixun-face"
        self.home = root / HOME.lstrip("/")
        self.ssh_dir = self.home / ".ssh"
        self.authorized = root / AUTH_KEYS.lstrip("/")
        self.helper = root / HELPER.lstrip("/")
        self.profile = root / PROFILE.lstrip("/")
        self.config = root / "etc/ssh/sshd_config"
        self.host_key = root / "etc/ssh/ssh_host_ed25519_key.pub"
        self.runtime = root / "opt/yixun/face-auth/deploy/p2-c/.env.runtime"
        self.manifest = root / "opt/yixun/face-auth/models/manifest.json"


def command(*args):
    try:
        return subprocess.run(
            args, check=True, capture_output=True, text=True, encoding="utf-8",
            timeout=30,
        ).stdout
    except (OSError, subprocess.SubprocessError, UnicodeError) as exc:
        raise ConfigError(f"Command failed: {' '.join(args)}") from exc


def ownership_is_safe(info):
    return os.name != "posix" or (info.st_uid == 0 and not info.st_mode & 0o022)


def trusted(path, *, directory=False, optional=False):
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        if optional:
            return None
        raise ConfigError(f"Required path is missing: {path}") from None
    expected_type = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected_type(metadata.st_mode):
        raise ConfigError(f"Unexpected file type: {path}")
    if not ownership_is_safe(metadata):
        raise ConfigError(f"Path must be root-owned and not writable by group or others: {path}")
    return metadata


def update_metadata(fd, mode, gid=0):
    if os.name == "posix":
        os.fchown(fd, 0, gid)
        os.fchmod(fd, mode)


def set_directory_permissions(path, mode, gid):
    if os.name == "posix":
        os.chown(path, 0, gid)
        path.chmod(mode)


def ensure_directory(path, mode, gid=0):
    if trusted(path, directory=True, optional=True) is None:
        path.mkdir(mode=mode)
    set_directory_permissions(path, mode, gid)


def atomic_write(path, data, mode, gid=0):
    fd, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            update_metadata(stream.fileno(), mode, gid)
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def snapshot(path):
    info = trusted(path, optional=True)
    if info is None:
        return None
    return path.read_bytes(), stat.S_IMODE(info.st_mode), info.st_gid


def restore(path, previous):
    if previous is None:
        path.unlink(missing_ok=True)
    else:
        atomic_write(path, *previous)


@contextmanager
def held_lock(path):
    import fcntl

    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise ConfigError(f"Unsafe lock file: {path}")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ConfigError("Another face tunnel provisioning command is already running.") from None
        yield
    finally:
        os.close(fd)


def lookup_account():
    import grp
    import pwd

    try:
        account = pwd.getpwnam(ACCOUNT)
    except KeyError:
        return None
    try:
        group_name = grp.getgrgid(account.pw_gid).gr_name
    except KeyError:
        group_name = None
    if not (
        account.pw_uid > 0 and account.pw_gid > 0 and
        group_name == ACCOUNT and account.pw_dir == HOME and account.pw_shell == "/bin/sh"
    ):
        raise ConfigError("Existing tunnel account does not match the required dedicated account.")
    return account


def parse_public_key(data):
    error = "Expected a single valid OpenSSH ssh-ed25519 public key."
    if len(data) > 4096 or b"\0" in data:
        raise ConfigError(error)
    # Only one key record, and no options supplied by the caller.
    lines = data.splitlines()
    if len(lines) != 1:
        raise ConfigError(error)
    parts = lines[0].split(maxsplit=2)
    if len(parts) < 2 or parts[0] != KEY_TYPE:
        raise ConfigError(error)
    try:
        decoded = base64.b64decode(parts[1], validate=True)
    except (ValueError, binascii.Error):
        raise ConfigError(error) from None
    if len(decoded) != len(KEY_HEADER) + 32 or not decoded.startswith(KEY_HEADER):
        raise ConfigError(error)
    canonical = base64.b64encode(decoded)
    if canonical != parts[1]:
        raise ConfigError(error)
    return KEY_TYPE + b" " + canonical


def read_public_key(path):
    # A caller may provide a non-root-owned public key. Refuse symlinks and special
    # files, and read a bounded amount; no private material is written or printed.
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ConfigError("Public key path must be a regular file.")
    with os.fdopen(os.open(path, flags), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ConfigError("Public key path must be a regular file.")
        return parse_public_key(stream.read(4097))


@contextmanager
def open_runtime(path):
    import pwd

    try:
        owner = pwd.getpwnam(RUNTIME_OWNER)
    except KeyError:
        raise ConfigError(f"Face runtime environment requires the {RUNTIME_OWNER} deployment account.") from None
    if owner.pw_uid <= 0 or owner.pw_gid <= 0:
        raise ConfigError(f"Face runtime environment requires a non-root {RUNTIME_OWNER} account and group.")

    # Match the P2-C deployment guard; validate the descriptor that init will read.
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise ConfigError("Could not open the face runtime environment without following symlinks.") from None
    try:
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                or (info.st_uid, info.st_gid) != (owner.pw_uid, owner.pw_gid)
                or info.st_size > RUNTIME_MAX_BYTES):
            raise ConfigError(
                f"Face runtime environment must be a regular file owned by {RUNTIME_OWNER} and its primary group, "
                f"with mode 0600 and at most {RUNTIME_MAX_BYTES} bytes."
            )
        yield descriptor
    finally:
        os.close(descriptor)


def read_token(path):
    # Parse only the designated variable. Bound the read even if the open file grows.
    with open_runtime(path) as descriptor, os.fdopen(descriptor, "rb", closefd=False) as stream:
        data = stream.read(RUNTIME_MAX_BYTES + 1)
    if len(data) > RUNTIME_MAX_BYTES:
        raise ConfigError("Face runtime environment exceeds the permitted size.")

    token = None
    for line in data.split(b"\n"):
        name, separator, value = line.partition(b"=")
        if name.strip() != b"FACE_AUTH_INTERNAL_TOKEN":
            continue
        if token is not None or not separator or not TOKEN_RE.fullmatch(value.strip()):
            raise ConfigError("FACE_AUTH_INTERNAL_TOKEN must appear once as 64 lowercase hex characters.")
        token = value.strip()
    if token is None:
        raise ConfigError("FACE_AUTH_INTERNAL_TOKEN is missing from the face runtime environment.")
    return token


def validate_sshd():
    command("/usr/sbin/sshd", "-t")
    effective = command(
        "/usr/sbin/sshd", "-T", "-C",
        f"user={ACCOUNT},host=localhost,addr=127.0.0.1",
    )
    settings = {}
    for line in effective.splitlines():
        fields = line.split(None, 1)
        if len(fields) != 2:
            continue
        key, value = fields
        if key == "acceptenv":
            # SSH clients must not be able to pass loader, PATH, or shell variables
            # to the account's shell before it starts ForceCommand.
            allowed = {"none", "LANG", "LANGUAGE", "LC_*"}
            if any(name not in allowed and not re.fullmatch(r"LC_[A-Z_]+", name)
                   for name in value.split()):
                raise ConfigError("Unsafe effective sshd AcceptEnv for the face tunnel user.")
            continue
        if key not in EXPECTED_SETTINGS:
            continue
        if key in settings:
            raise ConfigError(f"Duplicate effective sshd option: {key}")
        settings[key] = value
    for key, expected in EXPECTED_SETTINGS.items():
        if settings.get(key) != expected:
            raise ConfigError(f"Required sshd option is not effective: {key}")


def with_managed_include(original):
    managed_at_end = original.endswith(INCLUDE)
    existing = original[:-len(INCLUDE)] if managed_at_end else original
    direct_include = rb"(?im)^[ \t]*include[ \t]+[^\r\n]*" + re.escape(PROFILE.encode("ascii"))
    if re.search(direct_include, existing) or b"YIXUN_FACE_TUNNEL" in existing:
        raise ConfigError("Existing face SSH Include is not in the managed location at the configuration end.")
    if managed_at_end:
        return original
    # Reset any prior Match (including the existing RAG deployment) before the
    # final Include, otherwise it may be conditional on that unrelated account.
    prefix = original if original.endswith(b"\n") else original + b"\n"
    return prefix + b"\n" + INCLUDE


def configure_sshd(paths):
    original_main = snapshot(paths.config)
    if original_main is None:
        raise ConfigError("sshd_config is missing.")
    original_profile = snapshot(paths.profile)
    new_main = with_managed_include(original_main[0])
    if trusted(paths.backup, optional=True) is None:
        if new_main == original_main[0]:
            raise ConfigError("Original sshd_config backup is missing.")
        atomic_write(paths.backup, original_main[0], 0o600)

    changed_profile = changed_main = reload_attempted = False
    try:
        changed_profile = True
        atomic_write(paths.profile, PROFILE_BODY, 0o644)
        if new_main != original_main[0]:
            changed_main = True
            atomic_write(paths.config, new_main, *original_main[1:])
        validate_sshd()
        reload_attempted = True
        command("/bin/systemctl", "reload", "ssh")
    except (Exception, KeyboardInterrupt):
        try:
            try:
                if changed_main:
                    restore(paths.config, original_main)
            finally:
                if changed_profile:
                    restore(paths.profile, original_profile)
            if reload_attempted:
                # A failed or interrupted reload may already have signalled sshd.
                command("/usr/sbin/sshd", "-t")
                command("/bin/systemctl", "reload", "ssh")
        except (Exception, KeyboardInterrupt):
            raise ConfigError("SSH rollback could not be verified. Check both SSH files and service manually.") from None
        raise


def load_keys(paths):
    keys = {}
    for path in sorted(paths.keys.glob("*.pub")):
        name = path.stem
        if not MEMBER_RE.fullmatch(name):
            raise ConfigError("Invalid member filename in the managed key directory.")
        trusted(path)
        key = read_public_key(path)
        if key in keys.values():
            raise ConfigError("A public key is already assigned to more than one member.")
        keys[name] = key
    return keys


def write_authorized(paths, keys):
    trusted(paths.authorized, optional=True)
    data = b"".join(
        KEY_PREFIX.encode("ascii") + b" " + key + f" {ACCOUNT}:{name}\n".encode("ascii")
        for name, key in sorted(keys.items())
    )
    atomic_write(paths.authorized, data, 0o644)


def change_member(paths, member, keys, key):
    member_file = paths.keys / f"{member}.pub"
    previous = snapshot(member_file)
    if key is None and member not in keys:
        raise ConfigError(f"Member is not authorized: {member}")
    if key is not None and key in (value for name, value in keys.items() if name != member):
        raise ConfigError("That public key already belongs to another member.")
    if key is None:
        member_file.unlink()
        del keys[member]
    else:
        atomic_write(member_file, key + b"\n", 0o600)
        keys[member] = key
    try:
        write_authorized(paths, keys)
    except (Exception, KeyboardInterrupt):
        restore(member_file, previous)
        raise


def check_target(paths, expected_ip):
    try:
        expected = ipaddress.ip_address(expected_ip)
    except ValueError:
        raise ConfigError("Set YIXUN_FACE_EXPECTED_IP to the verified target host address.") from None
    with open_runtime(paths.runtime):
        pass
    trusted(paths.manifest)
    addresses = set()
    for address in command("/bin/hostname", "-I").split():
        try:
            addresses.add(ipaddress.ip_address(address))
        except ValueError:
            continue
    if expected not in addresses:
        raise ConfigError("YIXUN_FACE_EXPECTED_IP does not match hostname -I.")


def managed_account(paths, *, initialize):
    directory = trusted(paths.manager, directory=True, optional=True)
    account = lookup_account()
    if directory is not None:
        if trusted(paths.marker, optional=True) is None or paths.marker.read_bytes() != MANAGED:
            raise ConfigError("Refusing to use an unmarked or unrecognized face tunnel directory.")
        if account is None:
            raise ConfigError("Managed face tunnel directory exists, but the account is missing.")
        return account
    if account is not None or any(
        trusted(path, directory=is_dir, optional=True) is not None
        for path, is_dir in ((paths.home, True), (paths.helper, False), (paths.profile, False))
    ):
        raise ConfigError("Refusing to adopt an existing face tunnel account or files.")
    if not initialize:
        raise ConfigError("Run init before managing teammate keys.")
    command(
        "/usr/sbin/useradd", "--system", "--user-group", "--no-create-home",
        "--home-dir", HOME, "--shell", "/bin/sh", ACCOUNT,
    )
    account = lookup_account()
    if account is None:
        raise ConfigError("The dedicated SSH account could not be created.")
    ensure_directory(paths.manager, 0o750, account.pw_gid)
    atomic_write(paths.marker, MANAGED, 0o600)
    return account


def operate(paths, args):
    trusted(paths.host_key)
    host_key = read_public_key(paths.host_key)
    token = read_token(paths.runtime) if args.action == "init" else None
    account = managed_account(paths, initialize=args.action == "init")
    if args.action == "init":
        ensure_directory(paths.manager, 0o750, account.pw_gid)
        ensure_directory(paths.keys, 0o700)
        ensure_directory(paths.home, 0o755)
        ensure_directory(paths.ssh_dir, 0o755)
        helper_parent = trusted(paths.helper.parent, directory=True, optional=True)
        if helper_parent is None:
            ensure_directory(paths.helper.parent, 0o755)
        elif os.name == "posix" and not helper_parent.st_mode & 0o001:
            raise ConfigError("The existing libexec directory must allow traversal by the tunnel account.")
        for path in (paths.token, paths.helper, paths.authorized):
            trusted(path, optional=True)
        keys = load_keys(paths)
        atomic_write(paths.token, token + b"\n", 0o640, account.pw_gid)
        atomic_write(paths.helper, FORCED_COMMAND, 0o755)
        # Never present new authorized keys before sshd has loaded its limits.
        configure_sshd(paths)
        write_authorized(paths, keys)
    else:
        trusted(paths.keys, directory=True)
        keys = load_keys(paths)
        if args.action == "list":
            for name, key in sorted(keys.items()):
                key_blob = base64.b64decode(key.split()[1])
                digest = base64.b64encode(hashlib.sha256(key_blob).digest()).decode("ascii").rstrip("=")
                print(f"{name}\tSHA256:{digest}")
        else:
            trusted(paths.home, directory=True)
            trusted(paths.ssh_dir, directory=True)
            if args.action == "grant":
                key = read_public_key(args.public_key)
                # Refuse to authorize a key if the managed restriction was removed.
                trusted(paths.config)
                trusted(paths.profile)
                if not paths.config.read_bytes().endswith(INCLUDE) or paths.profile.read_bytes() != PROFILE_BODY:
                    raise ConfigError("The managed SSH configuration is missing or changed; run init.")
                validate_sshd()
            else:
                key = None
            change_member(paths, args.member, keys, key)
    print(f"Face SSH tunnel: {args.action} complete.")
    print("YIXUN_FACE_HOST_PUBLIC_KEY_BEGIN")
    print(host_key.decode("ascii"))
    print("YIXUN_FACE_HOST_PUBLIC_KEY_END")


def member_name(value):
    if not MEMBER_RE.fullmatch(value):
        raise argparse.ArgumentTypeError("Use 1-32 lowercase letters, digits, _ or -, starting with a letter.")
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("init")
    grant = actions.add_parser("grant")
    grant.add_argument("--member", required=True, type=member_name)
    grant.add_argument("--public-key", required=True, type=Path)
    revoke = actions.add_parser("revoke")
    revoke.add_argument("--member", required=True, type=member_name)
    actions.add_parser("list")
    args = parser.parse_args(argv)
    if sys.platform != "linux" or os.geteuid() != 0:
        parser.exit(1, "Face SSH provisioning must run as root on Linux.\n")
    paths = Paths()
    try:
        check_target(paths, os.environ.get("YIXUN_FACE_EXPECTED_IP", ""))
        with held_lock(paths.lock):
            operate(paths, args)
    except (ConfigError, OSError) as exc:
        parser.exit(1, f"Face SSH configuration failed: {exc}\n")


if __name__ == "__main__":
    main()
