"""Authenticated private HTTP endpoints for R01."""

from collections.abc import Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass
import hmac
import logging
from threading import BoundedSemaphore
from time import monotonic_ns
from types import MappingProxyType
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, Request, Response
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from .assets import AssetVerifier, AssetVerificationError
from .config import FaceAuthConfig
from .errors import (
    ERROR_HTTP_STATUS, OPTIONAL_REQUEST_ID, FaceAnalyzeError, build_reject_body, valid_identifier,
)
from .image_io import decode_jpeg
from .multipart_parser import parse_multipart
from .vision_r01 import PREPROCESS_VERSION, R01Vision, SFaceRecognizer, YuNetDetector, validate_embedding

_LOG = logging.getLogger("face_auth")
_LIVENESS_KEYS = frozenset({"activePassed", "passivePassed", "continuityPassed"})


@dataclass(frozen=True, slots=True)
class R01Runtime:
    """Explicit injection seam; the production loader never supplies a liveness evaluator."""

    vision: R01Vision | None = None
    liveness_evaluator: Callable[[Mapping[str, str], tuple[Any, ...]], Mapping[str, bool]] | None = None

    @property
    def ready(self) -> bool:
        return self.vision is not None


def _load_cpu_runtime(config: FaceAuthConfig) -> R01Runtime:
    if config.manifest_path is None:
        _LOG.warning("FACE_ASSET_MANIFEST_NOT_CONFIGURED")
        return R01Runtime()
    if config.preprocess_version != PREPROCESS_VERSION:
        _LOG.warning("FACE_PREPROCESS_NOT_SUPPORTED")
        return R01Runtime()
    try:
        import cv2

        cv2.setNumThreads(config.ort_intra_op_threads)
        cv2.setLogLevel(0)  # Native diagnostics can contain local file paths.
        paths = AssetVerifier(config).verify()
        return R01Runtime(R01Vision(YuNetDetector(paths["yunet"]), SFaceRecognizer(paths["sface"])))
    except AssetVerificationError as error:
        _LOG.warning("FACE_ASSET_VERIFICATION_FAILED reason=%s", error.code)
        return R01Runtime()
    except Exception:
        _LOG.warning("FACE_CPU_RUNTIME_INITIALIZATION_FAILED")
        return R01Runtime()


def _reject(code: str, request_id: str | None = None) -> JSONResponse:
    if request_id is None and code not in OPTIONAL_REQUEST_ID:
        # Admission can fail before reading any bytes. This is a server trace ID,
        # not an echo. Java must fail closed on an uncorrelated error (also public 503).
        request_id = f"srv-{uuid4().hex}"
    return JSONResponse(build_reject_body(code, request_id), status_code=ERROR_HTTP_STATUS[code])


def _matches_token(request: Request, expected: str) -> bool:
    values = request.headers.getlist("x-face-internal-token")
    return bool(expected) and len(values) == 1 and hmac.compare_digest(
        values[0].encode("latin-1"), expected.encode("ascii")
    )


def _run_analysis(
    runtime: R01Runtime, config: FaceAuthConfig, metadata: dict[str, str],
    frames: tuple[bytes, ...], started: int, *, test_runtime_injected: bool,
) -> dict[str, Any]:
    parsed = tuple(decode_jpeg(frame, config) for frame in frames)
    if runtime.vision is None:
        raise FaceAnalyzeError("SERVICE_NOT_READY")
    vision_result = runtime.vision.analyze(parsed)
    index = vision_result.selected_frame_index
    if type(index) is not int or not 0 <= index < len(parsed):
        raise FaceAnalyzeError("INTERNAL_ERROR")
    embedding = list(validate_embedding(vision_result.embedding))

    if not test_runtime_injected or runtime.liveness_evaluator is None:
        _LOG.info("PAD_NOT_IMPLEMENTED_IN_R01")
        raise FaceAnalyzeError("SERVICE_NOT_READY")
    liveness = runtime.liveness_evaluator(MappingProxyType(metadata), parsed)
    if not isinstance(liveness, Mapping) or set(liveness) != _LIVENESS_KEYS:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    if any(liveness[key] is not True for key in _LIVENESS_KEYS):
        raise FaceAnalyzeError("LIVENESS_FAILED")
    return {
        "status": "PASS",
        "requestId": metadata["requestId"],
        "modelVersion": config.model_bundle_version,
        "preprocessVersion": config.preprocess_version,
        "policyVersion": config.policy_version,
        "selectedFrameIndex": index,
        "embedding": embedding,
        "qualitySummary": {"singleFace": True, "qualityGatePassed": True},
        "livenessSummary": {key: True for key in sorted(_LIVENESS_KEYS)},
        "elapsedMs": (monotonic_ns() - started) // 1_000_000,
    }


def create_app(config: FaceAuthConfig, runtime: R01Runtime | None = None) -> FastAPI:
    slots = BoundedSemaphore(config.max_inflight)

    @asynccontextmanager
    async def lifespan(api: FastAPI):
        api.state.runtime = runtime if runtime is not None else await run_in_threadpool(_load_cpu_runtime, config)
        yield

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    api.state.runtime = runtime if runtime is not None else R01Runtime()

    @api.get("/internal/v1/health")
    async def health(request: Request):
        if not _matches_token(request, config.internal_token):
            return Response(status_code=401)
        return {"status": "UP"}

    @api.get("/internal/v1/ready")
    async def ready(request: Request):
        if not _matches_token(request, config.internal_token):
            return Response(status_code=401)
        is_ready = api.state.runtime.ready
        return JSONResponse({"status": "READY" if is_ready else "NOT_READY"}, status_code=200 if is_ready else 503)

    @api.post("/internal/v1/face/analyze")
    async def analyze(request: Request):
        if not _matches_token(request, config.internal_token):
            return Response(status_code=401)
        if not slots.acquire(blocking=False):
            return _reject("SERVICE_NOT_READY")
        request_id = None
        try:
            current = api.state.runtime
            if not current.ready:
                return _reject("SERVICE_NOT_READY")
            started = monotonic_ns()
            parsed = await parse_multipart(request.headers.get("content-type", ""), request.stream(), config)
            data = parsed.metadata
            request_id = data["requestId"]
            if (
                data["policyVersion"] != config.policy_version
                or data["modelBundleVersion"] != config.model_bundle_version
                or data["preprocessVersion"] != config.preprocess_version
            ):
                raise FaceAnalyzeError("VERSION_MISMATCH")
            body = await run_in_threadpool(
                _run_analysis, current, config, data, parsed.frames, started,
                test_runtime_injected=runtime is not None,
            )
            return JSONResponse(body)
        except FaceAnalyzeError as error:
            recovered_id = request_id or (error.request_id if valid_identifier(error.request_id) else None)
            return _reject(error.code, recovered_id)
        except Exception:
            _LOG.error("FACE_ANALYZE_UNEXPECTED")
            return _reject("INTERNAL_ERROR", request_id)
        finally:
            slots.release()

    return api


app = create_app(FaceAuthConfig.from_env())
