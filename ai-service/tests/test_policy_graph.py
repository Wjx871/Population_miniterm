from dataclasses import replace
from datetime import date
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from yixun_ai.app import DEFAULT_KNOWLEDGE, Settings, create_app
from yixun_ai.knowledge import KnowledgeIndex
from yixun_ai.models import PolicyQuery
from yixun_ai.neo4j_graph import Neo4jGraph
from yixun_ai.policy_graph import NO_HOME, REGISTER
from yixun_ai.rag import RagPipeline

TODAY = date(2026, 12, 13)
QUESTION = "青岛租房和稳定就业落户都需要居住登记吗？"


@pytest.fixture
def index():
    return KnowledgeIndex(DEFAULT_KNOWLEDGE)


def graph(pipeline, question=QUESTION, **kwargs):
    return pipeline.query(PolicyQuery(retrievalMode="GRAPH_RAG", question=question, **kwargs), "test", TODAY)


def test_common_conditions_keep_only_intersection(index):
    result = graph(RagPipeline(index), "青岛租房落户和稳定就业落户有哪些共同条件？")
    assert len(result.graphPaths) == 4
    assert {p.object for p in result.graphPaths} == {REGISTER, NO_HOME}
    assert len(result.citations) == 2
    for path in result.graphPaths:
        assert path.quote in result.citations[path.citationIndex - 1].excerpt
    assert "单位集体户" not in result.answer


@pytest.mark.parametrize("question", [
    "青岛租房和稳定就业落户都要居住登记和合同备案吗？",
    "青岛租房落户需要缴税吗？", "青岛租房落户要签满一年合同吗？",
    "青岛租房落户要考英语吗？", "青岛稳定就业落户要什么学历？",
    "没有办理地，租房落户要办居住登记吗？",
])
def test_incomplete_evidence_is_not_an_answer(index, question):
    result = graph(RagPipeline(index), question)
    assert result.evidenceStatus == "INSUFFICIENT"
    assert not result.citations and not result.graphPaths


@pytest.mark.parametrize("question", ["青岛人才引进落户需要什么学历？", "青岛居住证要住多少天？"])
def test_ordinary_search_also_abstains_on_uncovered_topics(index, question):
    result = RagPipeline(index).query(PolicyQuery(question=question), "test", TODAY)
    assert result.reasonCode == "NO_DIRECT_EVIDENCE" and not result.citations


def test_scope_and_privacy_before_db_or_generator(index):
    def forbidden(*_):
        pytest.fail("不应调用图数据库或生成服务")
    store = Neo4jGraph(index, "http://127.0.0.1:7474", "test", "test")
    store.lookup = forbidden
    p = RagPipeline(index, graph_store=store)
    p.generator = SimpleNamespace(generate=forbidden)
    for result in (graph(p, asOf=date(2023, 11, 6)), graph(p, regionCode="370700"),
                   graph(p, asOf=date(2027, 1, 1)), graph(p, "帮我查询完整身份证号")):
        assert not result.graphPaths and not result.citations
    assert result.mode == "SAFE_REFUSAL"


def test_inclusive_effective_date_and_no_partial_topk(index):
    pipeline = RagPipeline(index)
    assert len(graph(pipeline, asOf=date(2023, 11, 7)).citations) == 2
    assert graph(pipeline, topK=1).reasonCode == "INCOMPLETE_GRAPH_SCOPE"


def test_edited_clause_drops_unreviewed_facts(index):
    index.chunks = tuple(replace(c, content=c.content+"更正。") if "租房落户" in c.section else c
                         for c in index.chunks)
    result = graph(RagPipeline(index))
    assert result.evidenceStatus == "INSUFFICIENT" and not result.graphPaths
    assert not graph(RagPipeline(index), "青岛哪些渠道要求居住登记？").citations


def test_only_collective_households_when_asked(index):
    result = graph(RagPipeline(index), "青岛租房和就业落户可以落入哪些集体户？")
    assert len(result.graphPaths) == 3
    assert all(p.object.endswith("集体户") for p in result.graphPaths)


def test_each_channel_retains_its_application_period(index):
    result = graph(RagPipeline(index), "青岛租房与就业落户在什么时候申请？")
    assert {(p.subject, p.object) for p in result.graphPaths} == {
        ("租房落户", "租赁期内"), ("稳定就业落户", "就业期间")}


@pytest.mark.parametrize("corruption", ["missing", "duplicate", "quote", "target", "scope"])
def test_neo4j_path_must_match_published_snapshot(index, monkeypatch, corruption):
    store = Neo4jGraph(index, "http://127.0.0.1:7474", "test", "test")
    def lookup(statement, **params):
        assert QUESTION not in str(params)
        assert "CITES" in statement and "HAS_FACT" in statement
        rows = [[f.key, f.subject, f.relation, f.target, f.quote] for f in store.facts
                if f.subject in params["subjects"]]
        if corruption == "missing":
            return rows[1:]
        if corruption == "duplicate":
            return rows + rows[:1]
        rows[0][{"quote": 4, "target": 3, "scope": 0}[corruption]] = "其他内容"
        return rows
    monkeypatch.setattr(store, "_run", lookup)
    result = graph(RagPipeline(index, graph_store=store))
    assert result.reasonCode == "GRAPH_UNAVAILABLE"
    assert not result.graphPaths and not result.citations


@pytest.mark.parametrize("count,mode", [(0, "MODEL_ABSTENTION"), (1, "EXTRACTIVE_FALLBACK"),
                                        (2, "VERIFIED_EXTRACTIVE")])
def test_generator_cannot_drop_one_of_two_sources(index, count, mode):
    pipeline = RagPipeline(index)
    pipeline.generator = SimpleNamespace(generate=lambda q, cs: [(c.index, c.excerpt) for c in cs[:count]])
    result = graph(pipeline)
    assert result.generationMode == mode
    assert len(result.citations) == len(result.graphPaths) == (2 if count else 0)


def test_http_contract_mode_and_legacy_client():
    key = "a" * 32
    with TestClient(create_app(Settings(key)), headers={"X-AI-Service-Key": key}) as client:
        def post(**kwargs):
            return client.post("/internal/policy-query", json={"question": QUESTION, **kwargs})
        assert post().json()["graphPaths"] == []
        assert post(retrievalMode="UNKNOWN").status_code == 422
        assert len(post(retrievalMode="GRAPH_RAG").json()["graphPaths"]) == 2
        assert post(retrievalMode="GRAPH_RAG", asOf="2022-01-01").json()["citations"] == []
