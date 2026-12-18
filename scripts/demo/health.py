"""检查本机邑循服务。默认免登录，--login 额外验证授权查询，不写入私库。"""

import argparse
import getpass
import http.client
import json
import sys


def _request(port, path, label, *, body=None, token=None):
    # 直接连接回环端口，不采纳代理变量，也不跟随跳转。
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    headers = {}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        if body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        conn.request("POST" if body is not None else "GET", path, body, headers)
        with conn.getresponse() as response:
            if response.status != 200:
                raise RuntimeError(f"{label}失败，端口 {port} 返回 HTTP {response.status}")
            return response.read(2 * 1024 * 1024)
    except (OSError, ValueError, TypeError, http.client.HTTPException):
        raise RuntimeError(f"{label}失败，请检查本机端口 {port} 及服务日志") from None
    finally:
        conn.close()


def _json(port, path, label, **kwargs):
    raw = _request(port, path, label, **kwargs)
    try:
        result = json.loads(raw)
    except (ValueError, RecursionError):
        raise RuntimeError(f"{label}未返回有效 JSON，请检查端口 {port} 与代理设置") from None
    if not isinstance(result, dict):
        raise RuntimeError(f"{label}响应格式异常")
    if not path.startswith("/api/"):
        return result
    if result.get("code") != 200:
        raise RuntimeError(f"{label}未通过，请检查服务配置或账号权限")
    return result.get("data")


def _check_graph(data):
    paths = data.get("graphPaths") if isinstance(data, dict) else None
    citations = data.get("citations") if isinstance(data, dict) else None
    if not (isinstance(paths, list) and isinstance(citations, list)
            and len(paths) == len(citations) == 2
            and all(isinstance(item, dict) for item in paths + citations)):
        raise RuntimeError("图谱未返回两条政策依据，请检查 Java 的 RAG 开关、地址和内部密钥")
    for subject in ("租房落户", "稳定就业落户"):
        if not any(
            path.get("subject") == subject and path.get("object") == "居住登记"
            and path.get("citationIndex") == ref.get("index") == index
            and str(ref.get("section")).endswith(subject)
            for path in paths for index, ref in enumerate(citations, 1)
        ):
            raise RuntimeError(f"图谱缺少{subject}对应的居住登记引用，请检查政策文件和图索引")


def check(frontend_port=5180, backend_port=8080, library_port=21892,
          username=None, password=None) -> None:
    ports = (frontend_port, backend_port, library_port)
    if not all(type(port) is int and 1 <= port <= 65535 for port in ports) or len(set(ports)) != 3:
        raise RuntimeError("请指定三个不同的有效端口")
    if (username is not None or password is not None) and not (
        isinstance(username, str) and username.strip() and isinstance(password, str) and password
    ):
        raise RuntimeError("请同时提供测试账号和密码")

    health = _json(library_port, "/health", "Python 知识服务")
    capabilities = health.get("capabilities")
    if health.get("status") != "UP":
        raise RuntimeError("Python 知识服务未就绪，请检查启动日志")
    if not isinstance(capabilities, dict) or capabilities.get("privateLibrary") is not True:
        raise RuntimeError("私库未启用，请检查 YIXUN_LIBRARY_DIR")
    print(f"[通过] 知识服务与私库已启用（{library_port}）")

    for port, label in ((backend_port, "Java 与数据库"), (frontend_port, "前端 API 代理")):
        data = _json(port, "/api/health", label)
        if not isinstance(data, dict) or data.get("database") != "UP":
            raise RuntimeError(f"{label}检查异常，请确认数据库可用且代理指向本次后端")
        print(f"[通过] {label}（{port}）")
    html = _request(frontend_port, "/login", "登录页")
    if b'id="app"' not in html or b'/src/main.js' not in html:
        raise RuntimeError("登录页缺少应用入口，请确认前端端口对应本项目的 Vite 服务")
    print(f"[通过] 前端入口 http://127.0.0.1:{frontend_port}/login")
    if username is None:
        return

    login = _json(frontend_port, "/api/auth/login", "密码登录",
                  body={"username": username, "password": password})
    token = login.get("token") if isinstance(login, dict) else None
    if not isinstance(token, str) or not token:
        raise RuntimeError("登录未返回会话令牌，请检查账号状态")
    print("[通过] 密码登录")
    try:
        if "statistics:view" in (login.get("user") or {}).get("permissions", []):
            _json(frontend_port, "/api/dashboard/overview", "工作台概览", token=token)
            _json(frontend_port, "/api/dashboard/charts", "工作台图表", token=token)
            print("[通过] 工作台概览与图表")
        elif username == "admin":
            raise RuntimeError("本机管理员缺少工作台统计权限，请检查 access.sql 的初始化")
        query = {"question": "青岛租房和稳定就业落户都要居住登记吗？",
                 "retrievalMode": "GRAPH_RAG", "asOf": "2025-01-01", "history": []}
        answer = _json(frontend_port, "/api/assistant/policy/query", "政策图谱查询",
                       token=token, body=query)
        _check_graph(answer)
        print("[通过] 租房落户和稳定就业落户各有一处居住登记依据")
        documents = _json(frontend_port, "/api/assistant/library/documents", "私库文档列表", token=token)
        if not isinstance(documents, list):
            raise RuntimeError("私库未返回文档列表，请检查账户权限和内部连接")
        print("[通过] 私库文档列表可读取")
    finally:
        # 清理失败时保留先发生的图谱或私库诊断。
        failed = sys.exc_info()[0] is not None
        try:
            _json(frontend_port, "/api/auth/logout", "退出检查会话", token=token, body={})
        except RuntimeError:
            if not failed:
                raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frontend-port", type=int, default=5180)
    parser.add_argument("--backend-port", type=int, default=8080)
    parser.add_argument("--library-port", type=int, default=21892)
    parser.add_argument("--login", action="store_true", help="交互输入账号与密码，验证图谱和私库")
    args = parser.parse_args()
    if args.login and not sys.stdin.isatty():
        parser.error("请在交互终端使用 --login，避免通过管道传递密码")
    try:
        username = input("测试账号　").strip() if args.login else None
        password = getpass.getpass("登录密码　") if args.login else None
        check(args.frontend_port, args.backend_port, args.library_port, username, password)
    except (KeyboardInterrupt, EOFError):
        sys.exit("检查已取消")
    except RuntimeError as exc:
        sys.exit(f"[未通过] {exc}")


if __name__ == "__main__":
    main()
