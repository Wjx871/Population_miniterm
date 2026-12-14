"""私库问答只执行实际需要的角色，检索结果必须通过本地核对才能进入回答。"""

from dataclasses import replace
import json

import pytest

from yixun_ai import private_search as policy
from yixun_ai.private_extract import extract


@pytest.fixture
def chunks():
    text = "# 户籍迁入\n所需材料：居住证明。\n# 居住证明\n办理地点：街道服务中心。"
    rows = extract("办理说明.md", text.encode())
    for i, (chunk, vector) in enumerate(zip(rows, policy.build_vectors(rows), strict=True), 1):
        chunk.update(documentId="private-db", name="办理说明.md", ordinal=i, version=3, vector=vector)
    return rows


def steps(result):
    run = result["agentRun"]
    assert run["task"] == "QUESTION" and run["elapsedMs"] >= 0
    assert all(s["elapsedMs"] >= 0 and type(s["count"]) is int and s["count"] >= 0 for s in run["steps"])
    previous = 0
    for step in run["steps"]:
        assert previous <= step["startUs"] <= step["endUs"] <= run["elapsedUs"]
        previous = step["endUs"]
    trace = json.dumps(run, ensure_ascii=False)
    assert not any(word in trace for word in ("private-db", "户籍迁入", "街道服务中心", "办理说明.md"))
    return [(s["role"], s["state"], s["count"]) for s in run["steps"]]


def test_graph_joins_only_verified_clauses(chunks):
    result = policy.search(chunks, "办理户籍迁入所需材料在哪里办理？", "GRAPH_RAG")
    assert steps(result) == [("COORDINATOR", "OK", 2), ("RETRIEVER", "OK", 2),
                             ("VERIFIER", "OK", 2), ("ANSWER", "OK", 2)]
    assert result["evidenceStatus"] == "PARTIAL"
    assert "街道服务中心" in result["answer"]


def test_sensitive_question_stops_before_retrieval(chunks, monkeypatch):
    def forbidden(*args):
        pytest.fail("敏感问题不应进入检索流程")

    monkeypatch.setattr(policy, "_retrieve", forbidden)
    result = policy.search(chunks, "户籍迁入的身份证号", "RAG", "REMOTE")
    assert result["evidenceStatus"] == "REFUSED"
    assert steps(result) == [("COORDINATOR", "BLOCKED", 0)]


def test_fallback_records_actual_source_not_remote_success(chunks):
    result = policy.search(chunks, "户籍迁入所需材料", "RAG", "REMOTE")
    assert result["retrieval"]["fallback"] == "REMOTE_UNCONFIGURED"
    assert steps(result)[1:] == [("RETRIEVER", "FALLBACK", 1), ("VERIFIER", "OK", 1), ("ANSWER", "OK", 1)]
    assert "居住证明" in result["answer"]


def test_no_evidence_is_distinct_from_tampering(chunks):
    result = policy.search(chunks, "户籍迁入需要交税吗？", "RAG")
    assert steps(result)[1:] == [("RETRIEVER", "EMPTY", 0), ("VERIFIER", "EMPTY", 0), ("ANSWER", "EMPTY", 0)]
    assert result["evidenceStatus"] == "INSUFFICIENT"


def assert_blocked(result):
    assert ("VERIFIER", "BLOCKED", 0) in steps(result)
    assert result["evidenceStatus"] == "INSUFFICIENT"
    assert not result["citations"] and not result["graphPaths"] and not result.get("related")
    assert not any(word in result["answer"] for word in ("居住证明", "街道服务中心", "其他单位"))


@pytest.mark.parametrize("override", [
    {"documentId": "unauthorized"}, {"version": "V1"}, {"ordinal": 2}, {"location": "第30页"},
    {"summary": "办理地点：其他单位。"}, {"index": 2}, {"sourceType": "PUBLIC_POLICY"},
])
def test_modified_retrieval_reference_is_not_answered(chunks, monkeypatch, override):
    original = policy._citation
    monkeypatch.setattr(policy, "_citation", lambda c, i: dict(original(c, i), **override))
    assert_blocked(policy.search(chunks, "户籍迁入所需材料", "RAG"))


@pytest.mark.parametrize("override", [
    {"target": "其他单位"}, {"quote": "街道服务中心。"}, {"position": 0},
    {"subject": "其他单位"}, {"relation": "需要材料"},
])
def test_one_forged_hop_blocks_entire_answer(chunks, monkeypatch, override):
    original = policy._graph

    def forged(*args):
        edges = original(*args)
        return [replace(e, **override) if e.relation == "办理地点" else e for e in edges]

    monkeypatch.setattr(policy, "_graph", forged)
    assert_blocked(policy.search(chunks, "办理户籍迁入所需材料在哪里办理？", "GRAPH_RAG"))


@pytest.mark.parametrize("override", [{"quote": "街道服务中心。"}, {"object": "其他单位"}])
def test_stored_edge_alone_cannot_validate_invented_value_or_cut_quote(chunks, override):
    chunks[1]["facts"][0].update(override)
    assert_blocked(policy.search(chunks, "居住证明在哪里办理？", "GRAPH_RAG"))
