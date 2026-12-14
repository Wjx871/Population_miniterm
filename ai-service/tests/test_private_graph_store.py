"""通过真实工作队列和临时 SQLite 库验证版本切换，图服务不发网络请求。"""

from contextlib import closing

import pytest

from yixun_ai.private_library import Conflict, Library, MissingDocument
from yixun_ai.private_neo4j import PrivateGraphError, digest


class FakeGraph:
    def __init__(self):
        self.snapshots = {}
        self.fail = None

    def publish(self, owner, identifier, job, chunks):
        edges = [(n, i, digest(f["subject"]), f["relation"], digest(f["object"]))
                 for n, c in enumerate(chunks, 1) for i, f in enumerate(c["facts"])]
        self.snapshots[owner, identifier, job] = edges
        if self.fail == "publish":
            # 服务端已执行写入，但客户端没收到成功确认。
            raise PrivateGraphError()
        return len(edges)

    def lookup(self, owner, snapshots):
        if self.fail == "lookup":
            raise PrivateGraphError()
        return {doc: self.snapshots[owner, doc, job] for doc, job in snapshots.items()}

    def remove(self, owner, identifier, job):
        if self.fail == "remove":
            raise PrivateGraphError()
        self.snapshots.pop((owner, identifier, job), None)


ORIGINAL = "## 人才落户\n申请人须提交毕业证、身份证。".encode()
QUESTION = "人才落户需要什么材料？"


def _drain(library):
    # 单线程 FIFO，等待之前入队的解析、发布和清理结束。
    library.pool.submit(lambda: None).result(timeout=12)


def _import(library, owner=1):
    doc = library.submit(owner, "旧版.md", ORIGINAL)
    _drain(library)
    assert library.documents(owner)[0]["status"] == "READY"
    return doc["id"]


def test_failed_graph_replacement_keeps_old_snapshot_and_retry_retires_it(tmp_path):
    graph = FakeGraph()
    with closing(Library(tmp_path, graph=graph)) as library:
        identifier = _import(library)
        old, = graph.snapshots
        graph.fail = "publish"
        library.submit(1, "新版.md", ORIGINAL.replace("毕业证".encode(), "学位证".encode()), identifier)
        _drain(library)
        meta, = library.documents(1)
        assert meta["status"] == "FAILED" and meta["version"] == 1
        assert library.download(1, identifier) == ("旧版.md", ORIGINAL)
        result = library.retrieve(1, identifier, QUESTION, "GRAPH_RAG")
        assert result["graphBackend"] == "neo4j"
        assert {p["object"] for p in result["graphPaths"]} == {"毕业证", "身份证"}
        assert list(graph.snapshots) == [old]

        graph.fail = None
        library.retry(1, identifier)
        _drain(library)
        meta, = library.documents(1)
        assert meta["status"] == "READY" and meta["version"] == 2
        assert old not in graph.snapshots and len(graph.snapshots) == 1
        paths = library.retrieve(1, identifier)["graphPaths"]
        assert {p["object"] for p in paths} == {"学位证", "身份证"}


@pytest.mark.parametrize("fault", ["lookup", "mismatch", "missing"])
def test_graph_outage_or_forged_path_blocks_graph_but_allows_original_search(tmp_path, fault):
    graph = FakeGraph()
    with closing(Library(tmp_path, graph=graph)) as library:
        identifier = _import(library)
        edges, = graph.snapshots.values()
        if fault == "mismatch":
            edges[0] = (*edges[0][:-1], digest("错误证件"))
        elif fault == "missing":
            edges.pop()
        else:
            graph.fail = "lookup"
        with pytest.raises(Conflict):
            library.retrieve(1, identifier)
        with pytest.raises(Conflict):
            library.retrieve(1, identifier, QUESTION, "GRAPH_RAG")
        result = library.retrieve(1, identifier, QUESTION, "RAG")
        assert not result["graphPaths"]
        assert "毕业证" in result["citations"][0]["summary"]


def test_delete_revokes_immediately_and_retries_cleanup_after_restart(tmp_path):
    graph = FakeGraph()
    with closing(Library(tmp_path, graph=graph)) as library:
        identifier = _import(library)
        other = _import(library, owner=2)
        graph.fail = "remove"
        library.delete(1, identifier)
        _drain(library)
        assert len(graph.snapshots) == 2
        assert library.documents(1) == []
        with pytest.raises(MissingDocument):
            library.retrieve(1, identifier)
        with pytest.raises(Conflict):
            library.retrieve(1, None)

    graph.fail = None
    with closing(Library(tmp_path, graph=graph)) as library:
        _drain(library)
        assert [(o, d) for o, d, job in graph.snapshots] == [(2, other)]
        assert library.retrieve(2, other)["graphPaths"]
        library.delete(2, other)
        _drain(library)
        assert graph.snapshots == {}
