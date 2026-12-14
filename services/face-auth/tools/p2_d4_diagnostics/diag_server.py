"""Temporary loopback-only R02 diagnostics, separate from production ASGI routes."""

import argparse
import asyncio
from contextlib import asynccontextmanager
import hmac
import json
from math import isfinite
import os
from pathlib import Path
import re
import socket
import sys

from fastapi import FastAPI, Request, Response
import numpy as np
from python_multipart import MultipartParser
from python_multipart.exceptions import MultipartParseError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse
import uvicorn

from app.assets import AssetVerifier
from app.config import FaceAuthConfig
from app.errors import ERROR_HTTP_STATUS, FaceAnalyzeError
from app.image_io import decode_jpeg
from app.multipart_parser import _MAX_HEADER_BYTES, _QUIET_LOGGER, _header_options, _read_boundary
from app.pad_r02 import PadPolicy
from app.vision_r01 import DetectedFace, SFaceRecognizer, YuNetDetector

from .diagnostic_evaluator import (
    ACTION_NAMES, B2_PASSIVE_PAD_ONLY, C1_TEMPORARY_ENROLL, C2_IDENTITY_VERIFY, STAGES, ClientObservation, DiagnosticEvaluator,
    DiagnosticMiniFasNetPassiveEvaluator, liveness_rejected, liveness_request_valid, rejected,
)
from .identity_matcher import TemporaryTemplateStore, validate_float32_unit_vector

_DEFAULT_PORT = 8879
_SUMMARY_BYTES = 8192
_NO_STORE = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
_QUALITY_CODES = frozenset({"OK", "NO_FACE", "MULTI_FACE", "LOW_QUALITY", "TOO_CLOSE", "TOO_FAR",
                           "OUT_OF_BOUNDS", "OFF_CENTER", "LOW_LIGHT", "TOO_BRIGHT", "BLURRY"})
_ROW_FIELDS = frozenset({"frameIndex", "width", "height", "bytes", "faceCount", "bbox", "rawPose", "quality", "stageClass"})
_CONFIG = FaceAuthConfig()
_SESSION_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_IDENTITY_ROOT = "/diag/v1/identity/template"
DIAGNOSTIC_RULE_STRICT = "p2-d4-strict-same-frame-v1"
DIAGNOSTIC_RULE_POSE_DIAGNOSTIC = "p2-f-r03-pose-diagnostic-v1"
_DIAGNOSTIC_RULES = frozenset({DIAGNOSTIC_RULE_STRICT, DIAGNOSTIC_RULE_POSE_DIAGNOSTIC})
_DIAGNOSTIC_RULE_ENV = "FACE_DIAG_RULE_VERSION"


def validate_bind(host: str, port: int) -> None:
    if host != "127.0.0.1" or type(port) is not int or not 0 <= port <= 65535 or port == 8870:
        raise ValueError("DIAG_LOOPBACK_REQUIRED")


def _validate_token(token: str) -> None:
    if not 32 <= len(token) <= 256 or any(not 33 <= ord(value) <= 126 for value in token):
        raise ValueError("DIAG_TOKEN_INVALID")


def _validate_diagnostic_rule(value: str) -> None:
    if type(value) is not str or value not in _DIAGNOSTIC_RULES:
        raise ValueError("DIAG_RULE_VERSION_INVALID")


def _configured_diagnostic_rule(*values: str | None) -> str:
    configured = [value for value in values if value is not None]
    for value in configured:
        _validate_diagnostic_rule(value)
    if len(set(configured)) > 1:
        raise ValueError("DIAG_RULE_VERSION_CONFLICT")
    return configured[0] if configured else DIAGNOSTIC_RULE_STRICT


def _authorized(request: Request, token: bytes) -> bool:
    values = request.headers.getlist("x-face-diag-token")
    return len(values) == 1 and hmac.compare_digest(values[0].encode("latin-1"), token)


async def _read_upload(request: Request, *, liveness: bool = False, identity: str | None = None):
    """Reuse frozen header/boundary rules and stream callbacks without UploadFile spool."""
    frames: list[bytes] = []
    fields: dict[str, str] = {}
    headers: dict[bytes, bytes] = {}
    name, complete = None, False
    header_name, header_value, body = bytearray(), bytearray(), bytearray()
    text_fields = {"expectedAction": 16, "clientSummary": _SUMMARY_BYTES}
    if liveness:
        text_fields["testType"] = 32
    if identity is not None:
        text_fields["sessionId"] = 36
        if identity == "enroll":
            text_fields.update(sessionRemainingTtlSec=8, replaceExisting=5)

    def reject(code="INVALID_REQUEST"):
        raise FaceAnalyzeError(code)

    def begin():
        nonlocal name
        name = None
        headers.clear()
        header_name.clear()
        header_value.clear()
        body.clear()

    def bytes_for(target, data, start, end):
        if len(header_name) + len(header_value) + end - start > _MAX_HEADER_BYTES:
            reject()
        target.extend(data[start:end])

    def header_end():
        key = bytes(header_name).lower()
        if key not in {b"content-disposition", b"content-type"} or key in headers:
            reject()
        headers[key] = bytes(header_value)
        header_name.clear()
        header_value.clear()

    def headers_finished():
        nonlocal name
        kind, options = _header_options(headers.get(b"content-disposition", b""))
        if kind != b"form-data" or not options.keys() <= {b"name", b"filename"}:
            reject()
        name = options.get(b"name", b"").decode("ascii")
        media = headers.get(b"content-type", b"").strip(b" \t").lower()
        if name == "frames":
            if not options.get(b"filename") or media != b"image/jpeg" or len(frames) >= _CONFIG.max_frames:
                reject()
        elif name in text_fields:
            if name in fields or b"filename" in options:
                reject()
            if media:
                kind, options = _header_options(media)
                if kind != b"text/plain" or options not in ({}, {b"charset": b"utf-8"}):
                    reject()
        else:
            reject()

    def part_data(data, start, end):
        limit = _CONFIG.max_frame_bytes if name == "frames" else text_fields[name]
        if len(body) + end - start > limit:
            reject("PAYLOAD_TOO_LARGE" if name == "frames" else "INVALID_REQUEST")
        body.extend(data[start:end])

    def part_end():
        if name == "frames" and body:
            frames.append(bytes(body))
        elif name in text_fields and body:
            fields[name] = body.decode("utf-8")
        else:
            reject()

    def end():
        nonlocal complete
        complete = True

    try:
        content_type = request.headers.getlist("content-type")
        if len(content_type) != 1 or "content-encoding" in request.headers:
            reject()
        parser = MultipartParser(_read_boundary(content_type[0]), {
            "on_part_begin": begin,
            "on_header_field": lambda data, start, end: bytes_for(header_name, data, start, end),
            "on_header_value": lambda data, start, end: bytes_for(header_value, data, start, end),
            "on_header_end": header_end, "on_headers_finished": headers_finished,
            "on_part_data": part_data, "on_part_end": part_end, "on_end": end,
        }, max_header_count=2, max_header_size=_MAX_HEADER_BYTES)
        parser.logger = _QUIET_LOGGER
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > _CONFIG.max_request_bytes:
                reject("PAYLOAD_TOO_LARGE")
            if chunk:
                parser.write(chunk)
        parser.finalize()
        if not complete:
            reject()
        return fields, tuple(frames)
    except (MultipartParseError, ValueError):
        raise FaceAnalyzeError("INVALID_REQUEST") from None
    finally:
        # The parser's closures may outlive this coroutine until GC.
        body.clear()
        frames.clear()


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _nonfinite(_value):
    raise ValueError


def _bounded_fields(value, keys, minimum, maximum) -> bool:
    return (type(value) is dict and value.keys() == keys and all(
        type(item) in (int, float) and minimum <= item <= maximum and isfinite(item) for item in value.values()))


def _client_summary(raw: str | None, images, frame_bytes, *, passive_only: bool = False) -> tuple[ClientObservation, ...] | None:
    if raw is None:
        return None
    stages = frozenset({"FRONTAL", "INTERMEDIATE"}) if passive_only else STAGES
    try:
        rows = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_nonfinite)
        if type(rows) is not list or len(rows) != len(images):
            raise ValueError
        observations = []
        for index, row in enumerate(rows):
            if type(row) is not dict or row.keys() != _ROW_FIELDS:
                raise ValueError
            height, width = images[index].shape[:2]
            for key, expected in (("frameIndex", index), ("width", width), ("height", height), ("bytes", len(frame_bytes[index]))):
                if type(row[key]) is not int or row[key] != expected:
                    raise ValueError
            face_count, pose, box = row["faceCount"], row["rawPose"], row["bbox"]
            quality, stage = row["quality"], row["stageClass"]
            if (type(face_count) is not int or not 0 <= face_count <= 2 or type(stage) is not str or stage not in stages
                    or type(quality) is not dict or quality.keys() != {"code"}
                    or type(quality["code"]) is not str or quality["code"] not in _QUALITY_CODES
                    or (pose is not None and not _bounded_fields(pose, {"yaw", "pitch", "roll"}, -180, 180))
                    or (box is not None and (not _bounded_fields(box, {"x", "y", "width", "height"}, -2, 2)
                                             or min(box["width"], box["height"]) <= 0))
                    or (face_count != 1 and (pose is not None or box is not None or stage != "INTERMEDIATE"))):
                raise ValueError
            yaw = pose["yaw"] if pose is not None else None
            sign = None if yaw is None else "NEUTRAL" if stage == "FRONTAL" or yaw == 0 else (
                "POSITIVE" if yaw > 0 else "NEGATIVE")
            observations.append(ClientObservation(index, face_count, stage, sign))
        return tuple(observations)
    except (RecursionError, TypeError, ValueError):
        raise FaceAnalyzeError("INVALID_REQUEST") from None


class _FixtureDetector:
    def __init__(self, frames: int, *, passive_only: bool):
        self._stage_frames = frames // 3
        self._index = 0
        self._passive_only = passive_only

    def detect(self, frame):
        # Fixed mock sequence, independent of action and client metadata.
        turned = not self._passive_only and self._stage_frames <= self._index < self._stage_frames * 2
        yaw = 0.30 if turned else 0.0
        self._index += 1
        height, width = frame.shape[:2]
        side = min(width, height) * 0.64
        cx, cy = width * 0.50, height * 0.52
        points = ((-.24, -.19), (.24, -.19), (.48 * yaw, -.02), (-.17, .18), (.17, .18))
        return [DetectedFace((cx - side / 2, cy - side / 2, side, side), .98,
                             tuple((cx + x * side, cy + y * side) for x, y in points))]


class _FixtureRecognizer:
    def embed(self, aligned_face):
        # Synthetic images encode a second test subject only through decoded pixels.
        different = float(aligned_face[:, :, 0].mean()) > float(aligned_face[:, :, 2].mean()) + 12
        return ((0.0, 1.0) if different else (1.0, 0.0)) + (0.0,) * 126


class _FixturePadLogits:
    def predict(self, tensor):
        return np.array([[0.0, 4.0, -1.0]], dtype=np.float32)


def _fixture_evaluator(frame_count: int, *, passive_only: bool = False) -> DiagnosticEvaluator:
    return DiagnosticEvaluator(
        _FixtureDetector(frame_count, passive_only=passive_only), _FixtureRecognizer(),
        DiagnosticMiniFasNetPassiveEvaluator(_FixturePadLogits(), _FixturePadLogits()),
    )


def _analysis(evaluate_for_count, action: str, summary: str | None, frame_bytes: tuple[bytes, ...], *,
              test_type: str | None, fixture: bool) -> dict:
    images = tuple(decode_jpeg(frame, _CONFIG) for frame in frame_bytes)
    try:
        passive_only = test_type == B2_PASSIVE_PAD_ONLY
        clients = _client_summary(summary, images, frame_bytes, passive_only=passive_only)
        evaluator = (_fixture_evaluator(len(images), passive_only=passive_only)
                     if evaluate_for_count is _fixture_evaluator else evaluate_for_count(len(images)))
        if test_type is None:
            return evaluator.evaluate(images, action, clients)
        return evaluator.evaluate_liveness(images, action, test_type, clients, fixture=fixture)
    finally:
        del images


def _identity_analysis(evaluate_for_count, action, summary, frames, *, enroll, fixture):
    images = tuple(decode_jpeg(frame, _CONFIG) for frame in frames)
    try:
        clients = _client_summary(summary, images, frames)
        return evaluate_for_count(len(images)).evaluate_identity_input(
            images, action, clients, enroll=enroll, fixture=fixture)
    finally:
        del images


def _same_frame_failure(report: dict, frame_count: int, rule: str) -> str | None:
    comparison = report.get("sameFrameComparison")
    rows = comparison.get("frames") if type(comparison) is dict else None
    if type(rows) is not list or len(rows) != frame_count:
        return "UPSTREAM_PROTOCOL_ERROR"

    disagreement = False
    for index, row in enumerate(rows):
        if type(row) is not dict:
            return "UPSTREAM_PROTOCOL_ERROR"
        frame_index = row.get("frameIndex")
        client_count, service_count = row.get("clientFaceCount"), row.get("serviceFaceCount")
        face = row.get("faceCountMatches")
        stage, direction = row.get("stageClassMatches"), row.get("directionSignMatches")
        if (type(frame_index) is not int or frame_index != index
                or any(type(count) is not int or not 0 <= count <= 2 for count in (client_count, service_count))
                or any(type(match) is not bool for match in (face, stage, direction))
                or face != (client_count == service_count)):
            return "UPSTREAM_PROTOCOL_ERROR"
        if (not face or client_count != 1 or service_count != 1
                or (rule == DIAGNOSTIC_RULE_STRICT and not (stage and direction))):
            disagreement = True
    return "SAME_FRAME_DISAGREEMENT" if disagreement else None


def create_app(token: str, evaluate_for_count, *, fixture: bool, on_ready=None, template_store=None,
               diagnostic_rule_version: str = DIAGNOSTIC_RULE_STRICT) -> FastAPI:
    _validate_token(token)
    _validate_diagnostic_rule(diagnostic_rule_version)
    expected = token.encode("ascii")
    slot = asyncio.Lock()
    store = template_store if template_store is not None else TemporaryTemplateStore()

    async def reap_expired_templates():
        while True:
            await asyncio.sleep(0.25)
            store.expire()

    @asynccontextmanager
    async def lifespan(_api):
        if on_ready is not None:
            on_ready()
        task = asyncio.create_task(reap_expired_templates())
        try:
            yield
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            store.close()

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    def send(result, *, liveness: bool):
        if liveness:
            result["diagnosticRuleVersion"] = diagnostic_rule_version
        status = 200 if result["overallStatus"] == "PASS" else ERROR_HTTP_STATUS[result["publicErrorCode"]]
        return JSONResponse(result, status_code=status, headers=_NO_STORE)

    @api.get("/diag/v1/health")
    async def health(request: Request):
        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        return JSONResponse({"status": "UP", "mode": "SYNTHETIC_FIXTURE" if fixture else "ISOLATED_MODELS",
                             "diagnosticRuleVersion": diagnostic_rule_version}, headers=_NO_STORE)

    async def analyze(request: Request, *, liveness: bool):
        test_type = None

        def failure(code):
            return send(liveness_rejected(code, test_type, fixture=fixture) if liveness else rejected(code),
                        liveness=liveness)

        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        if slot.locked():
            return failure("SERVICE_NOT_READY")
        async with slot:
            try:
                async with asyncio.timeout(8):
                    fields, frames = await _read_upload(request, liveness=liveness)
                    action, summary, test_type = (fields.get(key) for key in ("expectedAction", "clientSummary", "testType"))
                try:
                    if liveness:
                        valid = liveness_request_valid(test_type, action, len(frames))
                    else:
                        valid = action in ACTION_NAMES and len(frames) >= _CONFIG.min_frames
                    if not valid:
                        return failure("INVALID_REQUEST")
                    result = await run_in_threadpool(
                        _analysis, evaluate_for_count, action, summary, frames, test_type=test_type, fixture=fixture,
                    )
                finally:
                    del frames
                return send(result, liveness=liveness)
            except FaceAnalyzeError as error:
                return failure(error.code)
            except TimeoutError:
                return failure("SERVICE_NOT_READY")
            except Exception:
                return failure("INTERNAL_ERROR")

    @api.post("/diag/v1/analyze")
    async def analyze_legacy(request: Request):
        return await analyze(request, liveness=False)

    @api.post("/diag/v1/liveness/analyze")
    async def analyze_liveness(request: Request):
        return await analyze(request, liveness=True)

    def identity_bad_request(*, scoped=False):
        report = {"status": "REJECT", "errorCode": "INVALID_REQUEST"}
        if scoped:
            report["diagnosticRuleVersion"] = diagnostic_rule_version
        return JSONResponse(report, status_code=400, headers=_NO_STORE)

    @api.get(_IDENTITY_ROOT + "/status")
    async def template_status(request: Request):
        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        pairs = request.query_params.multi_items()
        if len(pairs) != 1 or pairs[0][0] != "sessionId" or not _SESSION_ID.fullmatch(pairs[0][1]):
            return identity_bad_request()
        return JSONResponse(store.status(pairs[0][1]), headers=_NO_STORE)

    @api.post(_IDENTITY_ROOT + "/clear")
    async def template_clear(request: Request):
        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        if request.headers.getlist("content-type") != ["application/json"] or request.url.query:
            return identity_bad_request()
        try:
            async with asyncio.timeout(2):
                body = bytearray()
                async for chunk in request.stream():
                    if len(body) + len(chunk) > 128:
                        return identity_bad_request()
                    body.extend(chunk)
                data = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_object, parse_constant=_nonfinite)
            if (type(data) is not dict or data.keys() != {"sessionId"} or type(data["sessionId"]) is not str
                    or not _SESSION_ID.fullmatch(data["sessionId"])):
                return identity_bad_request()
        except Exception:
            return identity_bad_request()
        return JSONResponse(store.clear(data["sessionId"]), headers=_NO_STORE)

    async def identity(request, *, enroll: bool):
        test_type = C1_TEMPORARY_ENROLL if enroll else C2_IDENTITY_VERIFY

        def result(outcome, *, report=None, code=None, template=None, template_id=None, category=None):
            if report is None:
                report = liveness_rejected(code or "INTERNAL_ERROR", test_type, fixture=fixture)
                report["publicErrorCode"] = code
            report.update(identityOutcome=outcome,
                          identityComparisonStatus="RAN" if outcome in {"MATCH", "NO_MATCH"} else "NOT_RUN",
                          diagnosticRuleVersion=diagnostic_rule_version,
                          templateId=template_id, template=template)
            if category is not None:
                report["failureCategory"] = category
            elif code is None and report["failureCategory"] == "INTERNAL_ERROR":
                report["failureCategory"] = outcome
            return JSONResponse(report, status_code=ERROR_HTTP_STATUS.get(code, 200), headers=_NO_STORE)

        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        if request.url.query:
            return identity_bad_request(scoped=True)
        if slot.locked():
            return result("SERVICE_UNAVAILABLE", code="SERVICE_NOT_READY")
        async with slot:
            try:
                started, upload_generation = store.begin_upload()
                async with asyncio.timeout(8):
                    fields, frames = await _read_upload(request, identity="enroll" if enroll else "verify")
                try:
                    session_id = fields.get("sessionId", "")
                    action, summary = fields.get("expectedAction"), fields.get("clientSummary")
                    frame_count = len(frames)
                    if (not _SESSION_ID.fullmatch(session_id) or action not in ACTION_NAMES or summary is None
                            or not _CONFIG.min_frames <= frame_count <= _CONFIG.max_frames):
                        return identity_bad_request(scoped=True)
                    if enroll:
                        ttl, replace = fields.get("sessionRemainingTtlSec", ""), fields.get("replaceExisting")
                        if not re.fullmatch(r"[1-9][0-9]{0,7}", ttl) or replace not in {"false", "true"}:
                            return identity_bad_request(scoped=True)
                        deadline = store.deadline(int(ttl), started=started)
                        outcome, ticket = store.enroll_ticket(session_id, replace == "true")
                        if outcome is None and ticket != upload_generation:
                            return result("ABORTED")
                    else:
                        outcome, ticket = store.verify_ticket(session_id)
                    if outcome is not None:
                        return result(outcome)
                    report, chosen = await run_in_threadpool(
                        _identity_analysis, evaluate_for_count, action, summary, frames, enroll=enroll, fixture=fixture)
                finally:
                    del frames
                if chosen is None:
                    code = report["publicErrorCode"]
                    outcome = ("LIVENESS_REJECTED" if code in {"MULTI_FACE", "NO_FACE", "LOW_QUALITY", "LIVENESS_FAILED"}
                               else "SERVICE_UNAVAILABLE" if code == "INTERNAL_ERROR" else "UNKNOWN_RESULT")
                    return result(outcome, report=report, code=code)
                try:
                    comparison_failure = _same_frame_failure(report, frame_count, diagnostic_rule_version)
                    if comparison_failure == "UPSTREAM_PROTOCOL_ERROR":
                        return result("UNKNOWN_RESULT", code="INTERNAL_ERROR", category=comparison_failure)
                    if comparison_failure:
                        return result("UNKNOWN_RESULT", report=report, category=comparison_failure)
                    vector = validate_float32_unit_vector(chosen)
                finally:
                    del chosen
                try:
                    versions, sample_mode = report["versions"], report["sampleMode"]
                    if await request.is_disconnected():
                        return result("ABORTED", report=report, category="ABORTED")
                    expected_versions = liveness_rejected("INTERNAL_ERROR", test_type, fixture=fixture)["versions"]
                    if versions != expected_versions:
                        return result("VERSION_MISMATCH", report=report, category="VERSION_MISMATCH")
                    if enroll:
                        outcome, template = store.enroll(session_id, ticket, deadline, vector, versions, sample_mode)
                        return result(outcome, report=report, template=template,
                                      template_id=template["templateId"] if template else None,
                                      category="NONE" if template else outcome)
                    outcome, detail = store.verify(session_id, ticket, vector, versions, sample_mode)
                    compared = outcome in {"MATCH", "NO_MATCH"}
                    return result(outcome, report=report, template_id=detail if compared else None,
                                  category="NONE" if compared else detail or outcome)
                finally:
                    vector.fill(0)
            except FaceAnalyzeError as error:
                return result("UNKNOWN_RESULT", code=error.code)
            except TimeoutError:
                return result("SERVICE_UNAVAILABLE", code="SERVICE_NOT_READY")
            except Exception:
                return result("SERVICE_UNAVAILABLE", code="INTERNAL_ERROR")

    @api.post(_IDENTITY_ROOT + "/enroll")
    async def template_enroll(request: Request):
        return await identity(request, enroll=True)

    @api.post(_IDENTITY_ROOT + "/verify")
    async def template_verify(request: Request):
        return await identity(request, enroll=False)

    return api


def _isolated_evaluator() -> DiagnosticEvaluator:
    if sys.platform != "linux" or os.environ.get("FACE_DIAG_ALLOW_ISOLATED_MODELS") != "1":
        raise ValueError("DIAG_MODEL_RUNTIME_NOT_AUTHORIZED")
    root, manifest = os.environ.get("FACE_DIAG_MODEL_DIR"), os.environ.get("FACE_DIAG_MANIFEST_PATH")
    if not root or not manifest:
        raise ValueError("DIAG_MODEL_RUNTIME_NOT_CONFIGURED")
    config = FaceAuthConfig(model_dir=Path(root), manifest_path=Path(manifest))
    import cv2
    cv2.setNumThreads(config.ort_intra_op_threads)
    paths, sessions = AssetVerifier(config).verify_with_sessions()
    passive = DiagnosticMiniFasNetPassiveEvaluator.from_sessions(
        sessions["minifasnet_v1se"], sessions["minifasnet_v2"], PadPolicy(),
    )
    return DiagnosticEvaluator(YuNetDetector(paths["yunet"]), SFaceRecognizer(paths["sface"]), passive)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=_DEFAULT_PORT)
    parser.add_argument("--synthetic-fixture", action="store_true")
    parser.add_argument("--diagnostic-rule-version", action="append", default=[], metavar="VERSION")
    args = parser.parse_args(argv)
    try:
        validate_bind(args.host, args.port)
        diagnostic_rule = _configured_diagnostic_rule(*args.diagnostic_rule_version, os.environ.get(_DIAGNOSTIC_RULE_ENV))
        _validate_token(os.environ.get("FACE_DIAG_TOKEN", ""))
        if args.synthetic_fixture:
            factory = _fixture_evaluator
        else:
            runtime = _isolated_evaluator()
            factory = lambda _frame_count: runtime
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind((args.host, args.port))
            listener.listen(8)
            address = f"http://127.0.0.1:{listener.getsockname()[1]}"
            api = create_app(os.environ["FACE_DIAG_TOKEN"], factory, fixture=args.synthetic_fixture,
                             on_ready=lambda: print(address, flush=True), diagnostic_rule_version=diagnostic_rule)
            config = uvicorn.Config(api, host=args.host, port=args.port, log_level="critical", access_log=False,
                                    proxy_headers=False, server_header=False, ws="none", http="h11",
                                    backlog=8, timeout_keep_alive=10)
            server = uvicorn.Server(config)
            server.run(sockets=[listener])
            return 0 if server.started else 1
    except Exception:
        print("DIAG_START_FAILED", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
