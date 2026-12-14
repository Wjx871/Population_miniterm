"""不读取本机配置。临时私库、模拟模型和真实 HTTP 路由校验同一份证据。"""

from base64 import b64encode
import json

from fastapi.testclient import TestClient
import httpx
import pytest

from yixun_ai.app import Settings, create_app
from yixun_ai.private_remote import PrivateRemote
from yixun_ai.private_entities import mentions

KEY = "internal-" + "z" * 38
OWNER = {"X-AI-Service-Key": KEY, "X-Library-Owner": "51"}
OTHER = dict(OWNER, **{"X-Library-Owner": "52"})
DOCS = "/internal/library/documents"
QUERY = "/internal/library/query"
CLAUSE = "市公安局承担本事项的审核工作。"
DOC = ("# 户籍迁入\n受理机关为东城公安分局。\n# 居住证申领\n" + CLAUSE +
       "\n办结期限为三个工作日。\n办结期限为七个工作日。\n内部密码不对外提供。")
FACT = dict(subject="居住证申领", relation="办理部门", object="市公安局", quote=CLAUSE)


def test_issuer_boundaries_do_not_duplicate_institution_entities():
    text = "受理机关为东城公安分局。经青岛市公安局审核，青岛市人民政府印发。"
    assert list(mentions({"text": text})) == [
        ("机构", "东城公安分局"), ("机构", "青岛市公安局"), ("机构", "青岛市人民政府")]


def upload(client, text=DOC, name="我的文件.md", path=None):
    payload = dict(name=name, contentBase64=b64encode(text.encode()).decode())
    res = client.put(path, json=payload) if path else client.post(DOCS, json=payload)
    assert res.status_code == 200
    client.app.state.library.pool.submit(lambda: None).result(timeout=10)
    return DOCS + "/" + res.json()["id"]


@pytest.fixture()
def system(tmp_path):
    calls, facts = [], [FACT]

    def respond(req):
        assert req.url == "https://api.siliconflow.cn/v1/chat/completions"
        calls.append(json.loads(req.content))
        if facts == ["redirect"]:
            return httpx.Response(307, headers={"Location": "https://example.invalid/elsewhere"})
        payload = "not json" if facts == ["error"] else json.dumps(dict(facts=facts))
        return httpx.Response(200, json=dict(choices=[dict(finish_reason="stop", message=dict(content=payload))]))

    remote = PrivateRemote("https://api.siliconflow.cn/v1", "mock-only", "embed", "rank",
                           transport=httpx.MockTransport(respond))
    with TestClient(create_app(Settings(KEY, library_dir=tmp_path)), headers=OWNER) as client:
        client.app.state.library.remote_loader = lambda _: remote
        path = upload(client)
        res = client.post(path + "/extraction/scan", json={"version": 1})
        assert res.status_code == 200
        result = res.json()
        assert not calls
        body = dict(version=1, ordinal=2, providerId=result["provider"]["providerId"], allowRemote=True)
        yield client, path, body, result, calls, facts


def test_review_changes_graph_and_retrieval_without_reupload(system):
    client, path, body, result, calls, facts = system
    assert [s["ordinal"] for s in result["segments"]] == [1, 2, 3, 4]
    assert [r["ordinal"] for r in result["relations"] if r["different"]] == [3, 4]
    facts.extend([dict(FACT, subject="户籍迁入"), dict(FACT, object="某市公安局"),
                  dict(FACT, quote=CLAUSE[:-1]), dict(FACT, relation="办理地点"), FACT])
    model = client.post(path + "/extraction/model", json=body).json()
    assert model["report"] == dict(ordinal=2, added=1, proposed=6, invalid=4, duplicate=1)
    assert json.loads(calls[0]["messages"][1]["content"]) == {"title": "居住证申领", "text": CLAUSE}
    assert all(s not in json.dumps(calls, ensure_ascii=False) for s in
               ["我的文件", "东城公安分局", "内部密码", "mock-only", KEY, path.split("/")[-1]])
    row, = [r for r in model["relations"] if r["origin"] == "MODEL"]
    request = dict(version=1, ids=[row["id"]])
    query = dict(question="居住证申领由哪个部门办理？", retrievalMode="GRAPH_RAG", documentId=path.split("/")[-1])
    assert not client.post(QUERY, json=query).json()["graphPaths"]
    url = path + "/extraction/review"
    assert client.post(url, headers=OTHER, json=dict(request, decision="ACCEPT")).status_code == 404
    assert client.post(url, json=dict(request, decision="ACCEPT")).status_code == 200
    answer = client.post(QUERY, json=query).json()
    assert answer["citations"][0]["summary"] == CLAUSE
    assert answer["graphPaths"][0]["object"] == "市公安局"
    again = client.post(path + "/extraction/scan", json={"version": 1}).json()
    assert [r["status"] for r in again["relations"] if r["ordinal"] == 2] == ["ACCEPTED"]
    assert client.post(url, json=dict(request, decision="RESET")).status_code == 200
    assert not client.post(QUERY, json=query).json()["graphPaths"]
    assert client.post(url, json=dict(request, decision="REJECT")).status_code == 200
    # 两次格式正确的模型提议都已被忽略，重跑不应让它们重新出现。
    assert client.post(path + "/extraction/model", json=body).json()["report"] == dict(
        ordinal=2, added=0, proposed=6, invalid=4, duplicate=2)
    assert client.post(url, json=dict(request, decision="ACCEPT")).status_code == 409


def test_consent_sensitive_version_and_account_block_before_call(system):
    client, path, body, _, calls, _ = system
    url = path + "/extraction/model"
    for updates in (dict(ordinal=5), dict(version=9), dict(providerId="1" * 64), dict(ordinal=9)):
        assert client.post(url, json={**body, **updates}).status_code == 409
    assert client.post(url, json=body, headers=OTHER).status_code == 404
    assert client.post(url, json=dict(body, allowRemote=False)).status_code == 422
    upload(client, "# 补领\n市公安局承担本事项的审核工作。", path=path)
    assert client.post(url, json=body).status_code == 409
    client.app.state.library.remote_loader = lambda _: PrivateRemote("https://example.invalid", "mock", "embed")
    assert client.post(path + "/extraction/scan", json={"version": 2}).json()["provider"] is None
    assert not calls


@pytest.mark.parametrize("problem", ["redirect", "error"])
def test_bad_provider_does_not_modify_pending_or_send_to_another_host(system, problem):
    client, path, body, result, calls, facts = system
    facts[:] = [problem]
    assert client.post(path + "/extraction/model", json=body).status_code == 409
    assert client.post(path + "/extraction/scan", json={"version": 1}).json() == result
    assert len(calls) == 1


def test_unlinked_entities_locate_originals_without_inventing_edges(system):
    client, _, body, _, calls, _ = system
    path = upload(client, "青岛市公安局印发《登记说明》（青政字〔2023〕32号）。\n"
                          "2024年2月29日公布。2025年2月29日。\n《登记说明》", name="业务说明.txt")
    result = client.post(path + "/extraction/scan", json={"version": 1}).json()
    assert not result["relations"]
    assert all(not e["linked"] for e in result["entities"])
    assert {e["label"]: e["ordinals"] for e in result["entities"]} == {
        "《登记说明》": [1, 3], "青政字〔2023〕32号": [1], "青岛市公安局": [1], "2024年2月29日": [2]}
    client.post(path + "/extraction/model", json=dict(body, ordinal=1))
    assert json.loads(calls[0]["messages"][1]["content"])["title"] == ""
