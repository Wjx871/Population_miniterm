"""HTTP tests use R00 JSON and synthetic JPEGs, never a trained model or real face."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
import tempfile
from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace

from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
import numpy as np
from PIL import Image
import pytest

from app.assets import AssetVerificationError
from app.config import FaceAuthConfig
from app.errors import FaceAnalyzeError
from app.liveness_r02 import LIVENESS_POLICY_VERSION, LivenessPolicy, PREPROCESS_VERSION, R02FacePipeline
from app.main import create_app
from app.pad_r02 import MiniFasNetPassiveEvaluator
from app.vision_r01 import DetectedFace

_FIXTURES = Path(__file__).resolve().parents[3] / "doc/course/face-auth/fixtures"
CONTRACT = json.loads((_FIXTURES / "internal-face-analyze-contract.json").read_text(encoding="utf-8"))
SCHEMA = json.loads((_FIXTURES / "internal-face-analyze.schema.json").read_text(encoding="utf-8"))
HEALTH, READY, ANALYZE = ("/internal/v1/health", "/internal/v1/ready", "/internal/v1/face/analyze")
METADATA = CONTRACT["negativeControl"]["request"]["metadata"]
TEST_TOKEN = "fixture-only-token"
HEADERS = {"X-Face-Internal-Token": TEST_TOKEN}
CONFIG = FaceAuthConfig(
    internal_token=TEST_TOKEN,
    policy_version=METADATA["policyVersion"],
    model_bundle_version=METADATA["modelBundleVersion"],
    preprocess_version=METADATA["preprocessVersion"],
)
UNIT_VECTOR = (1.0,) + (0.0,) * 127


def _validate(which, value):
    Draft202012Validator({
        "$schema": SCHEMA["$schema"], "$defs": SCHEMA["$defs"], "$ref": f"#/$defs/{which}",
    }).validate(value)


_MARKERS = (24, 56, 88, 120, 152, 184, 216, 248)


class _Detector:
    def __init__(self, direction="TURN_LEFT", frames=4, count=1, on_detect=None):
        self.direction, self.frames, self.count = direction, frames, count
        self.on_detect = on_detect

    def detect(self, frame):
        if self.on_detect is not None:
            self.on_detect()
        index = min(range(len(_MARKERS)), key=lambda i: abs(_MARKERS[i] - int(frame[0, 0, 0])))
        yaws = (.04, .33, .0) if self.frames == 3 else (.04, .0, .33, .05, .07, .07, .07, .07)
        sign = LivenessPolicy().yaw_sign_for_turn_left * (1 if self.direction == "TURN_LEFT" else -1)
        nose = (84 + 58 * yaws[index] * sign, 85)
        detection = DetectedFace((38, 40, 96, 86), .99, ((55, 62), (113, 62), nose, (63, 105), (105, 105)))
        return [detection] * self.count


class _Recognition:
    def __init__(self, embedding=UNIT_VECTOR, error=None):
        self.embedding, self.error = embedding, error

    def embed(self, face):
        assert face.shape == (112, 112, 3)
        if self.error is not None:
            raise self.error
        return self.embedding


class _PadLogits:
    def __init__(self, real=True):
        self.real = real

    def predict(self, tensor):
        assert tensor.dtype == np.float32 and tensor.shape == (1, 3, 80, 80)
        return np.array([0., 9., 0.] if self.real else [9., 0., 0.], dtype=np.float32)


def _pipeline(direction="TURN_LEFT", n=4, *, count=1, on_detect=None, real=True, recognition=None):
    return R02FacePipeline(_Detector(direction, n, count, on_detect), recognition or _Recognition(),
                           MiniFasNetPassiveEvaluator(_PadLogits(real), _PadLogits(real)))


def _jpeg(index, *, dark=False):
    y, x = np.indices((160, 180))
    pixels = np.where((x // 4 + y // 4) % 2, 55, 195).astype(np.uint8)
    if dark:
        pixels.fill(9)
    pixels[:8, :8] = _MARKERS[index % len(_MARKERS)]
    stream = BytesIO()
    Image.fromarray(pixels).convert("RGB").save(stream, format="JPEG", quality=100)
    return stream.getvalue()


def _post(client, metadata=METADATA, n=4, data=None, *, dark=False):
    return client.post(ANALYZE, headers=HEADERS, data=metadata,
                       files=[("frames", ("ignored.jpg", data if data is not None else _jpeg(i, dark=dark),
                                           "image/jpeg")) for i in range(n)])


def _assert_example(response, case, definition):
    assert response.status_code == case["httpStatus"]
    assert response.json() == case["body"]
    _validate(definition, response.json())


def _analysis_logs(caplog):
    return [json.loads(r.getMessage()) for r in caplog.records if r.name == "face_auth.analysis"]


@pytest.mark.parametrize("stage", [
    "REVERSE_TURN", "ACTION_NOT_COMPLETED", "EMBEDDING_CONTINUITY_FAILED",
    "GEOMETRY_CONTINUITY_FAILED", "PASSIVE_PAD_FAILED",
])
def test_private_stage_does_not_change_public_reject(stage, caplog, monkeypatch):
    pipeline = _pipeline(direction="TURN_RIGHT" if stage == "REVERSE_TURN" else "TURN_LEFT",
                         real=stage != "PASSIVE_PAD_FAILED")
    if stage == "ACTION_NOT_COMPLETED":
        monkeypatch.setattr(pipeline._detector, "detect", lambda frame: _Detector().detect(np.zeros_like(frame)))
    elif stage == "EMBEDDING_CONTINUITY_FAILED":
        vectors = iter([UNIT_VECTOR, (0., 1.) + (0.,) * 126, UNIT_VECTOR, UNIT_VECTOR])
        monkeypatch.setattr(pipeline._recognizer, "embed", lambda face: next(vectors))
    elif stage == "GEOMETRY_CONTINUITY_FAILED":
        monkeypatch.setattr("app.liveness_r02._stable_geometry", lambda *args: False)

    identifier = "003f8262-54bd-4593-a68c-36e556148065"
    with TestClient(create_app(CONFIG, pipeline)) as client:
        response = _post(client, dict(METADATA, requestId=identifier))
    assert response.status_code == 422
    assert response.json() == {"requestId": identifier, "status": "REJECT", "errorCode": "LIVENESS_FAILED"}
    [row] = _analysis_logs(caplog)
    elapsed = row.pop("elapsed_ms")
    assert type(elapsed) is int and elapsed >= 0
    assert row == {"request_id": identifier, "internal_stage": stage, "public_code": "LIVENESS_FAILED",
                   "expected_action": "TURN_LEFT", "frame_count": 4, "eligible_count": 4}
    assert TEST_TOKEN not in caplog.text and repr(list(UNIT_VECTOR)) not in caplog.text


def test_health_and_cpu_ready():
    with TestClient(create_app(CONFIG, _pipeline())) as client:
        for path, group, schema_name in [(HEALTH, "health", "healthResponse"), (READY, "ready", "readyResponse")]:
            _assert_example(client.get(path, headers=HEADERS), CONTRACT[group][0], schema_name)
        for path in ("/docs", "/redoc", "/openapi.json"):
            assert client.get(path, headers=HEADERS).status_code == 404


@pytest.mark.parametrize("case,reason", list(zip(CONTRACT["notReady"], (
    "MODEL_MISSING", "MODEL_HASH_MISMATCH", "CPU_RUNTIME_FAILED", "VERSION_MISMATCH",
))), ids=[item["id"] for item in CONTRACT["notReady"]])
def test_startup_failure_maps_to_not_ready(case, reason, monkeypatch):
    def fail_verify(self):
        raise AssetVerificationError(reason)

    monkeypatch.setattr("app.main.AssetVerifier.verify_with_sessions", fail_verify)
    config = replace(CONFIG, manifest_path=Path("manifest.json"), preprocess_version=PREPROCESS_VERSION,
                     policy_version=LIVENESS_POLICY_VERSION)
    with TestClient(create_app(config)) as client:
        _assert_example(client.get(READY, headers=HEADERS), case, "readyResponse")
        response = _post(client)
        assert response.status_code == 503
        body = response.json()
        _validate("analyzeResponse", body)
        assert body["errorCode"] == "SERVICE_NOT_READY" and body["requestId"].startswith("srv-")


@pytest.mark.parametrize("header,config", [
    ([], CONFIG), ([(b"x-face-internal-token", b"wrong")], CONFIG),
    ([(b"x-face-internal-token", TEST_TOKEN.encode())], replace(CONFIG, internal_token="")),
    ([(b"x-face-internal-token", TEST_TOKEN.encode())] * 2, CONFIG),
])
def test_unauthenticated_refused_without_asgi_receive(header, config):
    api = create_app(config, _pipeline())

    async def exercise():
        async def forbidden_receive():
            pytest.fail("Unauthenticated request body was read")

        for path, method in ((ANALYZE, "POST"), (HEALTH, "GET"), (READY, "GET")):
            events = []

            async def send(event):
                events.append(event)

            await api({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
                       "method": method, "path": path, "query_string": b"", "scheme": "http",
                       "root_path": "", "headers": header}, forbidden_receive, send)
            assert events[0]["type"] == "http.response.start" and events[0]["status"] == 401
            assert events[-1]["body"] == b""

    asyncio.run(exercise())


def test_inflight_exhausted_does_not_read_body():
    entered, release = Event(), Event()

    def slow_detect():
        entered.set()
        assert release.wait(5)

    api = create_app(replace(CONFIG, max_inflight=1), _pipeline(on_detect=slow_detect))
    with TestClient(api) as client, ThreadPoolExecutor(1) as threads:
        first = threads.submit(_post, client)
        try:
            assert entered.wait(5)

            def forbidden_body():
                pytest.fail("Saturated request body was read")
                yield b""  # Makes this a streaming body rather than an eager call.

            response = client.post(ANALYZE, headers=HEADERS, content=forbidden_body())
            assert response.status_code == 503
            body = response.json()
            _validate("analyzeResponse", body)
            assert body["errorCode"] == "SERVICE_NOT_READY" and body["requestId"].startswith("srv-")
        finally:
            release.set()
        assert first.result(timeout=5).json()["requestId"] == METADATA["requestId"]
        assert _post(client).json()["requestId"] == METADATA["requestId"]


def test_default_without_manifest_is_not_ready(caplog):
    caplog.set_level("INFO", logger="face_auth")
    with TestClient(create_app(CONFIG)) as client:
        r = _post(client)
        assert r.status_code == 503 and r.json()["errorCode"] == "SERVICE_NOT_READY"
        assert r.json()["requestId"].startswith("srv-")
        _validate("analyzeResponse", r.json())
        assert "FACE_ASSET_MANIFEST_NOT_CONFIGURED" in caplog.text


def test_production_bootstrap_wires_both_verified_pad_sessions(monkeypatch):
    def tensor_metadata(name, shape):
        return SimpleNamespace(name=name, shape=shape, type="tensor(float)")

    class FakeCpuSession:
        def __init__(self):
            self.calls = 0

        def get_providers(self):
            return ["CPUExecutionProvider"]

        def get_inputs(self):
            return [tensor_metadata("pixels", [1, 3, 80, 80])]

        def get_outputs(self):
            return [tensor_metadata("logits", [1, 3])]

        def run(self, outputs, feeds):
            assert outputs == ["logits"] and feeds["pixels"].shape == (1, 3, 80, 80)
            self.calls += 1
            return [np.array([[0., 9., 0.]], dtype=np.float32)]

    roles = ("yunet", "sface", "minifasnet_v1se", "minifasnet_v2")
    marker = {name: Path(name) for name in roles}
    sessions = {name: FakeCpuSession() for name in roles}

    def verified_bundle(self):
        return marker, sessions

    def detector(path):
        assert path == marker["yunet"]
        return _Detector()

    def recognizer(path):
        assert path == marker["sface"]
        return _Recognition()

    monkeypatch.setattr("app.main.AssetVerifier.verify_with_sessions", verified_bundle)
    monkeypatch.setattr("app.main.YuNetDetector", detector)
    monkeypatch.setattr("app.main.SFaceRecognizer", recognizer)
    config = FaceAuthConfig(internal_token=TEST_TOKEN, manifest_path=Path("manifest.json"))
    metadata = METADATA | {"preprocessVersion": config.preprocess_version, "policyVersion": config.policy_version,
                           "modelBundleVersion": config.model_bundle_version}
    with TestClient(create_app(config)) as client:
        _assert_example(client.get(READY, headers=HEADERS), CONTRACT["ready"][0], "readyResponse")
        response = _post(client, metadata)
        assert response.status_code == 200
        _validate("analyzeResponse", response.json())
    assert [sessions[r].calls for r in roles] == [0, 0, 4, 4]

    with TestClient(create_app(replace(config, policy_version="unimplemented-policy"))) as client:
        assert client.get(READY, headers=HEADERS).status_code == 503


@pytest.mark.parametrize("case", CONTRACT["analyzePass"], ids=lambda x: x["id"])
def test_synthetic_pass_matches_fixtures(case):
    metadata, n = case["request"]["metadata"], len(case["request"]["frames"])
    with TestClient(create_app(CONFIG, _pipeline(metadata["expectedAction"], n))) as client:
        r = _post(client, metadata, n)
        _validate("analyzeResponse", r.json())
        assert r.status_code == case["httpStatus"]
        assert (r.json() | {"elapsedMs": case["body"]["elapsedMs"]}) == case["body"]


@pytest.mark.parametrize("case", CONTRACT["analyzeReject"], ids=lambda x: x["id"])
def test_all_nine_reject_fixtures(case, caplog):
    code = case["body"]["errorCode"]
    pipeline, metadata, raw, count, dark = _pipeline(), dict(METADATA), None, 4, False
    if code == "VERSION_MISMATCH":
        metadata["modelBundleVersion"] = "different"
    elif code == "PAYLOAD_TOO_LARGE":
        raw = b"x" * (CONFIG.max_frame_bytes + 1)
    elif code == "INVALID_REQUEST":
        count = 2
    elif code == "LIVENESS_FAILED":
        pipeline = _pipeline(real=False)
    elif code == "SERVICE_NOT_READY":
        def unavailable():
            raise FaceAnalyzeError("SERVICE_NOT_READY")
        pipeline = _pipeline(on_detect=unavailable)
    elif code == "INTERNAL_ERROR":
        pipeline = _pipeline(recognition=_Recognition(error=RuntimeError("do-not-log-test-secret")))
    elif code == "NO_FACE":
        pipeline = _pipeline(count=0)
    elif code == "MULTI_FACE":
        pipeline = _pipeline(count=2)
    elif code == "LOW_QUALITY":
        dark = True
    with TestClient(create_app(CONFIG, pipeline)) as client:
        response = _post(client, metadata, count, raw, dark=dark)
        _assert_example(response, case, "analyzeResponse")
        assert "embedding" not in response.json()
        assert "do-not-log-test-secret" not in response.text + caplog.text
        assert TEST_TOKEN not in response.text + caplog.text


@pytest.mark.parametrize("version_key", ["preprocessVersion", "policyVersion"])
def test_other_version_mismatches(version_key):
    with TestClient(create_app(CONFIG, _pipeline())) as client:
        response = _post(client, METADATA | {version_key: "another-version"})
        assert response.status_code == 409 and response.json()["errorCode"] == "VERSION_MISMATCH"
        assert response.json()["requestId"] == METADATA["requestId"]


def test_invalid_vector_is_never_serialized():
    pipeline = _pipeline(recognition=_Recognition(embedding=[float("inf"), *UNIT_VECTOR[1:]]))
    with TestClient(create_app(CONFIG, pipeline)) as client:
        response = _post(client)
        assert response.status_code == 500 and response.json()["errorCode"] == "INTERNAL_ERROR"
        assert "embedding" not in response.json()
        _validate("analyzeResponse", response.json())


def test_env_cannot_enable_download_and_timeout_is_bounded(monkeypatch):
    monkeypatch.setenv("FACE_AUTH_ALLOW_AUTO_DOWNLOAD", "true")
    config = FaceAuthConfig.from_env()
    assert not config.allow_auto_download and config.analyze_timeout_ms == 4500
    monkeypatch.setenv("FACE_AUTH_ANALYZE_TIMEOUT_MS", "750")
    assert FaceAuthConfig.from_env().analyze_timeout_ms == 750
    for value in ("499", "15001", "invalid"):
        monkeypatch.setenv("FACE_AUTH_ANALYZE_TIMEOUT_MS", value)
        with pytest.raises(ValueError, match="(?i)analyze_timeout_ms"):
            FaceAuthConfig.from_env()


def test_timeout_holds_slot_until_worker_exits_and_ignores_late_sensitive_error(caplog):
    entered, release = Event(), Event()

    def block_once():
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
            raise RuntimeError("confidential-late-worker-error")

    config = replace(CONFIG, max_inflight=1, analyze_timeout_ms=500)
    caplog.set_level("INFO", logger="face_auth")
    with TestClient(create_app(config, _pipeline(on_detect=block_once))) as client:
        begin = monotonic()
        try:
            timed_out = _post(client)
            assert entered.is_set() and not release.is_set() and monotonic() - begin < 4
            _assert_example(timed_out, next(x for x in CONTRACT["analyzeReject"]
                                            if x["body"]["errorCode"] == "SERVICE_NOT_READY"), "analyzeResponse")
            for _ in range(3):
                still_busy = _post(client)
                assert still_busy.status_code == 503
                assert still_busy.json()["requestId"].startswith("srv-")
                assert "embedding" not in still_busy.json()
        finally:
            release.set()
        deadline = monotonic() + 3
        while True:
            recovered = _post(client)
            if recovered.status_code == 200 or monotonic() >= deadline:
                break
            sleep(.02)
        assert recovered.status_code == 200
        _validate("analyzeResponse", recovered.json())
    logs = _analysis_logs(caplog)
    assert [row["internal_stage"] for row in logs].count("TIMEOUT") == 1
    assert logs[0]["public_code"] == "SERVICE_NOT_READY"
    assert logs[0]["eligible_count"] is None
    assert "confidential-late-worker-error" not in caplog.text


def test_success_does_not_spool_or_log_secrets(tmp_path, monkeypatch, caplog):
    def forbidden(*_args, **_kwargs):
        pytest.fail("Request attempted to spool or create a temporary file")

    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    for name in ("SpooledTemporaryFile", "NamedTemporaryFile", "TemporaryFile", "mkstemp"):
        monkeypatch.setattr(tempfile, name, forbidden)
    before = list(tmp_path.iterdir())
    caplog.set_level("DEBUG")
    with TestClient(create_app(CONFIG, _pipeline())) as client:
        response = _post(client)
        assert response.status_code == 200
        _validate("analyzeResponse", response.json())
    assert list(tmp_path.iterdir()) == before
    [row] = _analysis_logs(caplog)
    assert row["internal_stage"] == row["public_code"] == "PASS"
    assert row["eligible_count"] == 4
    assert row["request_id"] is None  # arbitrary fixture string, not a Java UUID
    assert TEST_TOKEN not in caplog.text + response.text
    assert "embedding" not in caplog.text
    assert repr(list(UNIT_VECTOR)) not in caplog.text
