"""私库检索独立配置。读取不发起网络请求，只有显式命令才会执行连通性探测。"""

from getpass import GetPassWarning, getpass
import json
import os
from pathlib import Path
import stat
import sys
from tempfile import NamedTemporaryFile
import warnings

from .private_remote import PrivateRemote
from .remote_retrieval import RemoteRetrievalError


DEFAULT_DIRECTORY = Path(__file__).resolve().parents[2] / "data/private-knowledge"
FILE_NAME = "retrieval.json"
ENV_KEYS = ("YIXUN_LIBRARY_RETRIEVAL_URL", "YIXUN_LIBRARY_RETRIEVAL_KEY",
            "YIXUN_LIBRARY_EMBEDDING_MODEL", "YIXUN_LIBRARY_RERANK_MODEL")
USAGE = "用法：python -B -m yixun_ai.private_config [--check | --disable | --enable]"


def _provider(key: str) -> PrivateRemote:
    # 文件只存密钥和开关，不允许通过修改文件把已有密钥转发给另一个地址。
    if len(key) > 2048:
        raise ValueError()
    return PrivateRemote("https://api.siliconflow.cn/v1", key, "BAAI/bge-m3", "BAAI/bge-reranker-v2-m3")


def _check_directory(directory: Path):
    if os.name != "posix":
        # 无法确认 POSIX 文件权限时只接受显式环境配置。
        raise PermissionError()
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise PermissionError()


def _read(directory: Path) -> dict:
    _check_directory(directory)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(directory / FILE_NAME, flags), "rb") as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 8192):
            raise PermissionError()
        data = json.loads(source.read(8193))
    if (not isinstance(data, dict) or set(data) != {"enabled", "key"}
            or type(data["enabled"]) is not bool or not isinstance(data["key"], str)):
        raise ValueError()
    return data


def configured_remote(directory: Path) -> PrivateRemote | None:
    """每次请求读当前配置。环境优先，残缺的环境配置绝不从文件补齐。"""
    try:
        if any(name in os.environ for name in ENV_KEYS):
            return PrivateRemote(*(os.environ.get(name, "") for name in ENV_KEYS))
        data = _read(directory)
        return _provider(data["key"]) if data["enabled"] else None
    except (OSError, ValueError, RecursionError):
        return None


def _save(directory: Path, key: str, enabled: bool):
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    _check_directory(directory)
    temporary = None
    try:
        with NamedTemporaryFile("w", dir=directory, prefix=".retrieval-", delete=False, encoding="utf-8") as dest:
            temporary = Path(dest.name)
            os.fchmod(dest.fileno(), 0o600)
            json.dump({"enabled": enabled, "key": key}, dest)
            dest.flush()
            os.fsync(dest.fileno())
        os.replace(temporary, directory / FILE_NAME)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def _probe(remote: PrivateRemote):
    texts = ["办事大厅周一开放。", "城市公园里有一片草坪。"]
    session = remote.session()
    vectors = session.embed(texts)
    if remote.rerank_model:
        session.rerank("办事大厅哪天开放？", texts)
    print(f"向量接口通过（{len(vectors[0])} 维），" + ("重排序接口通过。" if remote.rerank_model else "未配置重排序。"))


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args in (["--help"], ["-h"]):
        print(USAGE)
        print("不带参数时隐藏输入硅基流动 API Key。探测仅发送固定的合成例句。")
        return 0
    if args not in ([], ["--check"], ["--enable"], ["--disable"]):
        # 不回显错误参数，以免误传的密钥出现在帮助或日志内。
        print(USAGE, file=sys.stderr)
        return 2
    directory = Path(os.getenv("YIXUN_LIBRARY_DIR") or DEFAULT_DIRECTORY)
    try:
        if args == ["--check"]:
            remote = configured_remote(directory)
            if remote is None:
                print("远程检索未启用，或配置内容及权限无效。", file=sys.stderr)
                return 1
            _probe(remote)
            return 0
        if any(name in os.environ for name in ENV_KEYS):
            print("存在私库检索环境变量。如需使用文件，请先移除相应变量并重启私库服务。", file=sys.stderr)
            return 1
        if args == ["--disable"]:
            _save(directory, _read(directory)["key"], False)
            print("已停用私库远程检索，保留密钥。可用 --enable 重新验证并启用。")
            return 0
        if args == ["--enable"]:
            key = _read(directory)["key"]
        else:
            # 缺少可隐藏输入的终端时中止，不回退到可见的标准输入。
            with warnings.catch_warnings():
                warnings.simplefilter("error", GetPassWarning)
                key = getpass("请输入硅基流动 API Key（隐藏输入）：").strip()
        _probe(_provider(key))
        _save(directory, key, True)
        print("已启用私库远程检索。每次远程查询仍需用户单独授权。")
        return 0
    except (GetPassWarning, KeyboardInterrupt, EOFError):
        print("已取消。请在支持隐藏输入的终端中执行。", file=sys.stderr)
    except RemoteRetrievalError:
        print("接口探测失败，请检查网络、密钥和模型可用性。原配置未修改。", file=sys.stderr)
    except (OSError, ValueError, RecursionError):
        print("配置操作失败，请检查密钥、私库目录和文件权限（0600）。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
