"""HTTP tests use R00 JSON and synthetic JPEGs, never a trained model or real face."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
from threading import Event
from types import SimpleNamespace

from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
from PIL import Image
import pytest

from app.assets import AssetVerificationError
from app.config import FaceAuthConfig
from app.errors import FaceAnalyzeError
from app.main import R01Runtime, create_app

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


def _pass_liveness(metadata, frames):
    assert len(frames) >= 3
    return {"activePassed": True, "passivePassed": True, "continuityPassed": True}


class _Vision:
    def __init__(self, error=None, embedding=UNIT_VECTOR):
        self.error = error
        self.embedding = embedding

    def analyze(self, frames):
        assert len(frames) >= 3
        if self.error:
            raise self.error
        return SimpleNamespace(embedding=self.embedding, selected_frame_index=1)


def _jpeg():
    stream = BytesIO()
    Image.new("RGB", (32, 24), (17, 101, 209)).save(stream, format="JPEG")
    return stream.getvalue()


def _post(client, metadata=METADATA, n=4, data=None):
    jpg = _jpeg() if data is None else data
    return client.post(ANALYZE, headers=HEADERS, data=metadata,
                       files=[("frames", ("ignored.jpg", jpg, "image/jpeg"))] * n)


def _assert_example(response, case, definition):
    assert response.status_code == case["httpStatus"]
    assert response.json() == case["body"]
    _validate(definition, response.json())


def test_health_and_cpu_ready():
    with TestClient(create_app(CONFIG, R01Runtime(_Vision()))) as client:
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

    monkeypatch.setattr("app.main.AssetVerifier.verify", fail_verify)
    from app.vision_r01 import PREPROCESS_VERSION
    config = replace(CONFIG, manifest_path=Path("manifest.json"), preprocess_version=PREPROCESS_VERSION)
    with TestClient(create_app(config)) as client:
        _assert_example(client.get(READY, headers=HEADERS), case, "readyResponse")
        body = _post(client).json()
        _validate("analyzeResponse", body)
        assert body["errorCode"] == "SERVICE_NOT_READY" and body["requestId"].startswith("srv-")


@pytest.mark.parametrize("header,config", [
    ([], CONFIG), ([(b"x-face-internal-token", b"wrong")], CONFIG),
    ([(b"x-face-internal-token", TEST_TOKEN.encode())], replace(CONFIG, internal_token="")),
    ([(b"x-face-internal-token", TEST_TOKEN.encode())] * 2, CONFIG),
])
def test_unauthenticated_refused_without_asgi_receive(header, config):
    api = create_app(config, R01Runtime(_Vision()))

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

    class SlowVision(_Vision):
        def analyze(self, frames):
            entered.set()
            assert release.wait(5)
            return super().analyze(frames)

    api = create_app(replace(CONFIG, max_inflight=1), R01Runtime(SlowVision()))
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


def test_default_production_wiring_cannot_return_pass_even_if_inference_runs(monkeypatch, caplog):
    class MarkingVision(_Vision):
        called = False

        def analyze(self, frames):
            self.called = True
            return super().analyze(frames)

    vision = MarkingVision()
    # Even an erroneous production loader wiring of a callable cannot enable PASS.
    monkeypatch.setattr("app.main._load_cpu_runtime", lambda config: R01Runtime(vision, _pass_liveness))
    caplog.set_level("INFO", logger="face_auth")
    with TestClient(create_app(CONFIG)) as client:
        r = _post(client)
        assert vision.called and r.status_code == 503
        assert r.json() == {"status": "REJECT", "requestId": METADATA["requestId"], "errorCode": "SERVICE_NOT_READY"}
        _validate("analyzeResponse", r.json())
        assert "PAD_NOT_IMPLEMENTED_IN_R01" in caplog.text


@pytest.mark.parametrize("case", CONTRACT["analyzePass"], ids=lambda x: x["id"])
def test_synthetic_pass_matches_fixtures(case):
    with TestClient(create_app(CONFIG, R01Runtime(_Vision(), _pass_liveness))) as client:
        r = _post(client, case["request"]["metadata"], len(case["request"]["frames"]))
        _validate("analyzeResponse", r.json())
        assert r.status_code == case["httpStatus"]
        assert (r.json() | {"elapsedMs": case["body"]["elapsedMs"]}) == case["body"]


@pytest.mark.parametrize("case", CONTRACT["analyzeReject"], ids=lambda x: x["id"])
def test_all_nine_reject_fixtures(case, caplog):
    code = case["body"]["errorCode"]
    vision, evaluator, metadata, raw, count = _Vision(), _pass_liveness, dict(METADATA), None, 4
    if code == "VERSION_MISMATCH":
        metadata["modelBundleVersion"] = "different"
    elif code == "PAYLOAD_TOO_LARGE":
        raw = b"x" * (CONFIG.max_frame_bytes + 1)
    elif code == "INVALID_REQUEST":
        count = 2
    elif code == "LIVENESS_FAILED":
        evaluator = lambda _metadata, _frames: _pass_liveness(None, _frames) | {"passivePassed": False}
    elif code == "SERVICE_NOT_READY":
        evaluator = None
    elif code == "INTERNAL_ERROR":
        vision = _Vision(RuntimeError("do-not-log-test-secret"))
    else:
        vision = _Vision(FaceAnalyzeError(code))
    with TestClient(create_app(CONFIG, R01Runtime(vision, evaluator))) as client:
        response = _post(client, metadata, count, raw)
        _assert_example(response, case, "analyzeResponse")
        assert "embedding" not in response.json()
        assert "do-not-log-test-secret" not in response.text + caplog.text


@pytest.mark.parametrize("version_key", ["preprocessVersion", "policyVersion"])
def test_other_version_mismatches(version_key):
    with TestClient(create_app(CONFIG, R01Runtime(_Vision(), _pass_liveness))) as client:
        response = _post(client, METADATA | {version_key: "another-version"})
        assert response.status_code == 409 and response.json()["errorCode"] == "VERSION_MISMATCH"
        assert response.json()["requestId"] == METADATA["requestId"]


def test_invalid_vector_is_never_serialized_even_with_test_liveness():
    vision = _Vision(embedding=[float("inf"), *UNIT_VECTOR[1:]])
    with TestClient(create_app(CONFIG, R01Runtime(vision, _pass_liveness))) as client:
        response = _post(client)
        assert response.status_code == 500 and response.json()["errorCode"] == "INTERNAL_ERROR"
        assert "embedding" not in response.json()
        _validate("analyzeResponse", response.json())


def test_env_cannot_enable_pad_or_download(monkeypatch):
    monkeypatch.setenv("FACE_AUTH_ALLOW_AUTO_DOWNLOAD", "true")
    monkeypatch.setenv("FACE_AUTH_R01_PAD_IMPLEMENTED", "true")
    config = FaceAuthConfig.from_env()
    assert not config.allow_auto_download and not config.r01_pad_implemented
