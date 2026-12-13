"""Authenticated private HTTP endpoints for R02."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import hmac
import json
import logging
import re
from threading import BoundedSemaphore
from time import monotonic_ns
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
from .liveness_r02 import LIVENESS_POLICY_VERSION, PREPROCESS_VERSION, R02FacePipeline
from .multipart_parser import parse_multipart
from .pad_r02 import PAD_POLICY_VERSION, PREPROCESS_VERSION as PAD_PREPROCESS_VERSION, MiniFasNetPassiveEvaluator
from .vision_r01 import SFaceRecognizer, YuNetDetector, validate_embedding

_LOG = logging.getLogger("face_auth")
_ANALYSIS = logging.getLogger("face_auth.analysis")
_ANALYSIS.setLevel(logging.INFO)
if not _ANALYSIS.hasHandlers():  # Uvicorn configures its own loggers, not the root.
    _ANALYSIS.addHandler(logging.StreamHandler())
_JAVA_ID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
_LIVENESS_KEYS = frozenset({"activePassed", "passivePassed", "continuityPassed"})


def _load_cpu_runtime(config: FaceAuthConfig) -> R02FacePipeline | None:
    if config.manifest_path is None:
        _LOG.warning("FACE_ASSET_MANIFEST_NOT_CONFIGURED")
        return None
    if config.preprocess_version != PREPROCESS_VERSION or config.preprocess_version != PAD_PREPROCESS_VERSION:
        _LOG.warning("FACE_PREPROCESS_NOT_SUPPORTED")
        return None
    if config.policy_version != LIVENESS_POLICY_VERSION or config.policy_version != PAD_POLICY_VERSION:
        _LOG.warning("FACE_POLICY_NOT_SUPPORTED")
        return None
    try:
        import cv2

        cv2.setNumThreads(config.ort_intra_op_threads)
        set_log_level = getattr(cv2, "setLogLevel", None)
        if set_log_level is not None:
            set_log_level(0)
        paths, sessions = AssetVerifier(config).verify_with_sessions()
        passive = MiniFasNetPassiveEvaluator.from_sessions(
            sessions["minifasnet_v1se"], sessions["minifasnet_v2"],
        )
        return R02FacePipeline(
            YuNetDetector(paths["yunet"]), SFaceRecognizer(paths["sface"]), passive,
        )
    except AssetVerificationError as error:
        _LOG.warning("FACE_ASSET_VERIFICATION_FAILED reason=%s", error.code)
        return None
    except Exception:
        _LOG.warning("FACE_CPU_RUNTIME_INITIALIZATION_FAILED")
        return None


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
    pipeline: R02FacePipeline, config: FaceAuthConfig, metadata: dict[str, str],
    frames: tuple[bytes, ...], started: int,
) -> tuple[dict[str, Any], int]:
    parsed = tuple(decode_jpeg(frame, config) for frame in frames)
    vision_result = pipeline.analyze(parsed, metadata["expectedAction"])
    index = vision_result.selected_frame_index
    if type(index) is not int or not 0 <= index < len(parsed):
        raise FaceAnalyzeError("INTERNAL_ERROR")
    embedding = list(validate_embedding(vision_result.embedding))

    # The pipeline returns only after all five gates pass. Other paths raise.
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
    }, vision_result.eligible_count


def _observe_result(future: asyncio.Future) -> None:
    # A timed-out/disconnected request can leave a worker finishing in the
    # background. Observe any late exception without rendering its content.
    if not future.cancelled():
        future.exception()


def create_app(config: FaceAuthConfig, pipeline: R02FacePipeline | None = None) -> FastAPI:
    slots = BoundedSemaphore(config.max_inflight)

    @asynccontextmanager
    async def lifespan(api: FastAPI):
        api.state.pipeline = pipeline if pipeline is not None else await run_in_threadpool(_load_cpu_runtime, config)
        executor = ThreadPoolExecutor(max_workers=config.max_inflight, thread_name_prefix="face-cpu")
        api.state.executor = executor
        try:
            yield
        finally:
            api.state.executor = None
            api.state.pipeline = None
            executor.shutdown(wait=False, cancel_futures=False)

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    api.state.pipeline = None
    api.state.executor = None

    @api.get("/internal/v1/health")
    async def health(request: Request):
        if not _matches_token(request, config.internal_token):
            return Response(status_code=401)
        return {"status": "UP"}

    @api.get("/internal/v1/ready")
    async def ready(request: Request):
        if not _matches_token(request, config.internal_token):
            return Response(status_code=401)
        is_ready = api.state.pipeline is not None and api.state.executor is not None
        return JSONResponse({"status": "READY" if is_ready else "NOT_READY"}, status_code=200 if is_ready else 503)

    @api.post("/internal/v1/face/analyze")
    async def analyze(request: Request):
        started = monotonic_ns()
        request_id = action = eligible_count = frame_count = None
        acquired = worker_owns_slot = False
        code, stage = "INTERNAL_ERROR", "ERROR"
        try:
            if not _matches_token(request, config.internal_token):
                code, stage = "UNAUTHORIZED", "REJECT"
                return Response(status_code=401)
            acquired = slots.acquire(blocking=False)
            if not acquired:
                raise FaceAnalyzeError("SERVICE_NOT_READY")
            current, executor = api.state.pipeline, api.state.executor
            if current is None or executor is None:
                raise FaceAnalyzeError("SERVICE_NOT_READY")
            parsed = await parse_multipart(request.headers.get("content-type", ""), request.stream(), config)
            data = parsed.metadata
            request_id = data["requestId"]
            action, frame_count = data["expectedAction"], len(parsed.frames)
            if (
                data["policyVersion"] != config.policy_version
                or data["modelBundleVersion"] != config.model_bundle_version
                or data["preprocessVersion"] != config.preprocess_version
            ):
                raise FaceAnalyzeError("VERSION_MISMATCH")
            # Transfer ownership to the concurrent future. Completion means
            # CPU work has actually exited, even if the await already timed out.
            job = executor.submit(_run_analysis, current, config, data, parsed.frames, started)
            worker_owns_slot = True
            job.add_done_callback(lambda _: slots.release())
            result = asyncio.wrap_future(job)
            result.add_done_callback(_observe_result)
            done, _ = await asyncio.wait({result}, timeout=config.analyze_timeout_ms / 1000)
            if not done:
                code, stage = "SERVICE_NOT_READY", "TIMEOUT"
                return _reject(code, request_id)
            body, eligible_count = result.result()
            response = JSONResponse(body)
            code = stage = "PASS"
            return response
        except FaceAnalyzeError as error:
            request_id = request_id or (error.request_id if valid_identifier(error.request_id) else None)
            code, stage, eligible_count = error.code, error.internal_reason or "REJECT", error.eligible_count
            return _reject(code, request_id)
        except Exception:
            return _reject("INTERNAL_ERROR", request_id)
        finally:
            if acquired and not worker_owns_slot:
                slots.release()
            # Do not echo arbitrary protocol identifiers or log late worker results.
            _ANALYSIS.info(json.dumps({
                "request_id": request_id if request_id and _JAVA_ID.fullmatch(request_id) else None,
                "public_code": code, "internal_stage": stage, "expected_action": action,
                "frame_count": frame_count, "eligible_count": eligible_count,
                "elapsed_ms": (monotonic_ns() - started) // 1_000_000,
            }, separators=(",", ":")))

    return api


app = create_app(FaceAuthConfig.from_env())
