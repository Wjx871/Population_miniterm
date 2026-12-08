"""Temporary loopback-only R02 diagnostics, separate from production ASGI routes."""

import argparse
import asyncio
from contextlib import asynccontextmanager
import hmac
import json
from math import isfinite
import os
from pathlib import Path
import socket
import sys

from fastapi import FastAPI, Request, Response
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
from app.pad_r02 import MiniFasNetPassiveEvaluator, PadPolicy
from app.vision_r01 import DetectedFace, SFaceRecognizer, YuNetDetector

from .diagnostic_evaluator import ACTION_NAMES, STAGES, ClientObservation, DiagnosticEvaluator, rejected

_DEFAULT_PORT = 8879
_SUMMARY_BYTES = 8192
_NO_STORE = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
_QUALITY_CODES = frozenset({"OK", "NO_FACE", "MULTI_FACE", "LOW_QUALITY", "TOO_CLOSE", "TOO_FAR",
                           "OUT_OF_BOUNDS", "OFF_CENTER", "LOW_LIGHT", "TOO_BRIGHT", "BLURRY"})
_ROW_FIELDS = frozenset({"frameIndex", "width", "height", "bytes", "faceCount", "bbox", "rawPose", "quality", "stageClass"})
_CONFIG = FaceAuthConfig()


def validate_bind(host: str, port: int) -> None:
    if host != "127.0.0.1" or type(port) is not int or not 0 <= port <= 65535 or port == 8870:
        raise ValueError("DIAG_LOOPBACK_REQUIRED")


def _validate_token(token: str) -> None:
    if not 32 <= len(token) <= 256 or any(not 33 <= ord(value) <= 126 for value in token):
        raise ValueError("DIAG_TOKEN_INVALID")


def _authorized(request: Request, token: bytes) -> bool:
    values = request.headers.getlist("x-face-diag-token")
    return len(values) == 1 and hmac.compare_digest(values[0].encode("latin-1"), token)


async def _read_upload(request: Request) -> tuple[str, str | None, tuple[bytes, ...]]:
    """Reuse frozen header/boundary rules and stream callbacks without UploadFile spool."""
    frames: list[bytes] = []
    fields: dict[str, str] = {}
    headers: dict[bytes, bytes] = {}
    name, complete = None, False
    header_name, header_value, body = bytearray(), bytearray(), bytearray()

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
        elif name in {"expectedAction", "clientSummary"}:
            if name in fields or b"filename" in options:
                reject()
            if media:
                kind, options = _header_options(media)
                if kind != b"text/plain" or options not in ({}, {b"charset": b"utf-8"}):
                    reject()
        else:
            reject()

    def part_data(data, start, end):
        limit = _CONFIG.max_frame_bytes if name == "frames" else (_SUMMARY_BYTES if name == "clientSummary" else 16)
        if len(body) + end - start > limit:
            reject("PAYLOAD_TOO_LARGE" if name == "frames" else "INVALID_REQUEST")
        body.extend(data[start:end])

    def part_end():
        if name == "frames" and body:
            frames.append(bytes(body))
        elif name in {"expectedAction", "clientSummary"} and body:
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
    except (MultipartParseError, ValueError):
        raise FaceAnalyzeError("INVALID_REQUEST") from None
    action = fields.get("expectedAction")
    if not complete or action not in ACTION_NAMES or len(frames) < _CONFIG.min_frames:
        reject()
    return action, fields.get("clientSummary"), tuple(frames)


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


def _client_summary(raw: str | None, images, frame_bytes) -> tuple[ClientObservation, ...] | None:
    if raw is None:
        return None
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
            if (type(face_count) is not int or not 0 <= face_count <= 2 or type(stage) is not str or stage not in STAGES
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
    def __init__(self, frames: int):
        self._stage_frames = frames // 3
        self._index = 0

    def detect(self, frame):
        # Fixed mock sequence, independent of action and client metadata.
        yaw = 0.30 if self._stage_frames <= self._index < self._stage_frames * 2 else 0.0
        self._index += 1
        height, width = frame.shape[:2]
        side = min(width, height) * 0.64
        cx, cy = width * 0.50, height * 0.52
        points = ((-.24, -.19), (.24, -.19), (.48 * yaw, -.02), (-.17, .18), (.17, .18))
        return [DetectedFace((cx - side / 2, cy - side / 2, side, side), .98,
                             tuple((cx + x * side, cy + y * side) for x, y in points))]


class _FixtureRecognizer:
    def embed(self, aligned_face):
        return (1.0,) + (0.0,) * 127


class _FixturePassive:
    def evaluate(self, frame, bbox):
        return True


def _fixture_evaluator(frame_count: int) -> DiagnosticEvaluator:
    return DiagnosticEvaluator(_FixtureDetector(frame_count), _FixtureRecognizer(), _FixturePassive())


def _analysis(evaluate_for_count, action: str, summary: str | None, frame_bytes: tuple[bytes, ...]) -> dict:
    images = tuple(decode_jpeg(frame, _CONFIG) for frame in frame_bytes)
    clients = _client_summary(summary, images, frame_bytes)
    return evaluate_for_count(len(images)).evaluate(images, action, clients)


def create_app(token: str, evaluate_for_count, *, fixture: bool, on_ready=None) -> FastAPI:
    _validate_token(token)
    expected = token.encode("ascii")
    slot = asyncio.Lock()

    @asynccontextmanager
    async def lifespan(_api):
        if on_ready is not None:
            on_ready()
        yield

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    def send(result):
        status = 200 if result["overallStatus"] == "PASS" else ERROR_HTTP_STATUS[result["publicErrorCode"]]
        return JSONResponse(result, status_code=status, headers=_NO_STORE)

    @api.get("/diag/v1/health")
    async def health(request: Request):
        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        return JSONResponse({"status": "UP", "mode": "SYNTHETIC_FIXTURE" if fixture else "ISOLATED_MODELS"}, headers=_NO_STORE)

    @api.post("/diag/v1/analyze")
    async def analyze(request: Request):
        if not _authorized(request, expected):
            return Response(status_code=401, headers=_NO_STORE)
        if slot.locked():
            return send(rejected("SERVICE_NOT_READY"))
        async with slot:
            try:
                async with asyncio.timeout(8):
                    action, summary, frames = await _read_upload(request)
                try:
                    result = await run_in_threadpool(_analysis, evaluate_for_count, action, summary, frames)
                finally:
                    del frames
                return send(result)
            except FaceAnalyzeError as error:
                return send(rejected(error.code))
            except TimeoutError:
                return send(rejected("SERVICE_NOT_READY"))
            except Exception:
                return send(rejected("INTERNAL_ERROR"))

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
    passive = MiniFasNetPassiveEvaluator.from_sessions(sessions["minifasnet_v1se"], sessions["minifasnet_v2"], PadPolicy())
    return DiagnosticEvaluator(YuNetDetector(paths["yunet"]), SFaceRecognizer(paths["sface"]), passive)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=_DEFAULT_PORT)
    parser.add_argument("--synthetic-fixture", action="store_true")
    args = parser.parse_args(argv)
    try:
        validate_bind(args.host, args.port)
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
                             on_ready=lambda: print(address, flush=True))
            config = uvicorn.Config(api, host=args.host, port=args.port, log_level="critical", access_log=False,
                                    proxy_headers=False, server_header=False, ws="none", http="h11",
                                    backlog=8, timeout_keep_alive=2)
            server = uvicorn.Server(config)
            server.run(sockets=[listener])
            return 0 if server.started else 1
    except Exception:
        print("DIAG_START_FAILED", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
