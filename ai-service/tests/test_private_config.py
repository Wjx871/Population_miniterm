"""私库配置的全离线测试。所有配置路径、用户输入和 HTTP 传输均隔离。"""

from functools import partial
from getpass import GetPassWarning
import json
from stat import S_IMODE
import warnings

import httpx
import pytest

from yixun_ai import private_config as cfg
from yixun_ai.private_remote import PrivateRemote


KEY = "unit-only-secret"


@pytest.fixture(autouse=True)
def requests(tmp_path, monkeypatch):
    calls = []
    for name in cfg.ENV_KEYS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("YIXUN_LIBRARY_DIR", str(tmp_path))
    monkeypatch.setattr(cfg, "DEFAULT_DIRECTORY", tmp_path)
    monkeypatch.setattr(cfg, "getpass", lambda _: KEY)

    def answer(request):
        calls.append(request)
        if request.url.path == "/v1/embeddings":
            return httpx.Response(200, json={"data": [{"index": i, "embedding": [1, i]} for i in range(2)]})
        assert request.url.path == "/v1/rerank"
        return httpx.Response(200, json={"results": [{"index": i, "relevance_score": .8} for i in range(2)]})

    monkeypatch.setattr(cfg, "PrivateRemote", partial(PrivateRemote, transport=httpx.MockTransport(answer)))
    return calls


def test_setup_and_live_toggle_never_send_private_content(tmp_path, requests, capsys):
    (tmp_path / "library.sqlite3").write_bytes(b"private-data")
    assert cfg.configured_remote(tmp_path) is None
    assert cfg.main([]) == 0
    path = tmp_path / "retrieval.json"
    assert S_IMODE(path.stat().st_mode) == 0o600
    original = path.read_bytes()
    assert len(requests) == 2
    embed, rank = requests
    for request in requests:
        assert request.url.host == "api.siliconflow.cn"
        assert request.headers["authorization"] == f"Bearer {KEY}"
        assert b"private-data" not in request.content and KEY.encode() not in request.content
    assert json.loads(embed.content)["model"] == "BAAI/bge-m3"
    assert json.loads(rank.content)["model"] == "BAAI/bge-reranker-v2-m3"
    assert json.loads(rank.content)["documents"] == json.loads(embed.content)["input"]
    assert len(json.loads(embed.content)["input"]) == 2

    assert cfg.configured_remote(tmp_path).host == "api.siliconflow.cn"
    assert cfg.main(["--check"]) == 0
    assert path.read_bytes() == original
    assert cfg.main(["--disable"]) == 0
    assert cfg.configured_remote(tmp_path) is None
    assert cfg.main(["--check"]) != 0
    assert len(requests) == 4
    assert cfg.main(["--enable"]) == 0
    assert cfg.configured_remote(tmp_path).host == "api.siliconflow.cn"
    assert path.read_bytes() == original and len(requests) == 6
    captured = capsys.readouterr()
    assert KEY not in captured.out + captured.err


@pytest.mark.parametrize("failure", ["embeddings", "rerank", "replace"])
def test_update_failure_retains_previous_file(tmp_path, monkeypatch, failure, capsys):
    cfg._save(tmp_path, "old-unit-only-secret", True)
    path = tmp_path / cfg.FILE_NAME
    old = path.read_bytes()
    if failure == "replace":
        def fail(*args):
            raise OSError(KEY)
        monkeypatch.setattr(cfg.os, "replace", fail)
    else:
        def reject(request):
            assert path.read_bytes() == old
            if request.url.path == "/v1/" + failure:
                return httpx.Response(401, text=KEY)
            return httpx.Response(200, json={"data": [{"index": i, "embedding": [1]} for i in range(2)]})
        monkeypatch.setattr(cfg, "PrivateRemote", partial(PrivateRemote, transport=httpx.MockTransport(reject)))
    assert cfg.main([]) != 0
    assert path.read_bytes() == old and list(tmp_path.iterdir()) == [path]
    captured = capsys.readouterr()
    assert KEY not in captured.err + captured.out


@pytest.mark.parametrize("invalid", ["symlink", "hardlink", "public", "writable", "bad", "oversize", "host", "flag"])
def test_unsafe_or_invalid_configuration_never_enables_remote(tmp_path, invalid, requests):
    cfg._save(tmp_path, KEY, True)
    path = tmp_path / cfg.FILE_NAME
    if invalid in {"symlink", "hardlink"}:
        other = path.rename(tmp_path / "other")
        (path.symlink_to if invalid == "symlink" else path.hardlink_to)(other)
    elif invalid == "public":
        path.chmod(0o644)
    elif invalid == "writable":
        tmp_path.chmod(0o777)
    elif invalid == "oversize":
        path.write_text(" " * 8200 + path.read_text())
    elif invalid == "host":
        path.write_text(json.dumps({"enabled": True, "key": KEY, "url": "https://other.invalid"}))
    elif invalid == "flag":
        path.write_text(json.dumps({"enabled": "true", "key": KEY}))
    else:
        path.write_bytes(b"not-json")
    assert cfg.configured_remote(tmp_path) is None
    assert cfg.main(["--check"]) != 0
    assert not requests


def test_environment_never_falls_back_to_file_or_public_credentials(tmp_path, monkeypatch, requests):
    monkeypatch.setenv("YIXUN_AI_RETRIEVAL_KEY", "other")
    assert cfg.configured_remote(tmp_path) is None
    cfg._save(tmp_path, KEY, True)
    url, key, embedding, rerank = cfg.ENV_KEYS
    monkeypatch.setenv(url, "https://private.invalid/v1")
    monkeypatch.setenv(embedding, "private-embedding")
    monkeypatch.setenv(rerank, "private-reranker")
    assert cfg.configured_remote(tmp_path) is None
    assert cfg.main(["--check"]) != 0 and not requests
    monkeypatch.setenv(key, "private-key")
    remote = cfg.configured_remote(tmp_path)
    assert (remote.host, remote.embedding_model, remote.rerank_model) == (
        "private.invalid", "private-embedding", "private-reranker")
    assert cfg.main(["--check"]) == 0
    assert requests[0].headers["authorization"] == "Bearer private-key"
    assert all(request.url.host == "private.invalid" for request in requests)
    assert cfg.main(["--disable"]) != 0
    assert json.loads((tmp_path / cfg.FILE_NAME).read_text())["enabled"]


def test_cli_no_visible_key_or_echo_fallback(monkeypatch, tmp_path, requests, capsys):
    def no_tty(prompt):
        warnings.warn("not a tty", GetPassWarning)
        return KEY
    monkeypatch.setattr(cfg, "getpass", no_tty)
    assert cfg.main([]) != 0
    assert cfg.main(["--key", KEY]) == 2
    assert cfg.main(["--enable"]) != 0
    assert not requests and not list(tmp_path.iterdir())
    captured = capsys.readouterr()
    assert KEY not in captured.err + captured.out


def test_default_directory_created_for_new_configuration(monkeypatch, tmp_path):
    monkeypatch.delenv("YIXUN_LIBRARY_DIR")
    directory = tmp_path / "new"
    monkeypatch.setattr(cfg, "DEFAULT_DIRECTORY", directory)
    assert cfg.main([]) == 0
    assert S_IMODE(directory.stat().st_mode) == 0o700
    assert cfg.configured_remote(directory).host == "api.siliconflow.cn"
