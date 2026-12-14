"""D.4 diagnostic tests use only synthetic pixels and injected fake components."""

from io import BytesIO
import json

from fastapi.testclient import TestClient
import numpy as np
from PIL import Image
import pytest

from app.errors import FaceAnalyzeError
from app.liveness_r02 import R02FacePipeline
from app.vision_r01 import DetectedFace
from tools.p2_d4_diagnostics.diag_server import DIAGNOSTIC_RULE_STRICT, create_app, main, validate_bind, _fixture_evaluator
from tools.p2_d4_diagnostics.diagnostic_evaluator import DiagnosticEvaluator, GATE_NAMES


TOKEN = "SYNTHETIC-D4-ONLY-LOCAL-SECRET-PLACEHOLDER"
HEADERS = {"X-Face-Diag-Token": TOKEN}
HEALTH = "/diag/v1/health"
ANALYZE = "/diag/v1/analyze"
UNIT = (1.0,) + (0.0,) * 127


def made_face(yaw=0.0, center=(100, 90), score=.98):
    x, y = center
    points = ((x - 25, y - 20), (x + 25, y - 20), (x + yaw * 50, y - 2), (x - 17, y + 19), (x + 17, y + 19))
    return DetectedFace((x - 54, y - 54, 108, 108), score, points)


def pixel_frame(index):
    y, x = np.indices((190, 240))
    grid = 65 + index + 64 * ((x // 3 + y // 3) % 2)
    return np.repeat(grid.astype(np.uint8)[:, :, None], 3, axis=2)


class Detector:
    def __init__(self, faces):
        self.faces = iter(faces)
        self.calls = 0

    def detect(self, _frame):
        self.calls += 1
        return next(self.faces)


class Recognizer:
    def __init__(self, values):
        self.values = iter(values)
        self.calls = 0

    def embed(self, _frame):
        self.calls += 1
        return next(self.values)


class Pad:
    def __init__(self, values):
        self.values = iter(values)
        self.calls = 0

    def evaluate(self, _frame, _box):
        self.calls += 1
        return next(self.values)


def components(observations, *, vectors=(UNIT, UNIT, UNIT), pad=(True, True, True)):
    return Detector(observations), Recognizer(vectors), Pad(pad)


GOOD = ([made_face()], [made_face(.3)], [made_face()])


def analyze(observations=GOOD, *, vectors=(UNIT, UNIT, UNIT), pad=(True, True, True), action="TURN_LEFT"):
    parts = components(observations, vectors=vectors, pad=pad)
    result = DiagnosticEvaluator(*parts).evaluate([pixel_frame(i) for i in range(len(observations))], action)
    return result, parts


def statuses(result):
    return [result["gates"][name]["status"] for name in GATE_NAMES]


def test_pass_reports_action_witness_and_pad_counts_without_vectors():
    result, (_, recognition, passive) = analyze()
    assert result["overallStatus"] == "PASS" and result["publicErrorCode"] is None
    assert statuses(result) == ["PASS"] * 5
    action = result["gates"]["directionAndAction"]
    assert [action[name] for name in ("baselineIndex", "peakIndex", "returnedIndex")] == [0, 1, 2]
    assert action["yawSignForTurnLeft"] == 1 and not action["reverseTurnDetected"]
    assert recognition.calls == passive.calls == 3
    assert result["gates"]["passivePad"]["passedCount"] == 3
    assert result["gates"]["alignmentAndEmbedding"]["unitNormValid"] is True
    assert result["sameFrameComparison"] is None
    assert "embedding" not in result and "1.0, 0.0" not in json.dumps(result)


@pytest.mark.parametrize(("observations", "action", "reverse"), [
    (GOOD, "TURN_RIGHT", True),
    (([made_face()], [made_face()], [made_face()]), "TURN_LEFT", False),
    (([made_face()], [made_face(.3)], [made_face(.28)]), "TURN_LEFT", False),
])
def test_direction_or_missing_triplet_stops_before_recognition_and_pad(observations, action, reverse):
    result, (_, recognition, passive) = analyze(observations, action=action)
    assert statuses(result) == ["PASS", "FAIL", "NOT_RUN", "NOT_RUN", "NOT_RUN"]
    assert result["publicErrorCode"] == "LIVENESS_FAILED"
    assert result["gates"]["directionAndAction"]["reverseTurnDetected"] is reverse
    assert recognition.calls == passive.calls == 0


def test_continuity_failure_uses_production_same_public_error_and_skips_pad():
    swapped = (0.0, 1.0) + (0.0,) * 126
    result, (_, recognizer, passive) = analyze(vectors=(UNIT, swapped, UNIT))
    assert statuses(result) == ["PASS", "PASS", "FAIL", "NOT_RUN", "NOT_RUN"]
    assert result["gates"]["continuity"]["embeddingContinuityPassed"] is False
    assert recognizer.calls == 3 and passive.calls == 0
    assert result["publicErrorCode"] == "LIVENESS_FAILED"


def test_geometry_failure_stops_before_pad_with_no_fabricated_identity_verdict():
    result, (_, _, passive) = analyze(([made_face(center=(75, 90))], [made_face(.3, center=(145, 90))], [made_face()]))
    assert statuses(result) == ["PASS", "PASS", "FAIL", "NOT_RUN", "NOT_RUN"]
    gate = result["gates"]["continuity"]
    assert gate["geometryContinuityPassed"] is False and gate["embeddingContinuityPassed"] is None
    assert passive.calls == 0


def test_one_bad_passive_frame_rejects_and_all_eligible_frames_were_evaluated():
    result, (_, _, passive) = analyze(pad=(True, False, True))
    assert statuses(result) == ["PASS", "PASS", "PASS", "FAIL", "NOT_RUN"]
    assert result["gates"]["passivePad"] == {"status": "FAIL", "allEligiblePassed": False,
                                             "passedCount": 2, "evaluatedCount": 3}
    assert result["publicErrorCode"] == "LIVENESS_FAILED" and passive.calls == 3


@pytest.mark.parametrize(("case", "expected", "processed"), [
    (([made_face()], [made_face(), made_face()], [made_face()]), "MULTI_FACE", 2),
    (([made_face()], [made_face(score=.30)], []), "LOW_QUALITY", 3),
    (([made_face()], [], []), "NO_FACE", 3),
])
def test_quality_rejection_takes_precedence_and_does_not_invent_later_frames(case, expected, processed):
    result, (detector, recognizer, passive) = analyze(case)
    assert result["publicErrorCode"] == expected
    assert statuses(result) == ["FAIL", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN"]
    assert len(result["gates"]["quality"]["frames"]) == detector.calls == processed
    assert recognizer.calls == passive.calls == 0


@pytest.mark.parametrize(("observations", "action", "vectors", "pad"), [
    (GOOD, "TURN_LEFT", (UNIT, UNIT, UNIT), (True, True, True)),
    (GOOD, "TURN_RIGHT", (UNIT, UNIT, UNIT), (True, True, True)),
    (GOOD, "TURN_LEFT", (UNIT, (0.0,) * 128, UNIT), (True, True, True)),
    (GOOD, "TURN_LEFT", (UNIT, UNIT, UNIT), (True, 1, True)),
    (GOOD, "TURN_LEFT", (UNIT, UNIT, UNIT), (True, False, True)),
    (([], [made_face(.3)], []), "TURN_LEFT", (UNIT, UNIT, UNIT), (True, True, True)),
])
def test_diagnostic_public_error_matches_frozen_pipeline(observations, action, vectors, pad):
    report, _ = analyze(observations, action=action, vectors=vectors, pad=pad)
    pipeline = R02FacePipeline(*components(observations, vectors=vectors, pad=pad))
    try:
        pipeline.analyze([pixel_frame(i) for i in range(3)], action)
    except FaceAnalyzeError as error:
        assert report["overallStatus"] == "REJECT"
        assert report["publicErrorCode"] == error.code
    else:
        assert report["overallStatus"] == "PASS" and report["publicErrorCode"] is None


def jpeg(index: int) -> bytes:
    with BytesIO() as memory:
        Image.fromarray(pixel_frame(index)).save(memory, format="JPEG")
        return memory.getvalue()


def payload(action="TURN_LEFT", *, reversed_yaw=False, include_summary=True):
    frames = [jpeg(index) for index in range(3)]
    fixtures = [("frames", (f"frame-{index}.jpg", frame, "image/jpeg")) for index, frame in enumerate(frames)]
    fixtures.append(("expectedAction", (None, action)))
    summary = [{"frameIndex": i, "width": 240, "height": 190, "bytes": len(frame), "faceCount": 1,
                "bbox": {"x": .2, "y": .2, "width": .5, "height": .6}, "quality": {"code": "OK"},
                "rawPose": {"yaw": (-25 if reversed_yaw else 25) if i == 1 else 0, "pitch": 0, "roll": 0},
                "stageClass": ("REVERSE_TURN" if reversed_yaw else "TARGET_TURN") if i == 1 else "FRONTAL"}
               for i, frame in enumerate(frames)]
    if include_summary:
        fixtures.append(("clientSummary", (None, json.dumps(summary))))
    return fixtures, summary


@pytest.fixture
def client():
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as live:
        yield live


def test_adhoc_fixture_pass_uses_decoded_jpegs_and_reports_exact_agreement(client):
    fixtures, _ = payload()
    response = client.post(ANALYZE, files=fixtures, headers=HEADERS)
    assert response.status_code == 200
    comparison = response.json()["sameFrameComparison"]
    assert len(comparison["frames"]) == 3
    assert all(comparison[f"{key}AgreementRate"] == 1.0 for key in ("faceCount", "stageClass", "directionSign"))
    assert all(row["faceCountMatches"] and row["stageClassMatches"] and row["directionSignMatches"] for row in comparison["frames"])
    assert response.headers["cache-control"] == "no-store"
    assert TOKEN not in response.text and '"rawPose"' not in response.text and '"bbox"' not in response.text
    assert '"embedding":' not in response.text and '"rawImage"' not in response.text


def test_same_frame_comparison_detects_direction_and_stage_disagreement(client):
    fixtures, _ = payload(reversed_yaw=True)
    result = client.post(ANALYZE, headers=HEADERS, files=fixtures).json()
    comparison = result["sameFrameComparison"]
    assert comparison["faceCountAgreementRate"] == 1
    assert comparison["directionSignAgreementRate"] == comparison["stageClassAgreementRate"] == pytest.approx(2 / 3)
    assert comparison["frames"][1]["directionSignMatches"] is False


def test_reverse_fixture_rejects_with_same_http_error_and_not_run(client):
    fixtures, _ = payload("TURN_RIGHT", include_summary=False)
    response = client.post(ANALYZE, headers=HEADERS, files=fixtures)
    assert response.status_code == 422
    assert response.json()["publicErrorCode"] == "LIVENESS_FAILED"
    assert statuses(response.json()) == ["PASS", "FAIL", "NOT_RUN", "NOT_RUN", "NOT_RUN"]


@pytest.mark.parametrize(("key", "bad_value"), [("width", 200), ("height", 200), ("bytes", 2), ("frameIndex", 1),
                                                ("faceCount", True), ("rawPose", {"yaw": float("nan")} ), ("other", TOKEN)])
def test_summary_must_match_each_decoded_jpeg_and_allowlisted_fields(client, key, bad_value):
    fixtures, rows = payload(include_summary=False)
    rows[0][key] = bad_value
    fixtures.append(("clientSummary", (None, json.dumps(rows))))
    response = client.post(ANALYZE, headers=HEADERS, files=fixtures)
    assert response.status_code == 400 and response.json()["publicErrorCode"] == "INVALID_REQUEST"
    assert TOKEN not in response.text


@pytest.mark.parametrize("headers", [{}, {"X-Face-Diag-Token": "wrong"},
                                      [("X-Face-Diag-Token", TOKEN), ("X-Face-Diag-Token", TOKEN)]])
def test_missing_bad_and_duplicate_auth_return_401_before_body_parse(client, headers):
    assert client.get(HEALTH, headers=headers).status_code == 401
    response = client.post(ANALYZE, headers=headers, content=TOKEN.encode())
    assert response.status_code == 401 and response.content == b""
    assert client.get(HEALTH, headers=HEADERS).json() == {
        "status": "UP", "mode": "SYNTHETIC_FIXTURE", "diagnosticRuleVersion": DIAGNOSTIC_RULE_STRICT,
    }


@pytest.mark.parametrize("host", ["0.0.0.0", "localhost", "::1", "127.0.0.2", "192.0.2.10"])
def test_non_loopback_or_noncanonical_bind_rejected(host):
    with pytest.raises(ValueError, match="DIAG_LOOPBACK_REQUIRED"):
        validate_bind(host, 8879)


def test_cli_missing_token_and_non_loopback_fail_before_loading(monkeypatch, capsys):
    monkeypatch.delenv("FACE_DIAG_TOKEN", raising=False)
    assert main(["--port", "0", "--synthetic-fixture"]) == 1
    monkeypatch.setenv("FACE_DIAG_TOKEN", TOKEN)
    assert main(["--host", "0.0.0.0", "--synthetic-fixture"]) == 1
    result = capsys.readouterr()
    assert result.out == "" and result.err.splitlines() == ["DIAG_START_FAILED"] * 2


def test_frames_are_bounded_without_plain_data_or_paths_in_responses(client):
    raw = b"X" * 204801
    response = client.post(ANALYZE, headers=HEADERS, files=[("frames", ("some-sensitive-path.jpg", raw, "image/jpeg"))])
    assert response.status_code == 413
    assert response.json()["publicErrorCode"] == "PAYLOAD_TOO_LARGE"
    assert "some-sensitive-path" not in response.text
    assert client.get("/internal/v1/face/analyze", headers=HEADERS).status_code == 404
