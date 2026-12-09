"""Offline identity-console contracts, using only program-generated inputs."""

import asyncio
from io import BytesIO
import json
from pathlib import Path
from threading import Event

from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
import numpy as np
from PIL import Image
import pytest

from test_p2_d4_diagnostics import GOOD, HEADERS, TOKEN, UNIT, Detector, Pad, Recognizer, pixel_frame, statuses
from test_p2_e_liveness_console import assert_auditable
from tools.p2_d4_diagnostics import diag_server, identity_matcher
from tools.p2_d4_diagnostics.diag_server import (
    DIAGNOSTIC_RULE_POSE_DIAGNOSTIC, DIAGNOSTIC_RULE_STRICT, _fixture_evaluator, create_app,
)
from tools.p2_d4_diagnostics.diagnostic_evaluator import DiagnosticEvaluator
from tools.p2_d4_diagnostics.identity_matcher import (
    TemporaryTemplateStore, compare_embeddings, cosine_float64, validate_float32_unit_vector,
)


ROOT = "/diag/v1/identity/template"
SESSION = "cf03304b-0401-4ee1-8339-fe789b30af39"
OTHER_SESSION = "7cccd881-d4fa-4db4-b12f-6286b765517f"
FIXTURE = json.loads((Path(__file__).resolve().parents[3] / "doc/course/face-auth/fixtures"
                      / "identity-matcher-equivalence-vectors.json").read_text(encoding="utf-8"))
VERSIONS = FIXTURE["versions"]
SAMPLE = "SYNTHETIC_FIXTURE"


def expand(name):
    spec = FIXTURE["vectors"][name]
    return [float(value) for value in spec["head"]] + [0.] * (spec["length"] - len(spec["head"]))


def install(store, *, replace=False, vector=UNIT, versions=VERSIONS, ttl=60, session=SESSION):
    refused, ticket = store.enroll_ticket(session, replace)
    assert refused is None
    copied = validate_float32_unit_vector(vector)
    try:
        outcome, metadata = store.enroll(session, ticket, store.deadline(ttl), copied, versions, SAMPLE)
        assert outcome == "ENROLL_SUCCESS"
        return metadata
    finally:
        copied.fill(0)


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["id"])
def test_shared_java_python_vectors(case):
    left, right = expand(case["reference"]), expand(case["candidate"])
    outcome = case["outcome"]
    if outcome == "INVALID_VECTOR":
        with pytest.raises(ValueError, match="^INVALID_VECTOR$"):
            validate_float32_unit_vector(left)
            validate_float32_unit_vector(right)
        return
    ref, candidate = validate_float32_unit_vector(left), validate_float32_unit_vector(right)
    assert ref.dtype.str == candidate.dtype.str == "<f4"
    if outcome == "VERSION_MISMATCH":
        store = TemporaryTemplateStore()
        install(store, vector=left)
        error, ticket = store.verify_ticket(SESSION)
        assert error is None
        assert store.verify(SESSION, ticket, candidate, VERSIONS | case["versionOverride"], SAMPLE) == (outcome, None)
    else:
        score = cosine_float64(ref, candidate)
        assert score.hex() == case["cosineHex"]
        if case["id"] == "thresholdExactly":
            assert score == 0.40
        assert compare_embeddings(ref, candidate) == outcome


def multipart(operation, *, session=SESSION, action="TURN_LEFT", subject="A", replace="false", ttl="60", count=3,
              disagree=False):
    result, frames = [], []
    for index in range(count):
        pixels = pixel_frame(index).astype(np.int16)
        # Pillow accepts RGB. Swap equal red and blue deltas around the same
        # generated texture; neither color can identify anyone outside this fixture.
        direction = 1 if subject == "A" else -1
        pixels[:, :, 0] = pixels[:, :, 0] + 12 * direction
        pixels[:, :, 2] = pixels[:, :, 2] - 12 * direction
        with BytesIO() as memory:
            Image.fromarray(pixels.astype(np.uint8)).save(memory, format="JPEG")
            frames.append(memory.getvalue())
        result.append(("frames", (f"synthetic-{index}.jpg", frames[-1], "image/jpeg")))
    turn = range(count // 3, 2 * (count // 3)) if not disagree else ()
    rows = [{"frameIndex": index, "width": 240, "height": 190, "bytes": len(frame), "faceCount": 1,
             "bbox": None, "rawPose": {"yaw": 25 if index in turn else 0, "pitch": 0, "roll": 0},
             "quality": {"code": "OK"}, "stageClass": "TARGET_TURN" if index in turn else "FRONTAL"}
            for index, frame in enumerate(frames)]
    result.extend((name, (None, value)) for name, value in
                  (("sessionId", session), ("expectedAction", action), ("clientSummary", json.dumps(rows))))
    if operation == "enroll":
        result.extend((("sessionRemainingTtlSec", (None, ttl)), ("replaceExisting", (None, replace))))
    return result


def checked(response, *, code=200):
    assert response.status_code == code, response.text
    assert response.headers["cache-control"] == "no-store"
    document = response.json()
    assert_auditable(document)
    def forbid_keys(value):
        if isinstance(value, dict):
            for key, child in value.items():
                assert not any(word in key.lower() for word in (
                    "logit", "probabilit", "score", "vector", "similarity", "cosine", "distance", "plaintext",
                    "templatebytes", "threshold",
                ))
                forbid_keys(child)
        if isinstance(value, list):
            for child in value:
                forbid_keys(child)
    forbid_keys(document)
    return document


def post(client, operation, *, code=200, **kwargs):
    return checked(client.post(f"{ROOT}/{operation}", files=multipart(operation, **kwargs), headers=HEADERS), code=code)


def status(client, session=SESSION):
    return checked(client.get(ROOT + "/status", params={"sessionId": session}, headers=HEADERS))


def assert_identity(result, outcome, *, compared=False, complete=False):
    assert result["identityOutcome"] == outcome
    assert result["identityComparisonStatus"] == ("RAN" if compared else "NOT_RUN")
    assert result["fullLivenessChainCompleted"] is complete
    assert result["fullAuthEligible"] is False and result["notProductionAuth"] is True
    assert result["versions"] == VERSIONS and result["sampleMode"] == SAMPLE


def test_same_frame_disagreement_does_not_replace_or_compare():
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as client:
        enrolled = post(client, "enroll")
        for operation in ("enroll", "verify"):
            disagreed = post(client, operation, subject="B", replace="true", disagree=True)
            assert_identity(disagreed, "UNKNOWN_RESULT", complete=True)
            assert disagreed["failureCategory"] == "SAME_FRAME_DISAGREEMENT"
            assert disagreed["templateId"] is None
            assert status(client)["templateId"] == enrolled["templateId"]


def test_identity_http_complete_chain_and_session_isolation(caplog, capsys, monkeypatch):
    actual_compare = identity_matcher.compare_embeddings
    actual_calls = []

    def traced_compare(reference, candidate):
        actual_calls.append(None)  # Never retain feature buffers in test logs.
        return actual_compare(reference, candidate)

    monkeypatch.setattr(identity_matcher, "compare_embeddings", traced_compare)
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as client:
        assert status(client) == {"status": "NO_TEMPLATE"}
        empty = post(client, "verify")
        assert_identity(empty, "NO_TEMPLATE")
        assert statuses(empty) == ["NOT_RUN"] * 5 and not actual_calls
        enrolled = post(client, "enroll")
        assert_identity(enrolled, "ENROLL_SUCCESS", complete=True)
        assert enrolled["testType"] == "C1_TEMPORARY_ENROLL"
        assert enrolled["resultScope"] == "TEMPORARY_ENROLL_DIAGNOSTIC"
        assert statuses(enrolled) == ["PASS"] * 5
        template_id = enrolled["templateId"]
        metadata = status(client)
        assert metadata["templateId"] == template_id and metadata["versions"] == VERSIONS
        assert metadata["status"] == "TEMPLATE_ACTIVE" and 0 < metadata["remainingTtlSec"] <= 60
        assert status(client, OTHER_SESSION) == {"status": "NO_TEMPLATE"}
        assert_identity(post(client, "verify", session=OTHER_SESSION), "NO_TEMPLATE")
        assert_identity(post(client, "enroll", session=OTHER_SESSION, replace="true"), "TEMPLATE_ALREADY_EXISTS")
        checked(client.post(ROOT + "/clear", json={"sessionId": OTHER_SESSION}, headers=HEADERS))
        assert status(client)["templateId"] == template_id
        verified = post(client, "verify")
        assert_identity(verified, "MATCH", compared=True, complete=True)
        assert verified["testType"] == "C2_IDENTITY_VERIFY"
        assert verified["resultScope"] == "IDENTITY_VERIFY_1TO1_DIAGNOSTIC"
        assert_identity(post(client, "verify", subject="B"), "NO_MATCH", compared=True, complete=True)
        rejected = post(client, "verify", action="TURN_RIGHT", code=422)
        assert_identity(rejected, "LIVENESS_REJECTED")
        assert rejected["failureCategory"] == "REVERSE_TURN" and len(actual_calls) == 2
        assert_identity(post(client, "enroll", subject="B"), "TEMPLATE_ALREADY_EXISTS")
        assert_identity(post(client, "enroll", action="TURN_RIGHT", replace="true", code=422), "LIVENESS_REJECTED")
        assert status(client)["templateId"] == template_id
        assert_identity(post(client, "verify"), "MATCH", compared=True, complete=True)
        replacement = post(client, "enroll", subject="B", replace="true")
        assert_identity(replacement, "ENROLL_SUCCESS", complete=True)
        assert replacement["templateId"] != template_id
        assert_identity(post(client, "verify", subject="B"), "MATCH", compared=True, complete=True)
        assert_identity(post(client, "verify"), "NO_MATCH", compared=True, complete=True)
        assert checked(client.post(ROOT + "/clear", json={"sessionId": SESSION}, headers=HEADERS)) == {"status": "NO_TEMPLATE"}
        assert_identity(post(client, "verify"), "NO_TEMPLATE")
        assert len(actual_calls) == 5

    terminal = capsys.readouterr()
    assert not terminal.out and not terminal.err and TOKEN not in caplog.text


def test_http_expiry_closes_without_comparison_and_bounds_template_ttl(monkeypatch):
    now = [100.0]
    store = TemporaryTemplateStore(monotonic=lambda: now[0])
    monkeypatch.setattr(identity_matcher, "compare_embeddings", lambda *_: pytest.fail("expired template compared"))
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True, template_store=store)) as client:
        assert_identity(post(client, "enroll", ttl="1"), "ENROLL_SUCCESS", complete=True)
        assert status(client)["remainingTtlSec"] == 1
        now[0] += 1
        assert status(client) == {"status": "TEMPLATE_EXPIRED"}
        assert_identity(post(client, "verify"), "TEMPLATE_EXPIRED")
        assert_identity(post(client, "enroll", ttl="9999"), "ENROLL_SUCCESS", complete=True)
        assert status(client)["remainingTtlSec"] == 1800


@pytest.mark.parametrize(("during_upload", "outcome", "remaining"), [
    ("clear", "ABORTED", None),
    ("advance", "ENROLL_SUCCESS", 2),
    ("expire", "TEMPLATE_EXPIRED", None),
])
@pytest.mark.parametrize("rule", [DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_POSE_DIAGNOSTIC])
def test_enroll_keeps_original_generation_and_ttl_during_streaming_upload(during_upload, outcome, remaining, rule):
    now = [100.0]
    store = TemporaryTemplateStore(monotonic=lambda: now[0])

    async def run():
        waiting, resume = asyncio.Event(), asyncio.Event()
        app = create_app(TOKEN, _fixture_evaluator, fixture=True, template_store=store, diagnostic_rule_version=rule)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            url = ROOT + "/enroll"
            request = client.build_request("POST", url, files=multipart(
                "enroll", ttl="5", disagree=rule == DIAGNOSTIC_RULE_POSE_DIAGNOSTIC,
            ))
            body = await request.aread()

            async def upload():
                split = len(body) // 2
                yield body[:split]
                waiting.set()
                await resume.wait()
                yield body[split:]

            pending = asyncio.create_task(client.post(url, content=upload(), headers={
                **HEADERS, "content-type": request.headers["content-type"],
            }))
            try:
                await asyncio.wait_for(waiting.wait(), 2)
                if during_upload == "clear":
                    cleared = await client.post(ROOT + "/clear", json={"sessionId": SESSION}, headers=HEADERS)
                    assert checked(cleared) == {"status": "NO_TEMPLATE"}
                else:
                    now[0] += 3 if during_upload == "advance" else 5
            finally:
                resume.set()
            assert_identity(checked(await pending), outcome, complete=during_upload != "clear")
            current = checked(await client.get(ROOT + "/status", params={"sessionId": SESSION}, headers=HEADERS))
            if remaining is None:
                assert current == {"status": "NO_TEMPLATE"}
            else:
                assert current["status"] == "TEMPLATE_ACTIVE" and current["remainingTtlSec"] == remaining
    asyncio.run(run())


@pytest.mark.parametrize("field", VERSIONS)
@pytest.mark.parametrize("rule", [DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_POSE_DIAGNOSTIC])
def test_http_version_mismatch_never_dispatches_compare(field, rule, monkeypatch):
    store = TemporaryTemplateStore()
    old_versions = VERSIONS | {field: "different-version"}
    original = install(store, versions=old_versions)
    monkeypatch.setattr(identity_matcher, "compare_embeddings", lambda *_: pytest.fail("wrong version compared"))
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True, template_store=store,
                               diagnostic_rule_version=rule)) as client:
        assert_identity(post(client, "verify", disagree=rule == DIAGNOSTIC_RULE_POSE_DIAGNOSTIC),
                        "VERSION_MISMATCH", complete=True)
        assert status(client)["templateId"] == original["templateId"]
        assert status(client)["versions"] == old_versions


@pytest.mark.parametrize("operation", ["clear", "replace", "expire"])
@pytest.mark.parametrize("rule", [DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_POSE_DIAGNOSTIC])
def test_in_flight_verify_revalidates_template_under_lock(operation, rule, monkeypatch):
    now = [100.0]
    store = TemporaryTemplateStore(monotonic=lambda: now[0])
    original = install(store, ttl=1)
    entered, resume = Event(), Event()
    class BlockingDetector(Detector):
        def detect(self, frame):
            if self.calls == 0:
                entered.set()
                assert resume.wait(3)
            return super().detect(frame)

    def factory(_):
        return DiagnosticEvaluator(BlockingDetector(GOOD), Recognizer((UNIT,) * 3), Pad((True,) * 3))

    monkeypatch.setattr(identity_matcher, "compare_embeddings", lambda *_: pytest.fail("stale comparison ran"))

    async def run():
        app = create_app(TOKEN, factory, fixture=True, template_store=store, diagnostic_rule_version=rule)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            files = multipart("verify", disagree=rule == DIAGNOSTIC_RULE_POSE_DIAGNOSTIC)
            request = asyncio.create_task(client.post(ROOT + "/verify", files=files, headers=HEADERS))
            try:
                assert await asyncio.to_thread(entered.wait, 2)
                if operation == "clear":
                    cleared = await asyncio.wait_for(client.post(ROOT + "/clear", json={"sessionId": SESSION}, headers=HEADERS), 1)
                    assert checked(cleared)["status"] == "NO_TEMPLATE"
                elif operation == "replace":
                    # HTTP enroll correctly shares the occupied inference slot.
                    busy = await client.post(ROOT + "/enroll", files=multipart("enroll", replace="true"), headers=HEADERS)
                    assert checked(busy, code=503)["identityOutcome"] == "SERVICE_UNAVAILABLE"
                    # Force the store-level replacement interleaving without
                    # bypassing the HTTP inference-slot guard.
                    replacement = await asyncio.to_thread(install, store, replace=True)
                    assert replacement["templateId"] != original["templateId"]
                else:
                    now[0] += 1
            finally:
                resume.set()
            result = checked(await request)
            assert_identity(result, "TEMPLATE_EXPIRED" if operation == "expire" else "NO_TEMPLATE", complete=True)
            assert result["failureCategory"] == ("TEMPLATE_EXPIRED" if operation == "expire" else
                                                 "TEMPLATE_INVALIDATED_DURING_VERIFY")
    asyncio.run(run())


@pytest.mark.parametrize("field", ["embedding", "vector", "testType", "sessionId", "modelVersion", "threshold"])
def test_identity_rejects_untrusted_injection_and_requires_auth(field):
    files = multipart("enroll") + [(field, (None, "unexpected"))]
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as client:
        assert client.post(ROOT + "/enroll", files=files).status_code == 401
        assert client.get(ROOT + "/status", params={"sessionId": SESSION}).status_code == 401
        assert client.post(ROOT + "/clear", json={"sessionId": SESSION}).status_code == 401
        checked(client.post(ROOT + "/enroll", files=files, headers=HEADERS), code=400)
        assert status(client) == {"status": "NO_TEMPLATE"}


@pytest.mark.parametrize("bad", [{"action": "NONE"}, {"replace": "False"}, {"ttl": "0"}, {"count": 2}, {"session": "invalid"}])
def test_identity_rejects_invalid_enrollment_contract(bad):
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as client:
        post(client, "enroll", code=400, **bad)
        assert status(client) == {"status": "NO_TEMPLATE"}


def test_enroll_and_verify_reuse_single_complete_r02_evaluation():
    parts = []
    def factory(_):
        component = Detector(GOOD), Recognizer((UNIT,) * 3), Pad((True,) * 3)
        parts.append(component)
        return DiagnosticEvaluator(*component)
    with TestClient(create_app(TOKEN, factory, fixture=True)) as client:
        assert_identity(post(client, "enroll"), "ENROLL_SUCCESS", complete=True)
        assert_identity(post(client, "verify"), "MATCH", compared=True, complete=True)
    assert [[piece.calls for piece in evaluation] for evaluation in parts] == [[3, 3, 3], [3, 3, 3]]


def test_native_exception_does_not_leak_or_replace_template(monkeypatch, caplog, capsys):
    store = TemporaryTemplateStore()
    before = install(store)["templateId"]
    marker = "PRIVATE_FIXTURE_NATIVE_EXCEPTION"
    def fault(*args, **kwargs):
        raise ValueError(marker)
    monkeypatch.setattr(diag_server, "_identity_analysis", fault)
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True, template_store=store)) as client:
        response = client.post(ROOT + "/enroll", files=multipart("enroll", replace="true"), headers=HEADERS)
        assert marker not in response.text
        assert_identity(checked(response, code=500), "SERVICE_UNAVAILABLE")
        assert status(client)["templateId"] == before
    terminal = capsys.readouterr()
    assert marker not in (caplog.text + terminal.out + terminal.err)
