"""真实入库队列、临时 SQLite 和内存图快照，所有内容均为合成材料。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event

import pytest

from yixun_ai import private_library, private_review
from yixun_ai.private_library import Conflict, Library, MissingDocument
from yixun_ai.private_neo4j import PrivateGraphError, digest


TEXT = """## 青年落户
申请人须提交毕业证。
请携本人学位证和合同原件访问服务站。
居民身份证号见下表。
办事地点设在新城大厅。"""
DEGREE = dict(subject="青年落户", relation="需要材料", object="学位证", origin="LOCAL",
              ordinal=2, quote="请携本人学位证和合同原件访问服务站。")
PLACE = dict(subject="青年落户", relation="办理地点", object="新城大厅", origin="MODEL",
             ordinal=4, quote="办事地点设在新城大厅。")


def drain(store):
    store.pool.submit(lambda: None).result(timeout=10)


def upload(store, owner=7, doc=None, text=TEXT):
    meta = store.submit(owner, "政策.md", text.encode(), doc)
    drain(store)
    assert store.documents(owner)[0]["status"] == "READY"
    return meta["id"]


class Graph:
    def __init__(self):
        self.data = {}
        self.on_publish = None
        self.outage = False

    def publish(self, owner, doc, job, chunks):
        edges = [(n, i, digest(f["subject"]), f["relation"], digest(f["object"]))
                 for n, c in enumerate(chunks, 1) for i, f in enumerate(c["facts"])]
        self.data[owner, doc, job] = edges
        if self.on_publish:
            self.on_publish()
        return len(edges)

    def lookup(self, owner, snapshots):
        return {doc: self.data[owner, doc, job] for doc, job in snapshots.items()}

    def remove(self, owner, doc, job):
        if self.outage:
            raise PrivateGraphError()
        self.data.pop((owner, doc, job), None)


def test_only_grounded_visible_candidates_are_retained_and_deduplicated(tmp_path):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        chunks = store.review_source(7, doc, 1)
        assert [c["ordinal"] for c in chunks] == [1, 2, 4]
        assert chunks[0]["facts"][0]["object"] == "毕业证"
        assert all(c["version"] == 1 and c["documentId"] == doc for c in chunks)
        assert "身份证号" not in str(chunks)
        rejected = [
            dict(DEGREE, ordinal=1, object="毕业证", quote="申请人须提交毕业证。"),  # 已入图
            dict(DEGREE, ordinal=3, object="下表", quote="居民身份证号见下表。"),
            dict(DEGREE, object="伪造证明"), dict(DEGREE, quote="提交学位证即可。"),
            dict(DEGREE, subject="无此事项"), dict(DEGREE, origin="USER"),
            dict(DEGREE, relation="自定义关系"), dict(DEGREE, ordinal=True),
            dict(DEGREE, ordinal=4), dict(DEGREE, ordinal=0),
        ]
        assert not store.suggestions(7, doc, 1, rejected)
        item, = store.suggestions(7, doc, 1, [DEGREE, DEGREE, dict(DEGREE, origin="MODEL")])
        assert item == dict(DEGREE, id=item["id"], status="PENDING")
        assert len(item["id"]) == 32
        assert store.suggestions(7, doc, 1, [DEGREE]) == [item]
        assert not store.review_source(7, doc, 1)[1]["facts"]
        assert store.documents(7)[0]["relationCount"] == 1
        assert store.retrieve(7, doc, "青年落户在哪里办理？", "GRAPH_RAG")["citations"] == []


@pytest.mark.parametrize("neo", [False, True])
def test_approve_persists_and_reset_removes_only_approved_edges(tmp_path, neo):
    graph = Graph() if neo else None
    with closing(Library(tmp_path, graph)) as store:
        doc = upload(store)
        items = store.suggestions(7, doc, 1, [DEGREE, PLACE])
        ids = [r["id"] for r in items]
        accepted = store.decide(7, doc, 1, ids[::-1], "ACCEPT")
        assert accepted == [dict(i, status="ACCEPTED") for i in items]
        assert store.suggestions(7, doc, 1, [DEGREE, PLACE]) == accepted
        assert store.documents(7)[0]["relationCount"] == 3
        answer = store.retrieve(7, doc, "青年落户在哪里办理？", "GRAPH_RAG")
        assert answer["graphBackend"] == ("neo4j" if neo else "sqlite")
        assert [path["object"] for path in answer["graphPaths"]] == ["新城大厅"]
        assert answer["citations"][0]["location"] == "第 5 行"
        drain(store)
        if graph:
            assert len(graph.data) == 1

    with closing(Library(tmp_path, graph)) as store:
        assert store.suggestions(7, doc, 1) == accepted
        pending = store.decide(7, doc, 1, ids, "RESET")
        assert pending == items
        assert store.documents(7)[0]["relationCount"] == 1
        assert [p["object"] for p in store.retrieve(7, doc)["graphPaths"]] == ["毕业证"]
        rejected = store.decide(7, doc, 1, ids, "REJECT")
        assert rejected == [dict(i, status="REJECTED") for i in items]
        assert store.suggestions(7, doc, 1, [PLACE, DEGREE]) == rejected
        assert store.decide(7, doc, 1, ids, "RESET") == pending
        drain(store)
        if graph:
            assert len(graph.data) == 1


def test_owner_version_and_atomic_batch_checks(tmp_path, monkeypatch):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        other = upload(store, 8)
        foreign, = store.suggestions(8, other, 1, [DEGREE])
        with monkeypatch.context() as m:
            m.setattr(private_review, "MAX_SUGGESTIONS", 1)
            with pytest.raises(Conflict):
                store.suggestions(7, doc, 1, [DEGREE, PLACE])
        assert store.suggestions(7, doc, 1) == []
        first, second = store.suggestions(7, doc, 1, [DEGREE, PLACE])
        ids = [first["id"], second["id"]]
        for method, args in ((store.review_source, ()), (store.suggestions, ([PLACE],)),
                             (store.decide, (ids, "ACCEPT"))):
            with pytest.raises(MissingDocument):
                method(8, doc, 1, *args)
            for version in (0, 2, True, None):
                with pytest.raises(Conflict):
                    method(7, doc, version, *args)
        for batch in ([], ids * 2, [ids[0], foreign["id"]], [ids[0], "missing"]):
            with pytest.raises(Conflict):
                store.decide(7, doc, 1, batch, "ACCEPT")
        store.decide(7, doc, 1, [ids[1]], "REJECT")
        for decision in ("ACCEPT", "REJECT", "RESET", "INVALID"):
            with pytest.raises(Conflict):
                store.decide(7, doc, 1, ids, decision)
        assert store.suggestions(7, doc, 1) == [first, dict(second, status="REJECTED")]
        assert store.documents(7)[0]["relationCount"] == 1
        assert store.suggestions(8, other, 1) == [foreign]


def test_replacement_and_deletion_remove_candidates_but_failed_replacement_keeps_them(tmp_path):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        saved = store.suggestions(7, doc, 1, [PLACE])
        store.submit(7, "无效.pdf", b"invalid", doc)
        drain(store)
        assert store.documents(7)[0]["status"] == "FAILED"
        assert store.suggestions(7, doc, 1) == saved
        store.decide(7, doc, 1, [saved[0]["id"]], "ACCEPT")
        upload(store, doc=doc, text=TEXT + "\n新版。")
        assert not store.suggestions(7, doc, 2)
        assert store.documents(7)[0]["relationCount"] == 1
        with pytest.raises(Conflict):
            store.suggestions(7, doc, 1, [PLACE])
        new, = store.suggestions(7, doc, 2, [PLACE])
        assert new["id"] != saved[0]["id"]
        store.delete(7, doc)
        with store.db() as db:
            assert db.execute("SELECT count(*) FROM suggestion").fetchone()[0] == 0


def test_graph_publish_failure_keeps_previous_revision_and_can_clean_up_on_restart(tmp_path):
    graph = Graph()

    def fail():
        raise PrivateGraphError()

    with closing(Library(tmp_path, graph)) as store:
        doc = upload(store)
        old, = graph.data
        item, = store.suggestions(7, doc, 1, [PLACE])
        graph.on_publish, graph.outage = fail, True
        with pytest.raises(Conflict):
            store.decide(7, doc, 1, [item["id"]], "ACCEPT")
        drain(store)
        assert store.suggestions(7, doc, 1) == [item]
        assert len(store.retrieve(7, doc)["graphPaths"]) == 1
        assert len(graph.data) == 2
    graph.outage = False
    with closing(Library(tmp_path, graph)) as store:
        drain(store)
        assert list(graph.data) == [old]


@pytest.mark.parametrize("operation", ["delete", "replace", "cleanup"])
def test_inflight_publish_never_holds_sqlite_lock_or_overwrites_newer_state(tmp_path, operation):
    graph = Graph()
    entered, resume = Event(), Event()

    def wait():
        graph.on_publish = None
        entered.set()
        assert resume.wait(15)

    with closing(Library(tmp_path, graph)) as store, ThreadPoolExecutor(1) as workers:
        doc = upload(store)
        item, = store.suggestions(7, doc, 1, [PLACE])
        graph.on_publish = wait
        result = workers.submit(store.decide, 7, doc, 1, [item["id"]], "ACCEPT")
        try:
            assert entered.wait(8)
            with pytest.raises(Conflict):
                store.decide(7, doc, 1, [item["id"]], "REJECT")
            if operation == "delete":
                store.delete(7, doc)
            elif operation == "replace":
                upload(store, doc=doc, text=TEXT + "\n新版本。")
            else:
                store.pool.submit(store._cleanup).result(timeout=3)
                assert len(graph.data) == 2
                assert len(store.retrieve(7, doc)["graphPaths"]) == 1
        finally:
            resume.set()
        if operation == "cleanup":
            assert result.result(timeout=3)[0]["status"] == "ACCEPTED"
            assert len(store.retrieve(7, doc)["graphPaths"]) == 2
        else:
            with pytest.raises(MissingDocument if operation == "delete" else Conflict):
                result.result(timeout=3)
        drain(store)
        assert len(graph.data) == (0 if operation == "delete" else 1)
        if operation == "replace":
            assert store.suggestions(7, doc, 2) == []
            assert len(store.retrieve(7, doc)["graphPaths"]) == 1


def test_withdrawal_during_retrieval_rejects_stale_evidence(tmp_path, monkeypatch):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        item, = store.suggestions(7, doc, 1, [PLACE])
        store.decide(7, doc, 1, [item["id"]], "ACCEPT")
        original = private_library.search

        def withdraw(*args, **kwargs):
            result = original(*args, **kwargs)
            assert result["graphPaths"]
            store.decide(7, doc, 1, [item["id"]], "RESET")
            return result

        monkeypatch.setattr(private_library, "search", withdraw)
        with pytest.raises(Conflict):
            store.retrieve(7, doc, "青年落户在哪里办理？", "GRAPH_RAG")


def test_incomplete_tail_is_blocked_even_if_first_part_was_sensitive(tmp_path):
    long_sentence = "身份证号" + "甲" * 596 + PLACE["quote"]
    with closing(Library(tmp_path)) as store:
        doc = upload(store, text="## 青年落户\n" + long_sentence + "\n" + PLACE["quote"])
        chunks, items = store.review_state(7, doc, 1)
        assert not items
        assert [(c["ordinal"], c["complete"]) for c in chunks] == [(2, False), (3, True)]
        assert [c["text"] for c in chunks] == [PLACE["quote"], PLACE["quote"]]
        saved, = store.suggestions(7, doc, 1, [dict(PLACE, ordinal=n) for n in (2, 3)])
        assert saved["ordinal"] == 3


def test_parallel_accept_only_inserts_one_graph_edge(tmp_path):
    with closing(Library(tmp_path)) as store, ThreadPoolExecutor(2) as workers:
        doc = upload(store)
        item, = store.suggestions(7, doc, 1, [PLACE])

        def accept():
            try:
                store.decide(7, doc, 1, [item["id"]], "ACCEPT")
            except Conflict:
                return False
            return True

        jobs = [workers.submit(accept) for _ in range(2)]
        assert sum(job.result(timeout=10) for job in jobs) == 1
        chunks, decisions = store.review_state(7, doc, 1)
        assert [i["status"] for i in decisions] == ["ACCEPTED"]
        assert [f["object"] for f in chunks[-1]["facts"]] == ["新城大厅"]


def test_restart_releases_staged_graph_and_keeps_only_the_committed_snapshot(tmp_path):
    graph = Graph()
    with closing(Library(tmp_path, graph)) as store:
        doc = upload(store)
        live, = graph.data
        item, = store.suggestions(7, doc, 1, [PLACE])
        # 模拟图写入成功、SQLite 指针切换之前进程退出。
        job = "e" * 32
        with store.db(True) as db:
            db.execute("INSERT INTO retired VALUES(?,?,?)", (7, doc, job))
            db.execute("INSERT INTO review_stage VALUES(?,?)", (doc, job))
        graph.data[7, doc, job] = []
    with closing(Library(tmp_path, graph)) as store:
        drain(store)
        assert list(graph.data) == [live]
        assert store.review_state(7, doc, 1)[1] == [item]
        changed, = store.decide(7, doc, 1, [item["id"]], "ACCEPT")
        assert changed["status"] == "ACCEPTED"
