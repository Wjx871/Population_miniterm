"""Exercise the temporary diagnostics with synthetic frames and injected models."""

import asyncio
from dataclasses import replace
import json
from threading import Event

from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
import numpy as np
import pytest

from app.errors import FaceAnalyzeError
from app.pad_r02 import (
    MINIFASNET_V1SE, MINIFASNET_V2, MiniFasNetPassiveEvaluator, PadPolicy, preprocess_minifasnet,
)
from test_p2_d4_diagnostics import (
    ANALYZE, GOOD, HEADERS, TOKEN, UNIT, Detector, Pad, Recognizer,
    components, jpeg, made_face, payload, pixel_frame, statuses,
)
from tools.p2_d4_diagnostics import diagnostic_evaluator
from tools.p2_d4_diagnostics.diag_server import _fixture_evaluator, create_app
from tools.p2_d4_diagnostics.diagnostic_evaluator import (
    B1_FULL_LIVENESS as B1, B2_PASSIVE_PAD_ONLY as B2, B3_ACTIVE_CONTINUITY as B3,
    DiagnosticEvaluator, DiagnosticMiniFasNetPassiveEvaluator,
)


LIVENESS = "/diag/v1/liveness/analyze"
NOT_APPLICABLE = {"status": "NOT_RUN", "notApplicable": True}
SWAPPED = (0.0, 1.0) + (0.0,) * 126


def multipart(test_type, action, count, *, summary=None):
    frames = [jpeg(index) for index in range(count)]
    files = [("frames", (f"fixture-{index}.jpg", frame, "image/jpeg")) for index, frame in enumerate(frames)]
    if test_type is not None:
        files.append(("testType", (None, test_type)))
    if action is not None:
        files.append(("expectedAction", (None, action)))
    if summary is not None:
        rows = [
            {"frameIndex": index, "width": 240, "height": 190, "bytes": len(frame), "faceCount": 1,
             "bbox": None, "rawPose": {"yaw": 0, "pitch": 0, "roll": 0},
             "quality": {"code": "OK"}, "stageClass": summary}
            for index, frame in enumerate(frames)
        ]
        files.append(("clientSummary", (None, json.dumps(rows))))
    return files


@pytest.fixture
def client():
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as live:
        yield live


def assert_liveness_envelope(result, *, test_type, scope, completed=False):
    assert result["testType"] == test_type
    assert result["resultScope"] == scope
    assert result["fullLivenessChainCompleted"] is completed
    assert result["fullAuthEligible"] is False
    assert result["notProductionAuth"] is True
    assert result["sampleMode"] == "SYNTHETIC_FIXTURE"
    assert result["versions"] == {"modelVersion": "fixture-bundle-1", "modelBundleVersion": "fixture-bundle-1",
                                  "policyVersion": "r02-policy-v1",
                                  "preprocessVersion": "r02-bgr112-sface-minifas80-v1"}


def assert_auditable(value, depth=0):
    assert depth <= 12
    if isinstance(value, dict):
        assert len(value) <= 24
        assert not value.keys() & {
            "embedding", "embeddings", "logits", "probabilities", "score", "bbox", "rawPose",
            "frameBytes", "rawFrame", "rawImage", "traceback", "token",
        }
        for item in value.values():
            assert_auditable(item, depth + 1)
    elif isinstance(value, list):
        assert len(value) <= 16
        for item in value:
            assert_auditable(item, depth + 1)
    elif isinstance(value, str):
        assert len(value) <= 96 and TOKEN not in value and ".jpg" not in value
    elif isinstance(value, float):
        assert np.isfinite(value)


@pytest.mark.parametrize("count", [3, 6, 8])
@pytest.mark.parametrize(("test_type", "scope"), [(B1, "FULL_LIVENESS_DIAGNOSTIC"), (B3, "ACTIVE_CONTINUITY_ONLY_DIAGNOSTIC")])
def test_active_fixture_gates_are_independent_of_client_metadata(client, test_type, scope, count):
    files = multipart(test_type, "TURN_LEFT", count, summary="FRONTAL")
    response = client.post(LIVENESS, files=files, headers=HEADERS)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    result = response.json()
    assert_liveness_envelope(result, test_type=test_type, scope=scope, completed=test_type == B1)
    assert result["overallStatus"] == "PASS" and result["publicErrorCode"] is None
    assert result["failureCategory"] == "NONE"
    same_frames = result["sameFrameComparison"]["frames"]
    assert len(same_frames) == count
    assert any(row["serviceStageClass"] == "TARGET_TURN" and not row["stageClassMatches"] for row in same_frames)
    if test_type == B1:
        assert statuses(result) == ["PASS"] * 5
        pad = result["gates"]["passivePad"]
        assert pad["allEligiblePassed"] is True
        for key in ("fusion", "minifasnetV1se", "minifasnetV2"):
            assert pad[key] == {"status": "PASS", "passedCount": count, "evaluatedCount": count}
    else:
        assert result["gates"]["passivePad"] == result["gates"]["alignmentAndEmbedding"] == NOT_APPLICABLE
        assert statuses(result) == ["PASS", "PASS", "PASS", "NOT_RUN", "NOT_RUN"]
    assert_auditable(result)

    reverse = client.post(LIVENESS, files=multipart(test_type, "TURN_RIGHT", count), headers=HEADERS)
    reverse_result = reverse.json()
    assert reverse.status_code == 422
    assert reverse_result["publicErrorCode"] == "LIVENESS_FAILED"
    assert reverse_result["failureCategory"] == "REVERSE_TURN"
    assert reverse_result["gates"]["directionAndAction"]["reverseTurnDetected"] is True
    assert reverse_result["fullLivenessChainCompleted"] is False
    assert statuses(reverse_result) == ["PASS", "FAIL", "NOT_RUN", "NOT_RUN", "NOT_RUN"]


@pytest.mark.parametrize("count", [1, 2, 3])
def test_passive_fixture_without_active_gates_uses_frontal_samples(client, count):
    response = client.post(LIVENESS, files=multipart(B2, "NONE", count, summary="FRONTAL"), headers=HEADERS)
    assert response.status_code == 200
    result = response.json()
    assert_liveness_envelope(result, test_type=B2, scope="PAD_ONLY_DIAGNOSTIC")
    for gate in ("directionAndAction", "continuity", "alignmentAndEmbedding"):
        assert result["gates"][gate] == NOT_APPLICABLE
    assert statuses(result) == ["PASS", "NOT_RUN", "NOT_RUN", "PASS", "NOT_RUN"]
    assert result["gates"]["passivePad"]["fusion"] == {"status": "PASS", "passedCount": count, "evaluatedCount": count}
    assert all(row["serviceStageClass"] == "FRONTAL" for row in result["sameFrameComparison"]["frames"])
    assert_auditable(result)


@pytest.mark.parametrize(("test_type", "action", "count"), [
    (None, "NONE", 1), ("unknown-placeholder", "NONE", 1), (B2, "TURN_LEFT", 1),
    (B2, "NONE", 0), (B2, "NONE", 4), (B1, "TURN_LEFT", 2), (B3, "TURN_RIGHT", 9),
    (B1, "NONE", 3), (B3, None, 3), (B3, "turn_left", 3),
])
def test_mode_action_and_frame_bounds_are_validated(client, test_type, action, count):
    response = client.post(LIVENESS, files=multipart(test_type, action, count), headers=HEADERS)
    assert response.status_code == 400
    result = response.json()
    assert result["publicErrorCode"] == "INVALID_REQUEST"
    assert result["failureCategory"] == "INTERNAL_ERROR"
    assert result["testType"] in (test_type, None)
    assert "unknown-placeholder" not in response.text
    assert statuses(result) == ["NOT_RUN"] * 5
    assert_auditable(result)


def test_malformed_input_auth_and_legacy_route_remain_isolated(client):
    files = multipart(B2, "NONE", 1, summary="TARGET_TURN")
    response = client.post(LIVENESS, files=files, headers=HEADERS)
    assert response.status_code == 400 and response.json()["testType"] == B2
    mismatched = multipart(B2, "NONE", 1, summary="FRONTAL")
    rows = json.loads(mismatched.pop()[1][1])
    rows[0]["bytes"] -= 1
    mismatched.append(("clientSummary", (None, json.dumps(rows))))
    assert client.post(LIVENESS, files=mismatched, headers=HEADERS).status_code == 400
    assert client.post(LIVENESS, files=files).status_code == 401
    assert client.post(LIVENESS, files=files, headers=[*HEADERS.items(), *HEADERS.items()]).content == b""
    assert client.post(LIVENESS, files=files + [("testType", (None, B2))], headers=HEADERS).status_code == 400
    assert client.post(ANALYZE, files=multipart(B1, "TURN_LEFT", 3), headers=HEADERS).status_code == 400
    old = client.post(ANALYZE, files=payload()[0], headers=HEADERS)
    assert old.status_code == 200
    assert set(old.json()) == {"overallStatus", "publicErrorCode", "gates", "sameFrameComparison"}
    too_large = [("frames", ("hidden-name.jpg", b"a" * 204801, "image/jpeg"))]
    response = client.post(LIVENESS, files=too_large, headers=HEADERS)
    assert response.status_code == 413 and response.json()["publicErrorCode"] == "PAYLOAD_TOO_LARGE"
    assert "hidden-name" not in response.text


@pytest.mark.parametrize("first_route", [ANALYZE, LIVENESS])
def test_both_routes_share_one_inflight_slot(first_route):
    entered, release = Event(), Event()

    class BlockingDetector(Detector):
        def detect(self, frame):
            if self.calls == 0:
                entered.set()
                assert release.wait(3)
            return super().detect(frame)

    def factory(_count):
        return DiagnosticEvaluator(BlockingDetector(GOOD), Recognizer((UNIT,) * 3), Pad((True,) * 3))

    async def check():
        transport = ASGITransport(app=create_app(TOKEN, factory, fixture=True))
        async with AsyncClient(transport=transport, base_url="http://test") as http:
            files = payload()[0] if first_route == ANALYZE else multipart(B1, "TURN_LEFT", 3)
            pending = asyncio.create_task(http.post(first_route, files=files, headers=HEADERS))
            try:
                assert await asyncio.to_thread(entered.wait, 2)
                other = LIVENESS if first_route == ANALYZE else ANALYZE
                refused = await http.post(other, content="not multipart", headers=HEADERS)
                assert refused.status_code == 503
                assert refused.json()["publicErrorCode"] == "SERVICE_NOT_READY"
            finally:
                release.set()
                assert (await pending).status_code == 200

    asyncio.run(check())


def evaluate(observations, test_type, *, vectors=(UNIT,) * 3, pad=(True,) * 3, action=None):
    parts = components(observations, vectors=vectors, pad=pad)
    frames = [pixel_frame(index) for index in range(len(observations))]
    expected_action = action or ("NONE" if test_type == B2 else "TURN_LEFT")
    return DiagnosticEvaluator(*parts).evaluate_liveness(frames, expected_action, test_type, fixture=True), parts


@pytest.mark.parametrize(("faces", "category", "quality_count", "pad_count"), [
    (([made_face()],), "NONE", 1, 1),
    (([made_face()], []), "NO_FACE", 2, 0),
    (([made_face()], [made_face(score=.3)], []), "LOW_QUALITY", 3, 0),
    (([made_face()], [made_face(), made_face()], [made_face()]), "MULTI_FACE", 2, 0),
    (([made_face()], [], [made_face(.3)]), "NONE", 3, 2),
])
def test_passive_only_threshold_and_multiface_precedence(faces, category, quality_count, pad_count):
    report, (detector, recognizer, passive) = evaluate(faces, B2)
    assert report["failureCategory"] == category
    assert detector.calls == quality_count and recognizer.calls == 0 and passive.calls == pad_count
    if pad_count:
        assert report["gates"]["passivePad"]["allEligiblePassed"] is True
        assert report["gates"]["quality"]["validFrameCount"] == pad_count
        assert all(row["stageClass"] in {"FRONTAL", "INTERMEDIATE"} for row in report["gates"]["quality"]["frames"])


def test_bool_only_pad_fallback_still_evaluates_every_eligible_frame():
    report, (_, recognizer, passive) = evaluate(GOOD, B2, pad=(False, True, True))
    assert report["failureCategory"] == "PASSIVE_PAD_FAILED" and report["publicErrorCode"] == "LIVENESS_FAILED"
    assert passive.calls == 3 and recognizer.calls == 0
    pad = report["gates"]["passivePad"]
    assert pad["fusion"] == {"status": "FAIL", "passedCount": 2, "evaluatedCount": 3}
    for key in ("minifasnetV1se", "minifasnetV2"):
        assert pad[key] == {"status": "NOT_OBSERVABLE", "passedCount": None, "evaluatedCount": None}
    assert_auditable(report)


@pytest.mark.parametrize(("faces", "vectors", "failure", "identity", "geometry", "expected_calls"), [
    (GOOD, (UNIT, UNIT, UNIT), "NONE", True, True, 3),
    (GOOD, (UNIT, SWAPPED, UNIT), "IDENTITY_CONTINUITY_FAILED", False, None, 3),
    (([made_face(center=(75, 90))], [made_face(.3, center=(145, 90))], [made_face()]),
     (UNIT, UNIT, UNIT), "GEOMETRY_CONTINUITY_FAILED", None, False, 3),
    (GOOD, (UNIT, (0.0,) * 128, UNIT), "EMBEDDING_INVALID", None, None, 2),
    (([made_face()], [made_face(.3)], [made_face(.3)]), (UNIT, UNIT, UNIT),
     "ACTION_NOT_COMPLETED", None, None, 0),
])
def test_active_only_continuity_preserves_frozen_early_exits(faces, vectors, failure, identity, geometry, expected_calls):
    result, (_, recognizer, passive) = evaluate(faces, B3, vectors=vectors)
    assert result["failureCategory"] == failure
    assert result["gates"]["passivePad"] == result["gates"]["alignmentAndEmbedding"] == NOT_APPLICABLE
    assert recognizer.calls == expected_calls and passive.calls == 0
    continuity = result["gates"]["continuity"]
    assert continuity.get("embeddingContinuityPassed") is identity
    assert continuity.get("geometryContinuityPassed") is geometry
    assert result["fullLivenessChainCompleted"] is False
    if failure == "EMBEDDING_INVALID":
        assert continuity["status"] == "FAIL" and result["publicErrorCode"] == "INTERNAL_ERROR"
    assert_auditable(result)


def test_full_chain_order_preserves_validation_after_pad(monkeypatch):
    events = []

    class OrderedDetector(Detector):
        def detect(self, frame):
            events.append("quality")
            return super().detect(frame)

    class OrderedRecognizer(Recognizer):
        def embed(self, frame):
            events.append("internal_vector")
            return super().embed(frame)

    class OrderedPad(Pad):
        def evaluate(self, frame, box):
            events.append("pad")
            return super().evaluate(frame, box)

    def trace(fn, event):
        def call(*args):
            events.append(event)
            return fn(*args)
        return call

    for name, event in (("_verify_action", "action"), ("_cosine", "cosine"),
                        ("_stable_geometry", "geometry"), ("validate_embedding", "final_validation")):
        monkeypatch.setattr(diagnostic_evaluator, name, trace(getattr(diagnostic_evaluator, name), event))
    evaluator = DiagnosticEvaluator(OrderedDetector(GOOD), OrderedRecognizer((UNIT,) * 3), OrderedPad((True,) * 3))
    report = evaluator.evaluate_liveness([pixel_frame(i) for i in range(3)], "TURN_LEFT", B1)
    assert report["fullLivenessChainCompleted"] is True
    assert events == (["quality"] * 3 + ["action"] + ["internal_vector"] * 3 + ["cosine"] * 4
                      + ["geometry", "cosine", "geometry"] + ["pad"] * 3 + ["final_validation"])
    failed, (_, recognizer, passive) = evaluate(GOOD, B1, vectors=(UNIT, SWAPPED, UNIT))
    assert failed["failureCategory"] == "IDENTITY_CONTINUITY_FAILED"
    assert failed["gates"]["passivePad"] == {"status": "NOT_RUN"}
    assert recognizer.calls == 3 and passive.calls == 0


class Logits:
    def __init__(self, logits):
        self.values = np.asarray(logits, dtype=np.float64)
        self.tensors = []

    def predict(self, tensor):
        self.tensors.append(tensor)
        return self.values


@pytest.mark.parametrize(("v1_logits", "v2_logits", "policy", "weights", "expected"), [
    ((0., 5., 0.), (0., 5., 0.), PadPolicy(), (1., 1.), (True, True, True)),
    ((0., 0., -80.), (0., 0., -80.), PadPolicy(.49), (1., 1.), (False, False, False)),
    ((3., 0., -2.), (0., 10., 0.), PadPolicy(.51, .1), (1., 1.), (False, False, True)),
    ((0., 9., 0.), (9., 0., 0.), PadPolicy(), (1e308, 5e307), (True, True, False)),
    (tuple(np.log([.51, .48, .01])), tuple(np.log([.01, .48, .51])),
     PadPolicy(.45), (1., 1.), (True, False, False)),
])
def test_discrete_pad_matches_production_fusion_with_one_call_per_model(v1_logits, v2_logits, policy, weights, expected):
    frame, box = pixel_frame(0), made_face().bbox
    v1_spec = replace(MINIFASNET_V1SE, weight=weights[0])
    v2_spec = replace(MINIFASNET_V2, weight=weights[1])
    specs = {"v1se_spec": v1_spec, "v2_spec": v2_spec}
    models = Logits(v1_logits), Logits(v2_logits)
    diagnostic = DiagnosticMiniFasNetPassiveEvaluator(*models, policy, **specs)
    production = MiniFasNetPassiveEvaluator(Logits(v1_logits), Logits(v2_logits), policy, **specs)
    actual = diagnostic.evaluate_discrete(frame, box)
    assert (actual.fusion, actual.minifasnet_v1se, actual.minifasnet_v2) == expected
    assert actual.fusion is production.evaluate(frame, box)
    for model, spec in zip(models, (v1_spec, v2_spec)):
        assert len(model.tensors) == 1
        np.testing.assert_array_equal(model.tensors[0], preprocess_minifasnet(frame, box, spec))


def test_dual_model_pad_aggregates_discrete_counts_across_eligible_frames():
    v1, v2 = Logits((0., 9., 0.)), Logits((9., 0., 0.))
    pad = DiagnosticMiniFasNetPassiveEvaluator(v1, v2, v1se_spec=replace(MINIFASNET_V1SE, weight=4.))
    recognizer = Recognizer(())
    result = DiagnosticEvaluator(Detector((GOOD[0], [], GOOD[2])), recognizer, pad).evaluate_liveness(
        [pixel_frame(i) for i in range(3)], "NONE", B2,
    )
    assert len(v1.tensors) == len(v2.tensors) == 2 and recognizer.calls == 0
    gate = result["gates"]["passivePad"]
    assert gate["fusion"] == gate["minifasnetV1se"] == {"status": "PASS", "passedCount": 2, "evaluatedCount": 2}
    assert gate["minifasnetV2"] == {"status": "FAIL", "passedCount": 0, "evaluatedCount": 2}
    assert_auditable(result)


@pytest.mark.parametrize("invalid", [(0., float("nan"), 0.), (0., float("inf"), 0.), (1., 2.)])
def test_invalid_logits_fail_closed_without_disclosure(invalid):
    models = Logits((0., 5., 0.)), Logits(invalid)
    pad = DiagnosticMiniFasNetPassiveEvaluator(*models)
    frames = [pixel_frame(0)]
    with pytest.raises(FaceAnalyzeError, match="INTERNAL_ERROR"):
        pad.evaluate_discrete(frames[0], made_face().bbox)
    report = DiagnosticEvaluator(Detector((GOOD[0],)), Recognizer(()), pad).evaluate_liveness(frames, "NONE", B2)
    assert report["publicErrorCode"] == report["failureCategory"] == "INTERNAL_ERROR"
    assert report["gates"]["passivePad"]["status"] == "FAIL"
    assert_auditable(report)


def test_runtime_failure_does_not_disclose_injected_exception():
    class FaultyModel:
        def predict(self, _tensor):
            raise RuntimeError("private-native-alias: private-fixture-location.jpg")

    pad = DiagnosticMiniFasNetPassiveEvaluator(Logits((0., 5., 0.)), FaultyModel())
    evaluator = DiagnosticEvaluator(Detector((GOOD[0],)), Recognizer(()), pad)
    report = evaluator.evaluate_liveness([pixel_frame(0)], "NONE", B2)
    assert report["publicErrorCode"] == report["failureCategory"] == "INTERNAL_ERROR"
    assert report["gates"]["passivePad"]["status"] == "FAIL"
    assert "private-native-alias" not in json.dumps(report)
    assert_auditable(report)
