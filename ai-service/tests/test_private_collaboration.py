"""两条支路只读合成原文。使用 HTTP 替身，不依赖用户凭证或真实服务。"""

from base64 import b64encode
import json
from threading import Barrier

from fastapi.testclient import TestClient
import httpx
import pytest

from yixun_ai.app import Settings, create_app
from yixun_ai.private_agents import AgentRun
from yixun_ai.private_model import PROMPT, VERIFY_PROMPT
from yixun_ai.private_remote import PrivateRemote

KEY = "internal-" + "t" * 38
OWNER = {"X-AI-Service-Key": KEY, "X-Library-Owner": "51"}
DOCS = "/internal/library/documents"
QUERY = "/internal/library/query"
TEXT = "市公安局承担本事项的审核工作。"
FACT = dict(subject="居住证申领", relation="办理部门", object="市公安局", quote=TEXT)
SECOND = dict(FACT, object="区公安局", quote="区公安局承担本事项的审核工作。")
OTHER = dict(FACT, quote="市公安局负责受理。")


def test_handoff_requires_both_roles_and_cannot_skip_verification():
    run = AgentRun("EXTRACTION")
    for role in ("COORDINATOR", "DOCUMENT", "EXTRACTOR"):
        with run.stage(role):
            pass
    for role in ("EXTRACTOR", "COORDINATOR"):
        with pytest.raises(RuntimeError), run.stage(role):
            pytest.fail("不能跳过核验或重用抽取结果")
    with pytest.raises(RuntimeError):
        run.result()
    with run.stage("VERIFIER"):
        with pytest.raises(RuntimeError), run.stage("COORDINATOR"):
            pytest.fail("核验尚未完成")
    with run.stage("COORDINATOR"):
        pass
    assert len(run.result()["steps"]) == 5
    query = AgentRun("QUESTION")
    with query.stage("COORDINATOR") as step:
        step["state"] = "BLOCKED"
    with pytest.raises(RuntimeError), query.stage("RETRIEVER"):
        pytest.fail("拦截后不允许检索")
    assert len(query.result()["steps"]) == 1


@pytest.fixture()
def pair(tmp_path):
    calls = []
    outputs = {"facts": [FACT], "evidence": [FACT]}
    gate = Barrier(2)

    def respond(request):
        assert request.url == "https://api.siliconflow.cn/v1/chat/completions"
        message, source = json.loads(request.content)["messages"]
        field = {PROMPT: "facts", VERIFY_PROMPT: "evidence"}[message["content"]]
        calls.append((field, json.loads(source["content"])))
        if not outputs.get("single"):
            gate.wait(timeout=3)  # 顺序调用或复用单个响应无法通过
        if outputs[field] == "timeout":
            raise httpx.ReadTimeout("private-error")
        payload = json.dumps({field: outputs[field]})
        return httpx.Response(200, json=dict(choices=[dict(finish_reason="stop", message=dict(content=payload))]))

    remote = PrivateRemote("https://api.siliconflow.cn/v1", "mock-only", "embed",
                           transport=httpx.MockTransport(respond))
    with TestClient(create_app(Settings(KEY, library_dir=tmp_path)), headers=OWNER) as client:
        lib = client.app.state.library
        lib.remote_loader = lambda _: remote

        def upload(text=TEXT):
            doc = "# 户籍迁入\n受理机关为东城公安分局。\n# 居住证申领\n" + text + "\n内部密码不对外提供。"
            content = dict(name="合成资料.md", contentBase64=b64encode(doc.encode()).decode())
            identifier = client.post(DOCS, json=content).json()["id"]
            lib.pool.submit(lambda: None).result(timeout=10)
            path = f"{DOCS}/{identifier}/extraction/"
            state = client.post(path + "scan", json={"version": 1}).json()
            body = dict(version=1, ordinal=2, providerId=state["collaboration"]["providerId"], allowRemote=True)
            return path, body, state

        yield client, upload, calls, outputs


def test_independent_pair_and_human_review(pair):
    client, upload, calls, outputs = pair
    url, body, state = upload()
    identifier = url.split("/")[-3]
    outputs["facts"] += [FACT, dict(FACT, object="虚构机构"), dict(FACT, quote=TEXT[:-1]), {}]
    result = client.post(url + "collaborate", json=body).json()
    assert sorted(calls) == [(name, {"title": "居住证申领", "text": TEXT}) for name in ("evidence", "facts")]
    assert "虚构机构" not in json.dumps(result, ensure_ascii=False)
    audit, = result["audits"]
    assert audit["added"] == audit["agreed"] == 1
    assert audit["outcomes"] == [dict(FACT, verdict="AGREED", extracted=True, verified=True)]
    steps = audit["agentRun"]["steps"]
    offsets = {s["role"]: s for s in steps[1:-1]}
    a, b = offsets["EXTRACTOR"], offsets["VERIFIER"]
    assert max(a["startUs"], b["startUs"]) <= min(a["endUs"], b["endUs"])
    assert max(a["endUs"], b["endUs"]) <= steps[-1]["startUs"]
    assert all(0 <= s["startUs"] <= s["endUs"] <= audit["agentRun"]["elapsedUs"] for s in steps)
    assert [s["role"] for s in steps[:2]] == ["COORDINATOR", "DOCUMENT"]
    a = next(s for s in steps if s["role"] == "EXTRACTOR")
    assert (a["invalid"], a["duplicate"], a["count"]) == (3, 1, 1)
    assert next(s for s in steps if s["role"] == "VERIFIER")["count"] == 1
    assert client.post(url + "scan", json={"version": 1}).json()["audits"] == [audit]
    row, = [r for r in result["relations"] if r["ordinal"] == 2]
    assert row["status"] == "PENDING"
    question = dict(question="居住证申领由哪个部门办理？", retrievalMode="GRAPH_RAG", documentId=identifier)
    assert not client.post(QUERY, json=question).json()["graphPaths"]
    for decision in ("ACCEPT", "RESET", "REJECT"):
        change = dict(version=1, ids=[row["id"]], decision=decision)
        assert client.post(url + "review", json=change).status_code == 200
        answer = client.post(QUERY, json=question).json()
        assert bool(answer["graphPaths"]) == (decision == "ACCEPT")
    again = client.post(url + "collaborate", json=body).json()
    assert again["audits"][0]["added"] == 0
    assert next(r for r in again["relations"] if r["id"] == row["id"])["status"] == "REJECTED"


@pytest.mark.parametrize("facts,evidence,kind", [
    ([FACT], [], "ONE_SIDED"), ([], [FACT], "ONE_SIDED"),
    ([FACT], [SECOND], "VALUE_DIFF"), ([FACT], [OTHER], "QUOTE_DIFF"),
])
def test_disagreements_are_only_observations(pair, facts, evidence, kind):
    client, upload, _, outputs = pair
    url, body, state = upload(TEXT + SECOND["quote"] + OTHER["quote"])
    outputs.update(facts=facts, evidence=evidence)
    result = client.post(url + "collaborate", json=body).json()
    assert result["relations"] == state["relations"]
    audit, = result["audits"]
    assert audit["agreed"] == audit["added"] == 0
    assert [o["verdict"] for o in audit["outcomes"]] == [kind] * (len(facts) + len(evidence))
    assert all(o["extracted"] != o["verified"] for o in audit["outcomes"])


def test_same_mistake_never_bypasses_local_validation(pair):
    client, upload, _, outputs = pair
    quote = "市公安局不再承担本事项的审核工作。"
    url, body, state = upload(quote)
    outputs["facts"] = outputs["evidence"] = [dict(FACT, quote=quote)]
    result = client.post(url + "collaborate", json=body).json()
    assert result["relations"] == state["relations"]
    assert result["audits"][0]["outcomes"] == []


def test_materials_match_only_when_whole_enumeration_has_proof(pair):
    client, upload, _, outputs = pair
    items = ["居住证明", "租赁合同"]
    value = "、".join(items)
    for suffix, count in (("", 2), ("任选其一", 0)):
        quote = f"申请人需提交{value}{suffix}。"
        url, body, _ = upload(quote)
        full = dict(FACT, relation="需要材料", quote=quote, object=value)
        outputs.update(facts=[full], evidence=[dict(full, object=item) for item in items])
        audit, = client.post(url + "collaborate", json=body).json()["audits"]
        assert audit["agreed"] == count
        assert [r["object"] for r in audit["outcomes"]] == items[:count]
        if count:
            outputs["single"] = True
            single = client.post(url + "scan", json={"version": 1}).json()["provider"]
            report = client.post(url + "model", json=dict(body, providerId=single["providerId"]))
            assert report.status_code == 200
            assert report.json()["report"]["expanded"] == 1
            del outputs["single"]


def test_time_range_cannot_be_repaired_if_qualifier_is_missing(pair):
    client, upload, _, outputs = pair
    quote = "自受理之日起，十个工作日内办结。"
    url, body, _ = upload(quote)
    item = dict(FACT, relation="办理时限", quote=quote, object=quote[:-1])
    for value, expected in (("十个工作日", 0), ("十个工作日内", 1)):
        outputs.update(facts=[item], evidence=[dict(item, object=value)])
        audit, = client.post(url + "collaborate", json=body).json()["audits"]
        assert audit["agreed"] == expected
        assert audit["outcomes"][0]["object"] == "十个工作日内"


def test_consent_scope_and_role_failure(pair):
    client, upload, calls, outputs = pair
    url, body, state = upload()
    target = url + "collaborate"
    for changes in (dict(version=9), dict(ordinal=3), dict(providerId=state["provider"]["providerId"])):
        assert client.post(target, json={**body, **changes}).status_code == 409
    assert client.post(target, json=body, headers={"X-Library-Owner": "52"}).status_code == 404
    assert client.post(url + "model", json=body).status_code == 409
    assert client.post(target, json=dict(body, allowRemote=False)).status_code == 422
    assert not calls
    outputs["evidence"] = []
    previous = client.post(target, json=body).json()
    assert previous["audits"][0]["added"] == 0
    for name, bad in (("evidence", "timeout"), ("facts", {})):
        outputs.update(facts=[FACT], evidence=[FACT])
        outputs[name] = bad
        failed = client.post(target, json=body)
        assert failed.status_code == 409 and "private-error" not in failed.text
        assert client.post(url + "scan", json={"version": 1}).json() == previous
