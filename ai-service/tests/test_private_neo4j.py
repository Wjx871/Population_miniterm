"""仅模拟 HTTP 接口，不需要运行 Neo4j 或配置数据库凭证。"""

from hashlib import sha256

import httpx
import pytest

from yixun_ai.private_neo4j import PrivateGraph, PrivateGraphError, digest


URL = "http://127.0.0.1:27474"
DOC, OTHER, JOB, NEW = (x * 32 for x in "abcd")
FACT = {"subject": "申领登记", "relation": "需要材料", "object": "居民证", "quote": "携带居民证"}
SUBJECT, TARGET = digest("申领登记"), digest("居民证")
EDGE = [0, SUBJECT, "需要材料", TARGET]
EMPTY = [1, 0, []]


@pytest.fixture
def api(monkeypatch):
    calls, rows = [], []

    def post(url, **options):
        assert url == URL + "/db/neo4j/query/v2"
        assert options["auth"] == ("private", "test-password")
        assert not options["trust_env"] and not options["follow_redirects"]
        calls.append(options["json"])
        return httpx.Response(202, request=httpx.Request("POST", url), json={"data": {"values": rows}})

    monkeypatch.setattr(httpx, "post", post)
    return PrivateGraph(URL + "/", "private", "test-password"), calls, rows


def test_publish_one_scoped_statement_with_no_document_text(api):
    graph, calls, rows = api
    rows.append([2, 1])
    chunks = [{"facts": []}, {"name": "内部.txt", "text": "测试人员", "facts": [FACT]}]
    for _ in range(2):
        assert graph.publish(9, DOC, JOB, chunks) == 1
    assert len(calls) == 2 and calls[0] == calls[1]
    assert SUBJECT == sha256("申领登记".encode()).hexdigest()
    assert calls[0]["parameters"] == {
        "owner": 9, "document": DOC, "job": JOB, "chunks": [
            {"ordinal": 1, "facts": []},
            {"ordinal": 2, "facts": [{"seq": 0, "subject": SUBJECT, "kind": "需要材料", "target": TARGET}]},
        ],
    }
    assert "DETACH DELETE old" in calls[0]["statement"]
    assert not any(value in str(calls) for value in ("内部.txt", "测试人员", "申领登记", "居民证"))


def test_lookup_joins_facts_by_seq_and_preserves_empty_segments(api):
    graph, calls, rows = api
    assert graph.lookup(9, {}) == {} and not calls
    seq1 = [1, digest("另一事项"), "申请时段", digest("每周一")]
    rows.extend([[DOC, JOB, 2, [EMPTY, [2, 2, [EDGE, seq1]]]], [OTHER, NEW, 1, [EMPTY]]])
    assert graph.lookup(9, {DOC: JOB, OTHER: NEW}) == {DOC: [(2, *EDGE), (2, *seq1)], OTHER: []}
    assert len(calls) == 1 and "a.seq = e.seq" in calls[0]["statement"]
    assert calls[0]["parameters"] == {"owner": 9, "snapshots": [
        {"owner": 9, "document": DOC, "job": JOB}, {"owner": 9, "document": OTHER, "job": NEW}]}


def test_remove_one_job_even_if_already_gone(api):
    graph, calls, rows = api
    rows.append([0])
    graph.remove(9, DOC, JOB)
    assert calls[0]["parameters"] == {"owner": 9, "document": DOC, "job": JOB}
    assert "owner: $owner, document: $document, job: $job" in calls[0]["statement"]


@pytest.mark.parametrize("values", [
    [], [[OTHER, JOB, 1, [EMPTY]]], [[DOC, NEW, 1, [EMPTY]]], [[DOC, JOB, 1, [EMPTY]]] * 2,
    [[DOC, JOB, 2, [EMPTY]]], [[DOC, JOB, 1, [[2, 0, []]]]], [[DOC, JOB, 1, [[1, 1, []]]]],
    [[DOC, JOB, 1, [[1, 2, [EDGE, EDGE]]]]], [[DOC, JOB, 1, [[1, 1, [[0, SUBJECT, "其他", TARGET]]]]]],
    [[DOC, JOB, 1, [[1, 1, [[0, SUBJECT, "要求", "明文"]]]]]], [[DOC, JOB, 1, [[1, 0, ""]]]],
])
def test_lookup_rejects_stale_missing_and_malformed_facts(api, values):
    graph, _, rows = api
    rows.extend(values)
    with pytest.raises(PrivateGraphError):
        graph.lookup(9, {DOC: JOB})


@pytest.mark.parametrize("chunks", [
    [], [{}], [{"facts": ""}], [{"facts": [{**FACT, "relation": "其他敏感内容"}]}],
    [{"facts": [{**FACT, "object": None}]}], [{"facts": [{**FACT, "subject": ""}]}],
])
def test_publish_rejects_malformed_input_before_http(api, chunks):
    graph, calls, _ = api
    with pytest.raises(PrivateGraphError):
        graph.publish(9, DOC, JOB, chunks)
    assert not calls


@pytest.mark.parametrize("scope", [(False, DOC, JOB), (0, DOC, JOB), (2**63, DOC, JOB),
                                    (9, "其他资料", JOB), (9, DOC, None)])
def test_rejects_invalid_snapshot_scope(api, scope):
    graph, calls, _ = api
    with pytest.raises(PrivateGraphError):
        graph.remove(*scope)
    assert not calls


@pytest.mark.parametrize("url", [
    "http://localhost:7474", "http://127.0.0.1:user@example.org:7474", "http://127.0.0.1:7474/db",
    "http://127.0.0.1:7474?q=1", "http://127.0.0.1:65536", "http://192.168.1.1:7474", "", None,
])
def test_only_explicit_loopback_http_endpoint(url):
    with pytest.raises(PrivateGraphError):
        PrivateGraph(url, "private", "test-password")


@pytest.mark.parametrize(("user", "password"), [(" ", "password"), ("private", "")])
def test_no_default_credentials(user, password):
    with pytest.raises(PrivateGraphError):
        PrivateGraph(URL, user, password)


@pytest.mark.parametrize("status", [None, 307, 401, 500, 202, 200])
def test_does_not_expose_database_errors(monkeypatch, status):
    def post(url, **options):
        if status is None:
            raise httpx.ReadTimeout("secret")
        payload = {"errors": [{"message": "secret"}], "data": {"values": [[0]]}} if status == 202 else "secret"
        return httpx.Response(status, request=httpx.Request("POST", url), json=payload)

    monkeypatch.setattr(httpx, "post", post)
    with pytest.raises(PrivateGraphError) as error:
        PrivateGraph(URL, "private", "test-password").remove(9, DOC, JOB)
    assert "secret" not in str(error.value)
