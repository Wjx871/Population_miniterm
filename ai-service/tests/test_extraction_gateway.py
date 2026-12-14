"""只验证内部接口的认证和参数转交，模型与真实文档均不参与测试。"""

from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from yixun_ai import private_extraction
from yixun_ai.app import Settings, create_app
from yixun_ai.private_library import Conflict, MissingDocument


KEY = "test-only-gateway-" + "x" * 32
USER = {"X-AI-Service-Key": KEY, "X-Library-Owner": "41"}
DOCUMENT = "ab12" * 8
PROVIDER = "fe03" * 16
ROOT = f"/internal/library/documents/{DOCUMENT}/extraction/"
SCAN = {"version": 2}
MODEL = dict(SCAN, ordinal=300, allowRemote=True, providerId=PROVIDER)
REVIEW = dict(SCAN, decision="ACCEPT", ids=[f"{n:032x}" for n in range(50)])
ENDPOINTS = [("scan", SCAN, "scan"), ("model", MODEL, "analyze"),
             ("collaborate", MODEL, "collaborate"), ("review", REVIEW, "review")]


@pytest.fixture
def gateway(tmp_path, monkeypatch):
    calls = Mock()
    for _, _, name in ENDPOINTS:
        handler = getattr(calls, name)
        handler.return_value = {"version": 2, "candidates": []}
        monkeypatch.setattr(private_extraction, name, handler)
    with TestClient(create_app(Settings(KEY, library_dir=tmp_path))) as client:
        yield client, calls


@pytest.mark.parametrize(("path", "body", "handler"), ENDPOINTS)
def test_forwards_only_bound_owner_and_payload(gateway, path, body, handler):
    client, calls = gateway
    url = ROOT + path + "?owner=12&version=99"
    args = {
        "scan": (),
        "model": (300, PROVIDER),
        "collaborate": (300, PROVIDER),
        "review": (REVIEW["ids"], "ACCEPT"),
    }
    response = client.post(url, headers=USER, json=body)
    assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"version": 2, "candidates": []}
    service = getattr(calls, handler)
    service.assert_called_once_with(client.app.state.library, 41, DOCUMENT, 2, *args[path])
    service.side_effect = MissingDocument()
    assert client.post(url, headers=USER, json=body).status_code == 404
    service.side_effect = Conflict("版本已变更")
    assert client.post(url, headers=USER, json=body).status_code == 409


@pytest.mark.parametrize(("path", "body", "handler"), ENDPOINTS)
def test_missing_auth_or_invalid_scope_never_reaches_extraction(gateway, path, body, handler):
    client, calls = gateway
    url = ROOT + path
    for headers in ({}, {"X-AI-Service-Key": KEY}, {"X-Library-Owner": "41"},
                    {"X-Library-Owner": "0", "X-AI-Service-Key": KEY}):
        assert client.post(url, headers=headers, json=body).status_code == 401
    assert client.post(url.replace(DOCUMENT, "bad"), headers=USER, json=body).status_code == 422
    assert client.post(url, headers=USER, json=dict(body, owner=12)).status_code == 422
    for field in body:
        payload = {k: v for k, v in body.items() if k != field}
        assert client.post(url + "?version=2&allowRemote=true", headers=USER, json=payload).status_code == 422
    for value in (None, "2", True, 2.0, -1, 0, 2**31):
        assert client.post(url, headers=USER, json=dict(body, version=value)).status_code == 422
    assert calls.mock_calls == []


@pytest.mark.parametrize("path", ["model", "collaborate"])
def test_model_rejects_coercion_and_unexpected_fields(gateway, path):
    client, calls = gateway
    for field, values in {
        "allowRemote": [False, 1, "true", None],
        "ordinal": [-1, 0, 301, True, "1", 1.0],
        "providerId": [PROVIDER.upper(), PROVIDER + " ", "", 1, None],
        "text": ["不可信的原文"],
    }.items():
        for value in values:
            response = client.post(ROOT + path, headers=USER, json={**MODEL, field: value})
            assert response.status_code == 422 and "不可信的原文" not in response.text
    assert calls.mock_calls == []


def test_review_rejects_coercion_and_unexpected_fields(gateway):
    client, calls = gateway
    for field, values in {
        "decision": ["approve", " ACCEPT", 1, None],
        "ids": [[], None, ["bad"], [DOCUMENT, DOCUMENT], [DOCUMENT + " "],
                [DOCUMENT.upper()], [1], [*REVIEW["ids"], DOCUMENT]],
        "subject": ["不可信的关系"],
    }.items():
        for value in values:
            response = client.post(ROOT + "review", headers=USER, json={**REVIEW, field: value})
            assert response.status_code == 422 and "不可信的关系" not in response.text
    assert calls.mock_calls == []


@pytest.mark.parametrize("decision", ["ACCEPT", "REJECT", "RESET"])
def test_review_one_candidate(gateway, decision):
    client, calls = gateway
    body = dict(REVIEW, ids=[DOCUMENT], decision=decision)
    assert client.post(ROOT + "review", headers=USER, json=body).status_code == 200
    calls.review.assert_called_once_with(client.app.state.library, 41, DOCUMENT, 2, [DOCUMENT], decision)
