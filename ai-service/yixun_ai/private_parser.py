"""短生命周期的文件解析进程，使用管道收发数据，不创建明文临时文件。"""
import json
import sys

from .private_extract import extract


def main():
    if sys.platform.startswith("linux"):
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (256 * 1024**2,) * 2)
    name = sys.stdin.buffer.readline(1024).decode().strip()
    content = sys.stdin.buffer.read()
    try:
        result = {"chunks": extract(name, content)}
    except ValueError as exc:
        result = {"error": str(exc)[:140]}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode())


if __name__ == "__main__":
    main()
