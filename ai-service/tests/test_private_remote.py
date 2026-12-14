"""离线模拟私库向量、重排协议。整个文件不连接第三方服务。"""

import json
from threading import Event
from time import monotonic

import httpx
import pytest

from yixun_ai import private_remote
from yixun_ai.private_remote import PrivateRemote
from yixun_ai.remote_retrieval import RemoteRetrievalError


BASE = "https://retrieval.example.invalid/v1"
KEY = "private-test-only"


def client(handler, **kwargs):
    return PrivateRemote(BASE, KEY, "embed", kwargs.get("rank", "rank"),
                         transport=httpx.MockTransport(handler))


def embed_result(n, dimensions=2):
    return httpx.Response(200, json={"data": [
        {"index": i, "embedding": [1] * dimensions} for i in range(n)
    ]})


@pytest.mark.parametrize("url", [
    "http://example.invalid", "https://", "https://name:pass@example.invalid/",
    "https://@example.invalid/", "https://example.invalid/?key=foo", "https://example.invalid/#abc",
    "https://example.invalid:99999", "https://example.invalid:0", "https://wrong\\origin/",
    "", None, "https://not valid/", "https://example.invalid\n",
])
def test_disallow_unsafe_endpoints(url):
    with pytest.raises(ValueError):
        PrivateRemote(url, KEY, "embed")


@pytest.mark.parametrize("key,model", [(" ", "embed"), ("invalid\nvalue", "embed"), (KEY, "")])
def test_invalid_credentials_and_model(key, model):
    with pytest.raises(ValueError):
        PrivateRemote(BASE, key, model)


def test_cache_identity_depends_on_origin_path_and_model_but_not_credentials():
    remote = PrivateRemote(BASE, KEY, "embed")
    assert remote.host == "retrieval.example.invalid"
    assert PrivateRemote("https://example.invalid:8443/path", KEY, "embed").host == "example.invalid"
    assert len(remote.fingerprint) == 64
    assert KEY not in repr(remote) and KEY not in remote.fingerprint
    assert remote.fingerprint == PrivateRemote(BASE + "/", "rotated", "embed", "rank").fingerprint
    assert remote.fingerprint != PrivateRemote(BASE + "/other", KEY, "embed").fingerprint
    assert remote.fingerprint != PrivateRemote(BASE, KEY, "other").fingerprint


def test_batched_alignment_normalization_rerank_and_no_proxy(monkeypatch):
    options, requests = [], []
    client_type = httpx.Client

    def record_options(**kwargs):
        options.append(kwargs)
        return client_type(**kwargs)

    def respond(request):
        requests.append((request.url.path, json.loads(request.content)))
        assert request.headers["Authorization"] == "Bearer " + KEY
        assert request.headers["Accept-Encoding"] == "identity"
        if request.url.path.endswith("embeddings"):
            return httpx.Response(200, json={"data": [
                {"index": 1, "embedding": [0, -8]}, {"index": 0, "embedding": [3, 4]}]})
        return httpx.Response(200, json={"results": [
            {"index": 1, "relevance_score": .91}, {"index": 0, "relevance_score": .45}]})

    monkeypatch.setattr(httpx, "Client", record_options)
    session = client(respond).session()
    texts = ["一个片段", "另一片段"]
    assert session.embed(texts) == [(.6, .8), (0., -1.)]
    assert session.rerank("查询", texts) == [.45, .91]
    assert requests == [
        ("/v1/embeddings", {"model": "embed", "input": texts}),
        ("/v1/rerank", {"model": "rank", "query": "查询", "documents": texts,
                        "top_n": 2, "return_documents": False}),
    ]
    assert len(options) == 2
    assert all(o["trust_env"] is False and o["follow_redirects"] is False for o in options)
    assert session.texts == {}


@pytest.mark.parametrize("status", [301, 302, 307, 308, 401, 429, 503])
def test_no_redirect_retry_or_sensitive_error_detail(status):
    requests = []

    def respond(request):
        requests.append(request.url.path)
        return httpx.Response(status, text="私有正文", headers={"location": "https://other.invalid/"})

    with pytest.raises(RemoteRetrievalError) as caught:
        client(respond).session().embed(["私有正文"])
    assert requests == ["/v1/embeddings"]
    assert str(caught.value) == "EMBEDDINGS_UNAVAILABLE"
    assert caught.value.__cause__ is None


@pytest.mark.parametrize("reply", [
    b"not-json", b"[]", b'{"data":[]}', b'{"data":[{"index":0,"embedding":[NaN]}]}',
    b'{"data":[{"index":0,"embedding":[1e308]}]}', b'{"data":[{"index":0,"embedding":[false]}]}',
    b'{"data":[{"index":0,"embedding":[0,0]}]}', b'{"data":[{"index":true,"embedding":[1]}]}',
    b'{"data":[{"index":1,"embedding":[1]}]}', b'x' * (2 * 1024**2 + 1),
], ids=["malformed", "not-object", "missing", "nan", "large", "boolean", "zero", "bad-index",
        "out-of-order", "oversized"])
def test_embedding_rejects_invalid_bodies(reply):
    with pytest.raises(RemoteRetrievalError):
        client(lambda _: httpx.Response(200, content=reply)).session().embed(["文本"])


def test_dimension_validation_across_batches_and_fresh_sessions():
    dimensions = iter([2, 3, 3])
    remote = client(lambda _: embed_result(1, next(dimensions)))
    session = remote.session()
    assert len(session.embed(["问题"])[0]) == 2
    with pytest.raises(RemoteRetrievalError, match="DIMENSION"):
        session.embed(["片段"])
    assert len(remote.session().embed(["下次查询"])[0]) == 3


@pytest.mark.parametrize("rows", [
    [{"index": 0, "relevance_score": 0}, {"index": 0, "relevance_score": .9}],
    [{"index": 0, "relevance_score": "0"}, {"index": 1, "relevance_score": .8}],
    [{"index": 0, "relevance_score": 0}, {"index": 1, "relevance_score": None}],
    [{"index": 0, "relevance_score": .8}],
])
def test_rerank_complete_and_numeric(rows):
    session = client(lambda _: httpx.Response(200, json={"results": rows})).session()
    with pytest.raises(RemoteRetrievalError):
        session.rerank("问题", ["一", "二"])
    assert session.texts == {}


def test_invalid_batches_and_disabled_reranking_never_sent():
    session = client(lambda _: pytest.fail("unexpected request"), rank="").session()
    for batch in ([], ["一"] * 17, [""], ["片段", None], ["字" * 2049]):
        with pytest.raises(RemoteRetrievalError):
            session.embed(batch)
        with pytest.raises(RemoteRetrievalError):
            session.rerank("问题", batch)
    with pytest.raises(RemoteRetrievalError):
        session.rerank("问题", ["片段"])


def test_session_cumulative_limits():
    requests = []

    def respond(request):
        data = json.loads(request.content)
        requests.append(data)
        if "input" in data:
            return embed_result(len(data["input"]))
        return httpx.Response(200, json={"results": [
            {"index": i, "relevance_score": 1} for i in range(len(data["documents"]))]})

    session = client(respond).session()
    session.embed(["问题"])
    for _ in range(4):
        session.embed(["片段"] * 16)
    session.rerank("问题", ["片段"] * 16)
    with pytest.raises(RemoteRetrievalError):
        session.embed(["额外片段"])
    with pytest.raises(RemoteRetrievalError):
        session.rerank("问题", ["额外片段"])
    assert len(requests) == 6


def test_shared_deadline_and_no_requests_after_timeout(monkeypatch):
    now = [100.]
    monkeypatch.setattr(private_remote, "monotonic", lambda: now[0])
    timeouts = []

    def respond(request):
        timeouts.append(request.extensions["timeout"]["read"])
        now[0] += 3.25
        if request.url.path.endswith("embeddings"):
            return embed_result(1)
        return httpx.Response(200, json={"results": [{"index": 0, "relevance_score": 1}]})

    session = client(respond).session()
    session.embed(["片段"])
    with pytest.raises(RemoteRetrievalError, match="TIMEOUT"):
        session.rerank("问题", ["片段"])
    with pytest.raises(RemoteRetrievalError, match="TIMEOUT"):
        session.embed(["问题"])
    assert timeouts == [6., 2.75]


def test_blocked_transport_cannot_extend_callers_budget(monkeypatch):
    released, finished = Event(), Event()
    monkeypatch.setattr(private_remote, "QUERY_BUDGET", .15)

    def respond(request):
        try:
            released.wait(2)
            return embed_result(1)
        finally:
            finished.set()

    start = monotonic()
    try:
        with pytest.raises(RemoteRetrievalError, match="TIMEOUT"):
            client(respond).session().embed(["片段"])
        assert monotonic() - start < 1.5
    finally:
        released.set()
        finished.wait(2)
