"""Start an isolated loopback-only copy of the policy assistant, with the H2 test data."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import webbrowser

from health import check

ROOT = Path(__file__).resolve().parents[2]
FRONT = ROOT / "frontend"
STATE = ROOT / "tmp" / "yixun-demo"
WINDOWS = os.name == "nt"
PYTHON = STATE / "venv" / ("Scripts/python.exe" if WINDOWS else "bin/python")
VITE = FRONT / "node_modules/vite/bin/vite.js"
HOST = "127.0.0.1"
UI, JAVA, AI = 15180, 18080, 21892
LOGIN = f"http://{HOST}:{UI}/login"


def isolated_env():
    # Do not inherit another checkout's database, cloud keys or service addresses.
    prefixes = ("SPRING_", "DB_", "JWT_", "POLICY_", "FACE_", "VITE_", "YIXUN_", "POPULATION_",
                "REDIS_", "RABBITMQ_", "BAIDU_", "DEEPSEEK_", "SILICONFLOW_", "AI_", "OCR_",
                "SERVER_", "MAVEN_", "PYTHON", "VIRTUAL_ENV", "JAVA_TOOL_OPTIONS",
                "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "NODE_OPTIONS", "CLASSPATH")
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(prefixes)}
    env.update(PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", HF_HUB_OFFLINE="1",
               TRANSFORMERS_OFFLINE="1", NO_PROXY="127.0.0.1,localhost,::1")
    return env


def verify_tools(env):
    if not (3, 11) <= sys.version_info[:2] < (3, 14):
        raise RuntimeError("请安装 Python 3.12（支持 3.11 到 3.13）")
    for tool in ("node", "npm.cmd" if WINDOWS else "npm", "javac", "java"):
        if not shutil.which(tool):
            raise RuntimeError(f"找不到 {tool}，请安装 Node.js 22.12+ 和 JDK 17 或 21，并配置 PATH")
    version = subprocess.check_output(["node", "-v"], env=env, text=True).strip()
    major, minor, *_ = map(int, version.lstrip("v").split("."))
    if not ((major == 20 and minor >= 19) or (major, minor) >= (22, 12)):
        raise RuntimeError(f"Node.js {version} 版本不适用，建议 22.12+ 或 24")
    jdk = subprocess.check_output(["javac", "-version"], env=env, stderr=subprocess.STDOUT)
    if not re.search(rb"javac (17|21)\.", jdk):
        raise RuntimeError("请使用 JDK 17 或 21，检查 JAVA_HOME 和 PATH")
    for port in (UI, JAVA, AI):
        with socket.socket() as sock:
            try:
                if not WINDOWS:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind((HOST, port))
            except OSError:
                raise RuntimeError(f"端口 {port} 被占用，未停止已有进程。请先关闭上一次启动的窗口或检查端口。") from None


def prepare(env, offline):
    requirements = ROOT / "scripts/demo/requirements.txt"
    stamp = STATE / "venv" / ".requirements"
    digest = hashlib.sha256(requirements.read_bytes() +
                            (ROOT / "ai-service/requirements-api.lock").read_bytes()).hexdigest()
    current = (PYTHON.exists() and stamp.exists() and stamp.read_text().strip() == digest)
    if offline and not (current and VITE.exists() and (STATE / ".ready").exists()):
        raise RuntimeError("请先联网完整启动一次，看到「已就绪」后再尝试离线启动。")
    if not PYTHON.exists():
        print("创建独立 Python 环境…")
        subprocess.run([sys.executable, "-m", "venv", STATE / "venv"], env=env, check=True)
    if not current:
        print("安装知识服务依赖…")
        subprocess.run([PYTHON, "-m", "pip", "install", "--disable-pip-version-check",
                        "--require-hashes", "--only-binary=:all:", "-r", requirements],
                       env=env, check=True)
        stamp.write_text(digest)
    if not VITE.exists():
        print("安装前端依赖…")
        npm = "npm.cmd" if WINDOWS else "npm"
        subprocess.run([npm, "ci", "--prefer-offline", "--no-audit", "--no-fund"],
                       cwd=FRONT, env=env, check=True)


def java_env(env, key):
    # schema.sql is a test fixture. Only initialize an embedded, fresh in-memory database.
    database = ("jdbc:h2:mem:yixun_" + secrets.token_hex(8)
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE")
    settings = {
        "spring.datasource.url": database,
        "spring.datasource.hikari.jdbc-url": database,
        "spring.datasource.driver-class-name": "org.h2.Driver",
        "spring.datasource.username": "sa", "spring.datasource.password": "",
        "spring.sql.init.mode": "embedded",
        "spring.sql.init.schema-locations": ["file:src/test/resources/schema.sql",
                                             "file:scripts/demo/access.sql",
                                             "file:scripts/demo/dashboard.sql"],
        "server.address": HOST, "server.port": JAVA,
        "security.jwt.secret": secrets.token_hex(40),
        "security.jwt.revocation.mode": "SINGLE_INSTANCE_LOCAL",
        "population.datasource.replica.enabled": False,
        "population.scheduling.enabled": False, "population.s2.remote.enabled": False,
        "population.redis.enabled": False, "population.rabbitmq.enabled": False,
        "population.ai.precheck.enabled": False, "population.ai.precheck.rabbit-enabled": False,
        "population.ai.precheck.resolution-cleanup-enabled": False,
        "face.auth.enabled": False, "face.auth.service-available": False,
        "policy.python.enabled": False, "policy.ai.enabled": False,
        "policy.rag.enabled": True, "policy.rag.url": f"http://{HOST}:{AI}",
        "policy.library.url": f"http://{HOST}:{AI}",
        "policy.library.service-key": key, "policy.rag.service-key": key,
    }
    return dict(env, SPRING_CONFIG_LOCATION="classpath:/application.properties",
                SPRING_APPLICATION_JSON=json.dumps(settings, separators=(",", ":")),
                MAVEN_OPTS="-Xmx320m -XX:ActiveProcessorCount=2")


def spawn(children, name, command, cwd, env):
    log = STATE / f"{name}.log"
    options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if WINDOWS
               else {"start_new_session": True})
    with log.open("wb") as stream:
        process = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                   stdout=stream, stderr=subprocess.STDOUT, **options)
    children[name] = process


def verify_running(children):
    for name, process in children.items():
        if process.poll() is not None:
            raise RuntimeError(f"{name} 已退出，请查看 {STATE / (name + '.log')}")


def await_ready(children, name, port, path, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        verify_running(children)
        connection = http.client.HTTPConnection(HOST, port, timeout=2)
        try:
            connection.request("GET", path)
            if connection.getresponse().status == 200:
                return
        except (OSError, http.client.HTTPException):
            pass
        finally:
            connection.close()
        time.sleep(0.6)
    raise RuntimeError(f"{name} 超时，请查看 {STATE / (name + '.log')}")


def stop(children):
    for process in reversed(list(children.values())):
        if process.poll() is not None:
            continue
        try:
            if WINDOWS:
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            if WINDOWS:
                process.kill()
            else:
                os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def start(children, args):
    env = isolated_env()
    verify_tools(env)
    STATE.mkdir(parents=True, exist_ok=True)
    prepare(env, args.offline)
    key = secrets.token_hex(32)
    print(f"正在启动知识服务与 Java，请稍候。日志目录 {STATE}")
    spawn(children, "knowledge", [PYTHON, "-m", "uvicorn", "yixun_ai.app:create_app",
          "--factory", "--host", HOST, "--port", str(AI), "--no-access-log"], ROOT / "ai-service",
          dict(env, YIXUN_AI_API_KEY=key, YIXUN_AI_RETRIEVAL="lexical",
               YIXUN_LIBRARY_DIR=str(STATE / "private-knowledge")))
    mvn = [str(ROOT / "mvnw.cmd")] if WINDOWS else ["sh", "./mvnw"]
    if args.offline:
        mvn.append("-o")
    spawn(children, "backend", mvn + ["-B", "-ntp", "test-compile", "spring-boot:run",
          "-Dspring-boot.run.useTestClasspath=true", "-Dspring-boot.run.jvmArguments=-Xmx384m"],
          ROOT, java_env(env, key))
    await_ready(children, "knowledge", AI, "/health", 90)
    print("正在等待 Java 后端。首次编译需要联网下载 Maven 依赖，可能需要几分钟。")
    await_ready(children, "backend", JAVA, "/api/health", 900)
    spawn(children, "frontend", ["node", VITE, "--host", HOST, "--port", str(UI), "--strictPort"],
          FRONT, dict(env, VITE_BACKEND_TARGET=f"http://{HOST}:{JAVA}", VITE_FACE_MEDIAPIPE_ENABLED="false"))
    await_ready(children, "frontend", UI, "/login", 90)
    check(UI, JAVA, AI, "admin", "123456")
    (STATE / ".ready").touch()
    print(f"\n已就绪  {LOGIN}\n本机合成账号 admin / 123456。保留此窗口，结束时按回车停止本次服务。")
    if not args.no_browser:
        webbrowser.open(LOGIN)
    input()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="检查已启动的三个服务")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    parser.add_argument("--offline", action="store_true", help="完成首次启动后，用 Maven 离线模式运行")
    args = parser.parse_args()
    children = {}
    try:
        if args.check:
            check(UI, JAVA, AI, "admin", "123456")
        else:
            start(children, args)
    except (KeyboardInterrupt, EOFError):
        print("结束运行")
    except (RuntimeError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(f"[失败] {exc}")
    finally:
        stop(children)


if __name__ == "__main__":
    main()
