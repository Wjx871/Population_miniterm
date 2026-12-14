"""Local macOS lifecycle for the project's restricted face SSH connection."""

import base64
import binascii
from contextlib import contextmanager
import ctypes
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

SSH = "/usr/bin/ssh"
LOOPBACK = "127.0.0.1"
PORT = 18870
FORWARD = "127.0.0.1:18870:127.0.0.1:8870"
HOSTS = {"100.105.79.96", "20.247.49.90"}
ACCOUNT = "yixun-face-tunnel"
ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"}
TEMPLATE_VERSION = "FACE_TEMPLATE_KEY_VERSION"
TEMPLATE_KEY = "FACE_TEMPLATE_MASTER_KEY"
RATE_LIMIT_KEY = "FACE_RATE_LIMIT_KEY"
LOCAL_KEY_NAMES = (TEMPLATE_KEY, RATE_LIMIT_KEY)
LOCAL_KEY_FIELDS = (TEMPLATE_VERSION, *LOCAL_KEY_NAMES)
DISABLED = {"FACE_AUTH_ENABLED": "false", "FACE_AUTH_SERVICE_AVAILABLE": "false"}


class Disabled(Exception):
    """A fixed, nonsecret reason to leave the optional feature disabled."""


def directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_mode & 0o022):
        raise Disabled("tmp 或 logs 不是当前用户独占写入的目录。")


def private_file(fd):
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600):
        raise Disabled("人脸配置文件必须由当前用户持有且权限为 0600。")


def read_file(path, maximum=16384):
    # O_NONBLOCK avoids waiting on a FIFO substituted for a regular file.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        private_file(stream.fileno())
        data = stream.read(maximum + 1)
        if len(data) > maximum:
            raise Disabled("人脸配置文件超过长度限制。")
        return data


def write_atomic(path, data, *, keep_existing=False):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="wb", dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            os.fchmod(stream.fileno(), 0o600)
            stream.write(data)
        if keep_existing:
            try:
                os.link(temporary, path)
            except FileExistsError:
                pass
        else:
            temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def as_env(values):
    return "".join(f"{key}={value}\n" for key, value in values.items()).encode("ascii")


def key_material(name, value):
    if name == TEMPLATE_VERSION:
        if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}", value):
            return value
    elif name == TEMPLATE_KEY and re.fullmatch(r"[0-9a-fA-F]{64}", value):
        return bytes.fromhex(value)
    elif re.fullmatch(r"[A-Za-z0-9+/]{43}=?", value):
        return base64.b64decode(value if value.endswith("=") else value + "=", validate=True)
    raise ValueError()


def checked_keys(values):
    material = {name: key_material(name, value) for name, value in values.items()}
    if TEMPLATE_KEY in material and material[TEMPLATE_KEY] == material.get(RATE_LIMIT_KEY):
        raise ValueError()
    return material


def read_local_keys(path):
    values = {}
    try:
        for line in read_file(path, 512).decode("ascii").splitlines():
            key, value = line.split("=", 1)
            if key not in LOCAL_KEY_FIELDS or key in values:
                raise ValueError()
            values[key] = value
        if len(values) != len(LOCAL_KEY_FIELDS):
            raise ValueError()
        return values, checked_keys(values)
    except ValueError:
        raise Disabled("本地人脸密钥文件无效；请从备份恢复原密钥文件。") from None


def local_keys(path, env):
    supplied = {name: env[name] for name in LOCAL_KEY_FIELDS if name in env}
    try:
        values, material = read_local_keys(path)
    except FileNotFoundError:
        values = material = None
    try:
        supplied_material = checked_keys(supplied)
    except ValueError:
        raise Disabled("环境中的人脸密钥无效；请核对 .env.local 或恢复原环境配置。") from None
    if values is not None:
        if any(material[name] != value for name, value in supplied_material.items()):
            raise Disabled("环境中的人脸密钥与本地文件不一致；请核对现有库原用的密钥配置。")
        return values
    if supplied:
        if len(supplied) != len(LOCAL_KEY_FIELDS):
            raise Disabled("环境中的人脸密钥配置不完整；请恢复原密钥文件或补齐原用的三项配置。")
        return supplied
    if env.get("FACE_TEMPLATE_PREVIOUS_KEYS"):
        raise Disabled("只找到人脸历史密钥；请恢复原用的当前密钥配置，不能自动生成。")
    if env.get("FACE_AUTH_LOCAL_DB_FRESH") != "true":
        raise Disabled("未找到人脸密钥；请恢复原密钥文件或原环境配置。"
                       "仅确认是全新隔离库时才可设置 FACE_AUTH_LOCAL_DB_FRESH=true。")
    generated = {name: base64.b64encode(secrets.token_bytes(32)).decode("ascii")
                 for name in LOCAL_KEY_NAMES}
    write_atomic(path, as_env({**generated, TEMPLATE_VERSION: "v1"}), keep_existing=True)
    return read_local_keys(path)[0]


def project_database(env):
    port = env.get("MYSQL_PORT", "")
    if not re.fullmatch(r"[0-9]{1,5}", port) or not 0 < int(port) <= 65535:
        return False
    urls = [env.get(key) for key in (
        "DB_URL", "SPRING_DATASOURCE_URL", "SPRING_DATASOURCE_HIKARI_JDBCURL",
        "SPRING_DATASOURCE_HIKARI_JDBC_URL")]
    urls = [url for url in urls if url]
    if not urls or not all(re.fullmatch(
            rf"jdbc:mysql://127\.0\.0\.1:{port}/population_miniterm_local(?:\?[^#\s]*)?", url)
            for url in urls):
        return False
    if any(env.get(key) for key in (
        "SPRING_APPLICATION_JSON", "SPRING_CONFIG_LOCATION", "SPRING_CONFIG_ADDITIONAL_LOCATION",
        "SPRING_CONFIG_IMPORT", "SPRING_CONFIG_NAME", "SPRING_DATASOURCE_JNDI_NAME"
    )):
        return False
    return not any(re.search(r"-D(?:spring\.(?:datasource|config)\.|spring\.application\.json|DB_URL=)",
                             env.get(key, ""), re.IGNORECASE)
                   for key in ("JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS"))


def pinned_host(known_hosts):
    try:
        lines = [line.split() for line in read_file(known_hosts).decode("ascii").splitlines()
                 if line.strip() and not line.lstrip().startswith("#")]
        if len(lines) != 1 or len(lines[0]) < 3:
            raise ValueError()
        host, algorithm, key = lines[0][:3]
        wire = base64.b64decode(key, validate=True)
        ed25519_prefix = b"\0\0\0\x0bssh-ed25519\0\0\0\x20"
        if (host not in HOSTS or algorithm != "ssh-ed25519"
                or not wire.startswith(ed25519_prefix) or len(wire) != len(ed25519_prefix) + 32):
            raise ValueError()
    except (ValueError, binascii.Error):
        raise Disabled("known_hosts 必须只含一条已批准 IPv4 地址及其 Ed25519 主机公钥。") from None
    return host


def ssh_env():
    agent = os.environ.get("SSH_AUTH_SOCK")
    return {**ENV, "SSH_AUTH_SOCK": agent} if agent else ENV


def capture(args, timeout=2):
    return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                          timeout=timeout, env=ssh_env() if args[0] == SSH else ENV, check=False)


def darwin_argv(pid):
    """Read argument boundaries from macOS; ps renders spaces ambiguously."""
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2, PID
    libc = ctypes.CDLL(None, use_errno=True)
    sysctl = libc.sysctl
    sysctl.argtypes = (ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
                       ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t)
    sysctl.restype = ctypes.c_int
    arg_max = os.sysconf("SC_ARG_MAX")
    if not 4 < arg_max <= 2**22:
        return None
    size = ctypes.c_size_t(arg_max)
    buf = ctypes.create_string_buffer(arg_max)
    if sysctl(mib, 3, buf, ctypes.byref(size), None, 0):
        return None
    return decode_darwin_argv(buf.raw[:size.value])


def decode_darwin_argv(raw):
    if len(raw) <= 4:
        return None
    count, = struct.unpack_from("=i", raw)
    exe_end = raw.find(b"\0", 4)
    if not 0 < count <= 256 or exe_end < 0:
        return None
    fields = raw[exe_end + 1:].lstrip(b"\0").split(b"\0", count)
    if len(fields) != count + 1:
        return None
    return os.fsdecode(raw[4:exe_end]), [os.fsdecode(field) for field in fields[:count]]


def start_time(pid):
    output = capture(["/bin/ps", "-p", str(pid), "-o", "lstart="])
    value = output.stdout.strip()
    if output.returncode != 0 or not value:
        return None
    return value.decode("ascii")


def port_free():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind((LOOPBACK, PORT))
        return True
    except OSError:
        return False


def listener_is_owned(pid):
    result = capture(["/usr/sbin/lsof", "-nP", "-a", "-p", str(pid),
                      f"-iTCP@{LOOPBACK}:{PORT}", "-sTCP:LISTEN", "-Fpn"])
    lines = result.stdout.splitlines()
    return result.returncode == 0 and f"p{pid}".encode() in lines and (
        f"n{LOOPBACK}:{PORT}".encode() in lines)


def probe(path, expected, token):
    # Direct loopback only: no environment proxy, redirect, subprocess argv or output.
    conn = HTTPConnection(LOOPBACK, PORT, timeout=1)
    try:
        conn.request("GET", path, headers={"X-Face-Internal-Token": token})
        response = conn.getresponse()
        if response.status != 200:
            return False
        payload = response.read(4097)
        if len(payload) > 4096:
            return False
        body = json.loads(payload)
        return isinstance(body, dict) and body.get("status") == expected
    except (OSError, ValueError, HTTPException):
        return False
    finally:
        conn.close()


class Tunnel:
    def __init__(self, root):
        self.tmp = root / "tmp"
        self.logs = root / "logs"
        self.identity = self.tmp / "ssh-yixun-face" / "id_ed25519"
        self.known = self.identity.with_name("known_hosts")
        self.runtime = self.tmp / "face-auth-runtime.env"
        self.pidfile = self.tmp / "yixun-face-tunnel.pid"
        self.keyfile = self.tmp / "face-auth-local-keys.env"

    @contextmanager
    def exclusive(self):
        # The existing macOS workflow already requires Python 3.
        import fcntl
        directory(self.tmp)
        fd = os.open(self.tmp / "yixun-face-tunnel.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            private_file(fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Disabled("另一次本地人脸隧道启停仍在进行。") from None
            yield
        finally:
            os.close(fd)

    def command(self, host):
        # OpenSSH expands percent and dollar expressions in UserKnownHostsFile.
        # Reject such worktree paths rather than reading a different pin file.
        pin = self.known.as_posix()
        if any(c in pin for c in '"\\%$\r\n'):
            raise Disabled("工作区路径含 OpenSSH known_hosts 配置不支持的字符。")
        return [
            SSH, "-F", "/dev/null", "-i", str(self.identity),
            "-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
            "-o", "ForwardAgent=no", "-o", "HostKeyAlgorithms=ssh-ed25519",
            "-o", f'UserKnownHostsFile="{pin}"', "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "UpdateHostKeys=no", "-o", "CheckHostIP=no", "-o", "ConnectTimeout=5",
            "-o", "LogLevel=ERROR",
        ], f"{ACCOUNT}@{host}"

    def forward_command(self, host):
        base, target = self.command(host)
        return base + ["-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30",
                       "-o", "ServerAliveCountMax=3", "-N", "-L", FORWARD, target]

    def owned(self, state):
        if not isinstance(state, dict):
            return False
        pid, started, host = (state.get(key) for key in ("pid", "started", "host"))
        if type(pid) is not int or not 1 < pid < 2**31 or not isinstance(started, str):
            return False
        if not isinstance(host, str) or host not in HOSTS or start_time(pid) != started:
            return False
        return darwin_argv(pid) == (SSH, self.forward_command(host)) and start_time(pid) == started

    def state(self):
        try:
            return json.loads(read_file(self.pidfile, 1024))
        except (FileNotFoundError, UnicodeError, ValueError):
            return None

    def launch(self, host):
        directory(self.logs)
        log_flags = os.O_CREAT | os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(self.logs / "yixun-face-tunnel.log", log_flags, 0o600), "ab") as log:
            private_file(log.fileno())
            process = subprocess.Popen(self.forward_command(host), env=ssh_env(), stdin=subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=log, start_new_session=True)
        try:
            state = {"pid": process.pid, "started": start_time(process.pid), "host": host}
            if not self.owned(state):
                raise Disabled("无法核验新启动的 SSH 进程；请查看人脸隧道日志。")
            write_atomic(self.pidfile, (json.dumps(state) + "\n").encode("ascii"))
        except (Disabled, OSError, subprocess.TimeoutExpired):
            # This is the unreaped child just created above, not a PID loaded from disk.
            if process.poll() is None:
                process.terminate()
            raise
        return state

    def enable(self):
        try:
            read_file(self.identity, 16384)
            host = pinned_host(self.known)
        except FileNotFoundError:
            raise Disabled("未找到授权私钥或主机公钥，请先完成队友授权。") from None
        state = self.state()
        reused = self.owned(state)
        if reused and state["host"] != host:
            raise Disabled("主机公钥地址已更换，请先停止原人脸隧道。")
        if not reused and not port_free():
            raise Disabled("本地端口 18870 已被其他进程占用，未替换该进程。")
        base, target = self.command(host)
        result = capture(base + ["-T", target, "get-face-token"], timeout=10)
        if result.returncode:
            raise Disabled("SSH 取令牌失败，请检查授权、主机公钥和网络连接。")
        if not re.fullmatch(rb"[0-9a-f]{64}\r?\n?", result.stdout):
            raise Disabled("SSH 返回的内部令牌格式不符合约定。")
        token = result.stdout.rstrip(b"\r\n").decode("ascii")
        if not reused:
            state = self.launch(host)
        try:
            for attempt in range(12):
                pid = state["pid"]
                if not self.owned(state):
                    raise Disabled("SSH 隧道已退出；请检查人脸隧道日志。")
                if listener_is_owned(pid) and probe("/internal/v1/health", "UP", token):
                    if (self.owned(state) and listener_is_owned(pid)
                            and probe("/internal/v1/ready", "READY", token)):
                        return token
                if attempt < 11:
                    time.sleep(0.25)
            raise Disabled("人脸推理健康或就绪检查未通过；请检查人脸隧道日志。")
        except (Disabled, OSError, subprocess.TimeoutExpired):
            if not reused:
                try:
                    self.stop_process()
                except (Disabled, OSError, subprocess.TimeoutExpired):
                    print("无法确认新建的人脸隧道已停止，可用 --stop 重试。", file=sys.stderr)
            raise

    def start(self):
        self.runtime.unlink(missing_ok=True)
        values = dict(DISABLED)
        try:
            if not project_database(os.environ):
                raise Disabled("无法确认后端使用本项目回环 MySQL，本次不启用人脸认证。")
            keys = local_keys(self.keyfile, os.environ)
            token = self.enable()
            # Parent values, including FACE_TEMPLATE_PREVIOUS_KEYS, are already inherited.
            values.update({name: key for name, key in keys.items() if name not in os.environ})
            values.update({
                "FACE_AUTH_ENABLED": "true",
                "FACE_AUTH_SERVICE_AVAILABLE": "true",
                "FACE_INFERENCE_BASE_URL": f"http://{LOOPBACK}:{PORT}",
                "FACE_INTERNAL_TOKEN": token,
                "FACE_MODEL_BUNDLE_VERSION": "r02-bundle-v1",
                "FACE_PREPROCESS_VERSION": "r02-bgr112-sface-minifas80-v1",
                "FACE_POLICY_VERSION": "r02-policy-v1",
            })
            print(f"本项目人脸推理隧道已就绪：{LOOPBACK}:{PORT}。")
        except Disabled as issue:
            print(f"人脸认证已关闭：{issue}", file=sys.stderr)
        except subprocess.TimeoutExpired:
            print("人脸认证已关闭：SSH 或本地进程检查超时。", file=sys.stderr)
        except OSError:
            print("人脸认证已关闭：无法访问本地文件或启动 SSH。", file=sys.stderr)
        write_atomic(self.runtime, as_env(values))

    def stop_process(self):
        state = self.state()
        if self.owned(state):
            try:
                os.kill(state["pid"], signal.SIGTERM)
            except ProcessLookupError:
                pass
            for _ in range(20):
                if not self.owned(state):
                    break
                time.sleep(0.25)
            else:
                raise Disabled("已发送停止信号但 SSH 尚未退出；已保留 PID 记录。")
        self.pidfile.unlink(missing_ok=True)


def main():
    if sys.platform != "darwin":
        print("此辅助脚本仅支持 macOS。", file=sys.stderr)
        return 1
    if sys.argv[2:] not in ([], ["--stop"]):
        print("用法：start-face-tunnel.sh [--stop]", file=sys.stderr)
        return 2
    tunnel = Tunnel(Path(sys.argv[1]))
    os.umask(0o077)
    try:
        with tunnel.exclusive():
            if sys.argv[2:]:
                tunnel.runtime.unlink(missing_ok=True)
                tunnel.stop_process()
            else:
                tunnel.start()
        return 0
    except Disabled as issue:
        print(f"无法完成本地人脸隧道操作：{issue}", file=sys.stderr)
    except (OSError, subprocess.TimeoutExpired):
        print("无法完成本地人脸隧道操作：请检查本地文件权限和 SSH 进程状态。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
