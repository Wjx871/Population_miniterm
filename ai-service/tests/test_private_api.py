from base64 import b64encode
from threading import Event

from fastapi.testclient import TestClient
import pytest

from yixun_ai import private_library
from yixun_ai.app import Settings, create_app
from yixun_ai.private_library import Library

KEY = "private-library-test-" + "x" * 32
USER = {"X-AI-Service-Key": KEY, "X-Library-Owner": "41"}
OTHER = dict(USER, **{"X-Library-Owner": "42"})
DOCS = "/internal/library/documents"
QUERY = "/internal/library/query"
QUESTION = {"question": "租房落户需要什么材料？", "retrievalMode": "GRAPH_RAG"}
ORIGINAL = "# 租房落户\n所需材料：租赁合同、身份证。\n办理地点：政务大厅。"
REPLACEMENT = "# 租房落户\n所需材料：居住证。"


def upload(content=ORIGINAL, name="落户说明.md"):
    return {"name": name, "contentBase64": b64encode(content.encode()).decode()}


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(Settings(KEY, library_dir=tmp_path))) as c:
        yield c


def drain(library):
    # 文档队列是单线程的，等待哨兵完成，避免靠 sleep 猜测索引完成时间。
    library.pool.submit(lambda: None).result(timeout=15)


def submit(client, content=ORIGINAL, headers=USER):
    response = client.post(DOCS, headers=headers, json=upload(content))
    assert response.status_code == 200
    assert response.json()["status"] == "QUEUED"
    drain(client.app.state.library)
    return response.json()["id"]


def test_internal_key_and_owner_are_both_required(client):
    for headers in ({}, {"X-AI-Service-Key": KEY}, {"X-Library-Owner": "41"},
                    {"X-Library-Owner": "0", "X-AI-Service-Key": KEY},
                    {"X-Library-Owner": str(2**63), "X-AI-Service-Key": KEY}):
        assert client.get(DOCS, headers=headers).status_code == 401
    assert client.post(DOCS, headers=USER, json=dict(upload(), owner=42)).status_code == 422
    assert client.post(QUERY, headers=USER, json=dict(QUESTION, owner=42)).status_code == 422
    assert client.post(QUERY, headers=USER, json=QUESTION).status_code == 409
    with TestClient(create_app(Settings(KEY))) as disabled:
        assert disabled.get(DOCS, headers=USER).status_code == 503


def test_reject_invalid_upload_and_identifier(client):
    for data in [upload(name="../落户.md"), upload(name="落户.exe"), dict(upload(), contentBase64="%%%%")]:
        assert client.post(DOCS, headers=USER, json=data).status_code == 400
    assert client.get(f"{DOCS}/bad/graph", headers=USER).status_code == 422
    assert client.post(QUERY, headers=USER, json=dict(QUESTION, retrievalMode="UNKNOWN")).status_code == 422
    assert client.get(DOCS, headers=USER).json() == []


def test_upload_query_graph_and_download(client):
    doc = submit(client)
    listed = client.get(DOCS, headers=USER)
    assert listed.headers["Cache-Control"] == "no-store"
    meta, = listed.json()
    assert meta["id"] == doc and meta["version"] == 1 and meta["status"] == "READY"
    assert meta["chunkCount"] > 0 and meta["relationCount"] == 3
    assert "content" not in meta and "digest" not in meta
    assert client.post(DOCS, headers=USER, json=upload(name="副本.md")).status_code == 409

    graph = client.get(f"{DOCS}/{doc}/graph", headers=USER).json()
    assert len(graph["graphPaths"]) == 3 and graph["graphBackend"] == "sqlite"
    for mode in ("GRAPH_RAG", "RAG"):
        response = client.post(QUERY, headers=USER, json=dict(QUESTION, documentId=doc, retrievalMode=mode))
        assert response.headers["Cache-Control"] == "no-store"
        answer = response.json()
        assert answer["evidenceStatus"] == "PARTIAL" and "租赁合同" in answer["answer"]
        ref, = answer["citations"]
        assert ref["documentId"] == doc and ref["version"] == "V1"
        assert len(answer["graphPaths"]) == (2 if mode == "GRAPH_RAG" else 0)
    download = client.get(f"{DOCS}/{doc}/download", headers=USER)
    assert download.content == ORIGINAL.encode()
    assert download.headers["Content-Disposition"].startswith("attachment; filename*=UTF-8''")
    assert download.headers["Cache-Control"] == "no-store" and download.headers["X-Content-Type-Options"] == "nosniff"


def test_cross_account_access_is_indistinguishable_from_missing_document(client):
    identifier = submit(client)
    url = f"{DOCS}/{identifier}"
    assert client.get(DOCS, headers=OTHER).json() == []
    for response in [client.get(url + "/graph", headers=OTHER), client.get(url + "/download", headers=OTHER),
                     client.put(url, headers=OTHER, json=upload(REPLACEMENT)), client.delete(url, headers=OTHER),
                     client.post(url + "/retry", headers=OTHER),
                     client.post(QUERY, headers=OTHER, json=dict(QUESTION, documentId=identifier))]:
        assert response.status_code == 404
        assert response.json() == client.get(f"{DOCS}/{'0' * 32}/graph", headers=OTHER).json()
    # 相同内容在不同账号下也能上传；查询全部文档时同样只读本账号的原文。
    other = submit(client, headers=OTHER)
    assert other != identifier
    for account, own in ((USER, identifier), (OTHER, other)):
        answer = client.post(QUERY, headers=account, json=QUESTION).json()
        assert {ref["documentId"] for ref in answer["citations"]} == {own}


def test_failed_replacement_keeps_previous_version_until_retry_then_deletes_all_indices(client, monkeypatch):
    library = client.app.state.library
    identifier = submit(client)
    url = f"{DOCS}/{identifier}"

    def fail(*args):
        raise ValueError("模拟解析失败")

    with monkeypatch.context() as m:
        m.setattr(private_library, "parse_file", fail)
        assert client.put(url, headers=USER, json=upload(REPLACEMENT)).status_code == 200
        drain(library)
    failed, = client.get(DOCS, headers=USER).json()
    assert failed["status"] == "FAILED" and failed["version"] == 1
    assert client.get(url + "/download", headers=USER).content == ORIGINAL.encode()
    assert "租赁合同" in client.post(QUERY, headers=USER, json=QUESTION).json()["answer"]
    assert client.post(url + "/retry", headers=USER).status_code == 200
    drain(library)
    assert client.post(url + "/retry", headers=USER).status_code == 409
    assert client.get(url + "/download", headers=USER).content == REPLACEMENT.encode()
    result = client.post(QUERY, headers=USER, json=QUESTION).json()
    assert result["citations"][0]["version"] == "V2"
    assert [e["object"] for e in result["graphPaths"]] == ["居住证"]
    assert "租赁合同" not in str(result)
    assert client.delete(url, headers=USER).json() == {"deleted": True}
    assert client.get(url + "/download", headers=USER).status_code == 404
    assert client.post(QUERY, headers=USER, json=QUESTION).status_code == 409
    with library.db() as db:
        for table in ("document", "segment", "edge"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0


def test_restart_resumes_each_interrupted_stage(tmp_path, monkeypatch):
    library = Library(tmp_path)
    try:
        # 构造写入已提交、后台任务尚未完成的数据库；重新打开时由真实队列恢复。
        monkeypatch.setattr(library.pool, "submit", lambda *args: None)
        for stage in ("QUEUED", "PARSING", "INDEXING"):
            meta = library.submit(41, stage + ".md", (ORIGINAL + stage).encode())
            with library.db(True) as db:
                db.execute("UPDATE document SET stage=? WHERE id=?", (stage, meta["id"]))
    finally:
        library.close()

    resumed = Library(tmp_path)
    try:
        drain(resumed)
        items = resumed.documents(41)
        assert len(items) == 3
        assert all(item["status"] == "READY" and item["version"] == 1 for item in items)
        assert len(resumed.retrieve(41, None, QUESTION["question"], "RAG")["citations"]) == 3
    finally:
        resumed.close()


def test_deleting_an_active_job_cannot_restore_the_document(client, monkeypatch):
    started, resume = Event(), Event()
    parse = private_library.parse_file

    def pause(name, data):
        started.set()
        assert resume.wait(timeout=10)
        return parse(name, data)

    monkeypatch.setattr(private_library, "parse_file", pause)
    try:
        doc = client.post(DOCS, headers=USER, json=upload()).json()["id"]
        assert started.wait(timeout=5)
        assert client.put(f"{DOCS}/{doc}", headers=USER, json=upload(REPLACEMENT)).status_code == 409
        assert client.delete(f"{DOCS}/{doc}", headers=USER).status_code == 200
    finally:
        resume.set()
    drain(client.app.state.library)
    assert client.get(DOCS, headers=USER).json() == []
    assert client.get(f"{DOCS}/{doc}/graph", headers=USER).status_code == 404


def test_browse_individual_sources_outside_preview(client):
    data = "# 业务办理\n" + "\n".join(f"所需材料：登记表{i}。" for i in range(25))
    doc = submit(client, data + "\n只用于文档查阅。\n密码为私有字段。")
    url = f"{DOCS}/{doc}/graph"
    summary = client.get(url, headers=USER).json()
    assert summary["truncated"] and len(summary["contents"]) == 26 and summary["version"] == 1
    detail = client.get(url + "?segment=25&version=1", headers=USER).json()
    assert detail["passage"]["ordinal"] == 25
    assert detail["graphPaths"][0]["object"] == "登记表24"
    plain = client.get(url + "?segment=26", headers=USER).json()
    assert not plain["graphPaths"] and plain["passage"]["summary"] == "只用于文档查阅。"
    assert client.get(url + "?segment=27", headers=USER).status_code == 404
    assert client.get(url + "?segment=1&version=2", headers=USER).status_code == 409
    assert client.get(url + "?segment=1", headers=OTHER).status_code == 404
