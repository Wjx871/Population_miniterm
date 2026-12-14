"""真实的临时私库与模拟远程接口，验证授权边界、向量生命周期和重排降级。"""

from contextlib import closing
import json
from struct import pack

import httpx
import pytest

from yixun_ai.private_dense import DenseRanker, SCHEMA
from yixun_ai.private_library import Library
from yixun_ai.private_remote import PrivateRemote
from yixun_ai.remote_retrieval import RemoteRetrievalError


QUESTION = "哪里可以受理申请？"
TEXTS = ["街道办事大厅。", "工作日开放。", "预约后前往。"]


@pytest.fixture
def library(tmp_path):
    with closing(Library(tmp_path)) as store:
        with store.db() as db:
            db.executescript(SCHEMA)
        yield store


def insert(store, texts=TEXTS, *, owner=1, identifier=None):
    doc = store.submit(owner, "个人资料标题.txt", "\n".join(texts).encode(), identifier)
    store.pool.submit(lambda: None).result(timeout=10)
    with store.db() as db:
        rows = db.execute("""SELECT d.id documentId,d.version,d.name,s.ordinal,s.section,s.body text
                             FROM segment s JOIN document d ON d.id=s.document WHERE d.id=?
                             ORDER BY s.ordinal""", (doc["id"],))
        chunks = [dict(row) for row in rows]
    assert [c["text"] for c in chunks] == texts
    return chunks


class Provider:
    def __init__(self, *, model="embed", rerank="rank", key="offline-test"):
        self.calls = []
        self.lookup = {QUESTION: [2, 0], **dict(zip(TEXTS, ([1, 0], [0, 1], [-1, 0])))}
        self.on_call = None
        self.client = PrivateRemote("https://test.invalid/v1", key, model, rerank,
                                    transport=httpx.MockTransport(self.respond))

    def respond(self, request):
        data = json.loads(request.content)
        self.calls.append(data)
        if self.on_call:
            response = self.on_call(len(self.calls))
            if response is not None:
                return response
        if "input" in data:
            rows = [{"index": i, "embedding": self.lookup.get(t, [3, 4])} for i, t in enumerate(data["input"])]
            return httpx.Response(200, json={"data": rows[::-1]})
        scores = [{"index": i, "relevance_score": (i + 1) / 100} for i in range(len(data["documents"]))]
        return httpx.Response(200, json={"results": scores[::-1]})

    def rank(self, store, chunks, order=None, *, owner=1):
        doc = chunks[0]
        ranker = DenseRanker(self.client, store.db, owner, doc["documentId"], doc["version"])
        return ranker.rank(QUESTION, chunks, range(len(chunks)) if order is None else order)


def test_lookup_cosines_rerank_input_alignment_and_float_cache(library):
    chunks = insert(library)
    provider = Provider()
    order = [2, 1, 0]
    dense, reranked, count, fallback = provider.rank(library, chunks, order)
    assert dense == {2: -1., 1: 0., 0: 1.}
    assert count == 0 and not fallback
    question, body, rerank = provider.calls
    assert question == {"model": "embed", "input": [QUESTION]}
    assert body == {"model": "embed", "input": TEXTS[::-1]}
    assert rerank["query"] == QUESTION and sorted(rerank["documents"]) == sorted(TEXTS)
    assert reranked == {TEXTS.index(t): (i + 1) / 100 for i, t in enumerate(rerank["documents"])}
    sent = json.dumps(provider.calls, ensure_ascii=False)
    assert chunks[0]["name"] not in sent and chunks[0]["section"] not in sent and chunks[0]["documentId"] not in sent
    with library.db() as db:
        rows = db.execute("SELECT * FROM private_dense ORDER BY ordinal").fetchall()
    assert len(rows) == len(TEXTS)
    assert rows[0]["vector"] == pack("<2f", 1, 0)
    assert rows[0]["fingerprint"] == provider.client.fingerprint
    assert rows[0]["document"] == chunks[0]["documentId"] and rows[0]["owner"] == rows[0]["version"] == 1

    # 轮换服务密钥不会污染缓存。问题每次重新向量化，禁用重排后不再重发正文。
    warm = Provider(key="new-test-key", rerank="")
    assert warm.rank(library, chunks, order) == (dense, {}, 3, "")
    assert warm.calls == [question]


def test_bounded_batches_and_shortlist_preserve_local_and_dense_hits(library):
    texts = [f"公共服务地点{i}。" for i in range(70)]
    chunks = insert(library, texts)
    provider = Provider()
    provider.lookup.update({text: [1, i] for i, text in enumerate(texts)})
    order = list(reversed(range(70)))
    dense, reranked, count, _ = provider.rank(library, chunks, order)
    assert len(dense) == 64 and set(dense) == set(order[:64]) and count == 0
    assert [len(call["input"]) for call in provider.calls[:-1]] == [1, 16, 16, 16, 16]
    assert len(reranked) == 16 and {69, 6} <= reranked.keys()
    assert len(provider.calls[-1]["documents"]) == 16
    hybrid = Provider(rerank="")
    partial, _, hits, _ = hybrid.rank(library, chunks, [0, 6, 7])
    assert hits == 2 and list(partial) == [0, 6, 7]
    assert hybrid.calls[1]["input"] == texts[:1]


def test_per_account_version_model_and_deletion(library):
    a = insert(library)
    b = insert(library, owner=2)
    provider = Provider(rerank="")
    assert provider.rank(library, a)[2] == provider.rank(library, b, owner=2)[2] == 0
    assert provider.rank(library, a)[2] == 3
    other_model = Provider(model="different", rerank="")
    assert other_model.rank(library, a)[2] == 0
    with library.db() as db:
        assert db.execute("SELECT count(*) FROM private_dense").fetchone()[0] == 6
    replacement = insert(library, ["全新片段。"], identifier=a[0]["documentId"])
    assert replacement[0]["version"] == 2
    with library.db() as db:
        assert db.execute("SELECT count(*) FROM private_dense WHERE owner=1").fetchone()[0] == 0
    provider.calls.clear()
    with pytest.raises(RemoteRetrievalError):
        provider.rank(library, a)
    assert provider.calls == []
    assert provider.rank(library, replacement)[2] == 0
    library.delete(1, a[0]["documentId"])
    with library.db() as db:
        assert db.execute("SELECT count(*) FROM private_dense WHERE owner=1").fetchone()[0] == 0
    assert provider.rank(library, b, owner=2)[2] == 3


@pytest.mark.parametrize("bad", [b"broken", pack("<2f", float("nan"), 0), pack("<2f", -1, 0)])
def test_damaged_or_swapped_cache_is_repaired_per_segment(library, bad):
    chunks = insert(library)
    provider = Provider(rerank="")
    dense = provider.rank(library, chunks)[0]
    with library.db(True) as db:
        db.execute("UPDATE private_dense SET vector=? WHERE ordinal=1", (bad,))
    provider.calls.clear()
    assert provider.rank(library, chunks) == (dense, {}, 2, "")
    assert provider.calls[1]["input"] == TEXTS[:1]


def test_forged_and_out_of_scope_candidates_never_leave_process(library):
    a = insert(library)
    b = insert(library, owner=2)
    provider = Provider()
    for bad in [dict(a[1], text="非本人文档。"), dict(a[1], version=2), dict(a[1], ordinal=100),
                dict(a[1], ordinal=a[0]["ordinal"]), b[0]]:
        with pytest.raises(RemoteRetrievalError):
            provider.rank(library, [a[0], bad])
    with pytest.raises(RemoteRetrievalError):
        provider.rank(library, b, owner=1)
    with pytest.raises(RemoteRetrievalError):
        provider.rank(library, a, owner=True)
    with pytest.raises(RemoteRetrievalError):
        provider.rank(library, a, [-1])
    assert provider.rank(library, a, []) == ({}, {}, 0, "")
    assert provider.calls == []


@pytest.mark.parametrize("revoke_on_request", [1, 2, 3, 4])
def test_revoke_between_batches_or_during_rank_blocks_further_use(library, revoke_on_request):
    chunks = insert(library, [f"申请说明{i}。" for i in range(17)])
    provider = Provider()

    def revoke(n):
        if n == revoke_on_request:
            library.delete(1, chunks[0]["documentId"])

    provider.on_call = revoke
    with pytest.raises(RemoteRetrievalError, match="SCOPE_CHANGED"):
        provider.rank(library, chunks)
    assert len(provider.calls) == revoke_on_request
    with library.db() as db:
        assert db.execute("SELECT count(*) FROM private_dense").fetchone()[0] == 0


def test_rerank_failure_retains_dense_and_commits_valid_vectors(library):
    chunks = insert(library)
    provider = Provider()
    provider.on_call = lambda n: httpx.Response(503) if n == 3 else None
    dense, scores, cached, fallback = provider.rank(library, chunks)
    assert dense == {0: 1., 1: 0., 2: -1.} and not scores
    assert cached == 0 and fallback == "RERANK_UNAVAILABLE"
    assert Provider(rerank="").rank(library, chunks)[2] == 3


def test_embedding_failure_does_not_publish_partial_batches(library):
    chunks = insert(library, [f"办理事项{i}。" for i in range(18)])
    provider = Provider()
    provider.on_call = lambda n: httpx.Response(429) if n == 3 else None
    with pytest.raises(RemoteRetrievalError, match="EMBEDDINGS_UNAVAILABLE"):
        provider.rank(library, chunks)
    assert len(provider.calls) == 3
    with library.db() as db:
        assert db.execute("SELECT count(*) FROM private_dense").fetchone()[0] == 0
