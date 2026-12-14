"""Bounded loopback client and sanitized report writer for the private self-test."""

from dataclasses import dataclass, field
import http.client
import json
import math
import os
from pathlib import Path
import re
import socket
from threading import Event, Timer
from time import monotonic
import unicodedata
from uuid import uuid4


class ContractViolationError(RuntimeError):
    """The data did not satisfy the private protocol or the report boundary."""


class TransportError(RuntimeError):
    """The loopback request failed without exposing HTTP details."""


@dataclass(frozen=True)
class AnalyzeResult:
    http_status: int
    status: str
    error_code: str | None
    request_id_echoed: bool
    embedding: list[int | float] | None = field(repr=False)
    elapsed_ms: int | None
    rtt_ms: float


_HEALTH = "/internal/v1/health"
_READY = "/internal/v1/ready"
_ANALYZE = "/internal/v1/face/analyze"
_METHODS = {_HEALTH: "GET", _READY: "GET", _ANALYZE: "POST"}
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")
_SERVER_TRACE = re.compile(r"srv-[A-Za-z0-9._-]{1,60}")
_TOKEN = re.compile(r"[!-~]{1,512}")
_JSON_CONTENT_TYPE = re.compile(r'application/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?', re.I)
_VERSION_FIELDS = ("policyVersion", "modelBundleVersion", "preprocessVersion")
_METADATA_FIELDS = ("requestId", "purpose", "expectedAction", *_VERSION_FIELDS)
_QUALITY = {"singleFace", "qualityGatePassed"}
_LIVENESS = {"activePassed", "passivePassed", "continuityPassed"}
_PASS_FIELDS = {
    "status", "requestId", "modelVersion", "preprocessVersion", "policyVersion", "selectedFrameIndex",
    "embedding", "qualitySummary", "livenessSummary", "elapsedMs",
}
_ERROR_STATUS = {
    "NO_FACE": 422, "MULTI_FACE": 422, "LOW_QUALITY": 422, "LIVENESS_FAILED": 422,
    "INVALID_REQUEST": 400, "PAYLOAD_TOO_LARGE": 413, "VERSION_MISMATCH": 409,
    "SERVICE_NOT_READY": 503, "INTERNAL_ERROR": 500,
}
_ANALYZE_STATUSES = {200, *_ERROR_STATUS.values()}
_MAX_FRAME_BYTES = 204800
_MAX_REQUEST_BYTES = 3145728
_CONNECT_TIMEOUT = 1.5
_HTTP_TIMEOUT = 5.0


def _require(condition: bool, label: str = "PRIVATE_CONTRACT_VIOLATION") -> None:
    if not condition:
        raise ContractViolationError(label)


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _fail_constant(_: str) -> None:
    raise ValueError


def _finite_float(value: str) -> float:
    result = float(value)
    if not math.isfinite(result):
        raise ValueError
    return result


def strict_json_loads(raw: bytes) -> object:
    """Parse only UTF-8 JSON with unique object keys and finite numbers."""
    _require(type(raw) is bytes, "INVALID_PRIVATE_JSON")
    try:
        return json.loads(
            raw.decode("utf-8"), object_pairs_hook=_unique_object,
            parse_constant=_fail_constant, parse_float=_finite_float,
        )
    except (ValueError, RecursionError):
        pass
    # JSONDecodeError and UnicodeDecodeError carry the rejected data.
    raise ContractViolationError("INVALID_PRIVATE_JSON")


def _identifier(value: object) -> bool:
    return type(value) is str and _IDENTIFIER.fullmatch(value) is not None


def _check_metadata(metadata: dict) -> None:
    _require(type(metadata) is dict and set(metadata) == set(_METADATA_FIELDS), "INVALID_SELF_TEST_METADATA")
    _require(all(_identifier(metadata[key]) for key in ("requestId", *_VERSION_FIELDS)), "INVALID_SELF_TEST_METADATA")
    purpose, action = metadata["purpose"], metadata["expectedAction"]
    _require(type(purpose) is str and purpose in ("ENROLL", "UPDATE", "LOGIN"), "INVALID_SELF_TEST_METADATA")
    _require(type(action) is str and action in ("TURN_LEFT", "TURN_RIGHT"), "INVALID_SELF_TEST_METADATA")


def _finite_number(value: object) -> bool:
    return type(value) is int or (type(value) is float and math.isfinite(value))


def _unit_norm(vector: object) -> float:
    _require(type(vector) is list and len(vector) == 128, "INVALID_PRIVATE_EMBEDDING")
    # A vector with even one component outside this interval cannot pass the norm gate.
    _require(all(_finite_number(x) and abs(x) <= 1.001 for x in vector), "INVALID_PRIVATE_EMBEDDING")
    norm = math.hypot(*vector)
    _require(0.999 <= norm <= 1.001, "INVALID_PRIVATE_EMBEDDING")
    return norm


def _exact_true_gates(value: object, keys: set[str]) -> bool:
    return type(value) is dict and value.keys() == keys and all(gate is True for gate in value.values())


def _response_limit(status: int) -> int:
    return 16384 if status == 200 else 8192


def validate_analyze_response(
    status: int, raw: bytes, request_metadata: dict, frame_count: int, *, rtt_ms: float = 0.0,
) -> AnalyzeResult:
    """Validate the exact wire envelope and its binding to the submitted metadata."""
    _check_metadata(request_metadata)
    _require(type(frame_count) is int and 3 <= frame_count <= 8, "INVALID_SELF_TEST_FRAME_COUNT")
    _require(type(status) is int and status in _ANALYZE_STATUSES)
    _require(type(raw) is bytes and len(raw) <= _response_limit(status), "PRIVATE_RESPONSE_TOO_LARGE")
    _require(_finite_number(rtt_ms) and rtt_ms >= 0)
    parsed = strict_json_loads(raw)
    _require(type(parsed) is dict)
    sent_id = request_metadata["requestId"]

    if status == 200:
        _require(parsed.keys() == _PASS_FIELDS and parsed["status"] == "PASS")
        _require(parsed["requestId"] == sent_id)
        _require(parsed["modelVersion"] == request_metadata["modelBundleVersion"])
        _require(parsed["preprocessVersion"] == request_metadata["preprocessVersion"])
        _require(parsed["policyVersion"] == request_metadata["policyVersion"])
        selected_frame = parsed["selectedFrameIndex"]
        elapsed = parsed["elapsedMs"]
        _require(type(selected_frame) is int and 0 <= selected_frame < frame_count)
        _require(type(elapsed) is int and elapsed >= 0)
        _require(_exact_true_gates(parsed["qualitySummary"], _QUALITY))
        _require(_exact_true_gates(parsed["livenessSummary"], _LIVENESS))
        _unit_norm(parsed["embedding"])
        return AnalyzeResult(status, "PASS", None, True, parsed["embedding"], elapsed, rtt_ms)

    required = {"status", "errorCode"}
    has_id = "requestId" in parsed
    _require(parsed.keys() == (required | {"requestId"} if has_id else required) and parsed["status"] == "REJECT")
    code = parsed["errorCode"]
    _require(type(code) is str and _ERROR_STATUS.get(code) == status)
    echo = False
    if has_id:
        received_id = parsed["requestId"]
        _require(_identifier(received_id))
        echo = received_id == sent_id
        _require(echo or (status == 503 and _SERVER_TRACE.fullmatch(received_id) is not None))
    else:
        _require(status in (400, 413))
    return AnalyzeResult(status, "REJECT", code, echo, None, None, rtt_ms)


def cosine_similarity(a: list[int | float], b: list[int | float]) -> float:
    """Compare only valid vectors in memory; do not retain or mutate either input."""
    norm_a, norm_b = _unit_norm(a), _unit_norm(b)
    value = math.fsum(x * y for x, y in zip(a, b, strict=True)) / (norm_a * norm_b)
    return min(1.0, max(-1.0, value))


class _LoopbackConnection(http.client.HTTPConnection):
    def __init__(self, port: int):
        super().__init__("127.0.0.1", port, timeout=_CONNECT_TIMEOUT)
        self.set_debuglevel(0)

    def connect(self) -> None:
        # Do not use create_connection/getaddrinfo, even for a numeric address.
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.settimeout(_CONNECT_TIMEOUT)
        self.sock.connect(("127.0.0.1", self.port))
        self.sock.settimeout(_HTTP_TIMEOUT)


def _expire_exchange(sock: socket.socket, expired: Event) -> None:
    expired.set()
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def _read_http_response(response: http.client.HTTPResponse, *, is_json: bool, expired: Event) -> bytes:
    limit = _response_limit(response.status)
    lengths = response.headers.get_all("Content-Length", [])
    encodings = response.headers.get_all("Content-Encoding", [])
    transfers = response.headers.get_all("Transfer-Encoding", [])
    types = response.headers.get_all("Content-Type", [])
    _require(not encodings or len(encodings) == 1 and encodings[0].strip().lower() == "identity")
    _require(not transfers or len(transfers) == 1 and transfers[0].strip().lower() == "chunked" and not lengths)
    _require(not is_json or len(types) == 1 and _JSON_CONTENT_TYPE.fullmatch(types[0].strip()) is not None)
    expected_length = None
    if lengths:
        _require(len(lengths) == 1 and re.fullmatch(r"[0-9]{1,5}", lengths[0].strip()) is not None)
        expected_length = int(lengths[0])
        _require(expected_length <= limit, "PRIVATE_RESPONSE_TOO_LARGE")
    raw = response.read(limit + 1)
    if expired.is_set():
        raise TransportError("PRIVATE_LOOPBACK_TRANSPORT_FAILED")
    _require(len(raw) <= limit, "PRIVATE_RESPONSE_TOO_LARGE")
    _require(expected_length is None or len(raw) == expected_length)
    return raw


def _multipart(metadata: dict, frames: list[bytes] | tuple[bytes, ...]) -> tuple[bytes, str]:
    _require(type(frames) in (list, tuple) and 3 <= len(frames) <= 8, "INVALID_SELF_TEST_FRAME_COUNT")
    _require(all(type(x) is bytes and 3 <= len(x) <= _MAX_FRAME_BYTES and x.startswith(b"\xff\xd8\xff")
                 for x in frames), "INVALID_SELF_TEST_JPEG")
    boundary = f"p2d-{uuid4().hex}"
    delimiter = f"--{boundary}".encode("ascii")
    _require(all(delimiter not in frame for frame in frames), "INVALID_SELF_TEST_MULTIPART")
    parts: list[bytes] = []
    for name in _METADATA_FIELDS:
        disposition = f'Content-Disposition: form-data; name="{name}"\r\n'
        header = disposition + "Content-Type: text/plain; charset=UTF-8\r\n\r\n"
        parts.extend((delimiter, b"\r\n", header.encode("ascii"), metadata[name].encode("ascii"), b"\r\n"))
    jpeg_header = b'\r\nContent-Disposition: form-data; name="frames"; filename="frame.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'
    for frame in frames:
        parts.extend((delimiter, jpeg_header, frame, b"\r\n"))
    parts.extend((delimiter, b"--\r\n"))
    _require(sum(map(len, parts)) <= _MAX_REQUEST_BYTES, "SELF_TEST_REQUEST_TOO_LARGE")
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


class BlackBoxClient:
    """Access only the three fixed private endpoints through an existing loopback tunnel."""

    def __init__(self, versions: dict, host: str = "127.0.0.1", port: int = 18870, *, internal_token: str | None = None):
        _require(type(host) is str and host in ("127.0.0.1", "localhost"), "INVALID_SELF_TEST_HOST")
        _require(type(port) is int and 1 <= port <= 65535, "INVALID_SELF_TEST_PORT")
        _require(type(versions) is dict and versions.keys() == set(_VERSION_FIELDS)
                 and all(_identifier(versions[key]) for key in _VERSION_FIELDS), "INVALID_SELF_TEST_VERSIONS")
        token = os.environ.get("FACE_AUTH_SELF_TEST_TOKEN") if internal_token is None else internal_token
        _require(type(token) is str and _TOKEN.fullmatch(token) is not None, "INVALID_SELF_TEST_TOKEN")
        self._port = port
        self._versions = versions.copy()
        self._token = token

    @property
    def secret_tokens(self) -> tuple[str, ...]:
        """Used only by the report validator to reject accidental disclosure."""
        return () if self._token is None else (self._token,)

    def close(self) -> None:
        """Drop the token reference; Python strings cannot be overwritten reliably."""
        self._token = None

    def _request(
        self, path: str, *, authenticated: bool, allowed_statuses: set[int],
        body: bytes | None = None, content_type: str | None = None,
    ) -> tuple[int, bytes, float]:
        _require(self._token is not None, "SELF_TEST_CLIENT_CLOSED")
        start = monotonic()
        client = _LoopbackConnection(self._port)
        watchdog = None
        response = None
        try:
            client.connect()
            # Socket timeouts are per operation. Also bound the whole exchange,
            # including a peer that drips headers or body bytes indefinitely.
            expired = Event()
            watchdog = Timer(_HTTP_TIMEOUT, _expire_exchange, (client.sock, expired))
            watchdog.daemon = True
            watchdog.start()
            client.putrequest(_METHODS[path], path)
            client.putheader("Connection", "close")
            if authenticated:
                client.putheader("X-Face-Internal-Token", self._token)
            if body is not None:
                client.putheader("Content-Type", content_type)
                client.putheader("Content-Length", str(len(body)))
            client.endheaders(body)
            response = client.getresponse()
            _require(response.status in allowed_statuses, "UNEXPECTED_PRIVATE_HTTP_STATUS")
            raw = _read_http_response(response, is_json=authenticated, expired=expired)
            return response.status, raw, (monotonic() - start) * 1000
        except (ContractViolationError, TransportError):
            raise
        except (OSError, http.client.HTTPException, ValueError, RuntimeError):
            pass
        finally:
            if watchdog is not None:
                watchdog.cancel()
            if response is not None:
                response.close()
            client.close()
        raise TransportError("PRIVATE_LOOPBACK_TRANSPORT_FAILED")

    def health_check(self) -> dict[str, str | int]:
        for path, expected in ((_HEALTH, "UP"), (_READY, "READY")):
            _, raw, _ = self._request(path, authenticated=True, allowed_statuses={200})
            _require(strict_json_loads(raw) == {"status": expected}, "INVALID_PRIVATE_PROBE")
            _, raw, _ = self._request(path, authenticated=False, allowed_statuses={401})
            _require(not raw, "INVALID_UNAUTHENTICATED_PROBE")
        return {"health": "UP", "ready": "READY", "unauthenticated_http_status": 401}

    def analyze(
        self, frames: list[bytes] | tuple[bytes, ...], *, purpose: str, expected_action: str,
        request_id: str | None = None, version_mismatch: bool = False,
    ) -> AnalyzeResult:
        _require(type(version_mismatch) is bool, "INVALID_SELF_TEST_METADATA")
        metadata = {
            **self._versions, "requestId": uuid4().hex if request_id is None else request_id,
            "purpose": purpose, "expectedAction": expected_action,
        }
        _check_metadata(metadata)
        if version_mismatch:
            alternate = "p2d-probe-version-mismatch"
            metadata["policyVersion"] = alternate if metadata["policyVersion"] != alternate else f"{alternate}-2"
        body, media_type = _multipart(metadata, frames)
        status, raw, rtt = self._request(
            _ANALYZE, authenticated=True, allowed_statuses=_ANALYZE_STATUSES, body=body, content_type=media_type,
        )
        return validate_analyze_response(status, raw, metadata, len(frames), rtt_ms=rtt)


_RAW_NAMES = frozenset({
    "authorization", "apikey", "authheader", "base64", "binary", "body", "bytes", "challengeid", "cookie",
    "credential", "credentials", "file", "filename", "filepath", "frame", "framebytes", "frames", "header",
    "headers", "host", "hostname", "image", "imagebytes", "images", "imageurl", "jwt", "landmarks", "nonce",
    "password", "path", "payload", "picture", "port", "raw", "response", "secret", "secrets", "template", "token",
    "tokens", "traceid", "url", "userid", "username", "video", "videos",
})
_RAW_NAME_FRAGMENTS = (
    "authorization", "base64", "credential", "embedding", "framebytes", "framedata", "imagebytes", "imagedata",
    "jpeg", "landmark", "password", "rawbody", "rawframe", "rawhttp", "rawimage", "rawpayload", "rawrequest",
    "rawresponse", "rawscore", "rawvideo", "requestid", "secretkey", "token", "traceid", "vector",
)
_SAFE_NAME_OVERRIDES = {"requestidechoed", "requestidechomatched"}
_IMAGE_SIGNATURE = re.compile(
    r"data:\s*image/|\xff\xd8\xff|ff[\s:\-]*d8[\s:\-]*ff|\\xff\\xd8\\xff"
    r"|/9j/|_9j_|ivborw0kggo|r0lgod|uklgr[a-z0-9+/]{6}xrujq",
    re.IGNORECASE,
)


def assert_sanitized_report(obj: object, secret_tokens=()) -> None:
    """Reject raw captures, feature data, credentials and non-JSON report values."""
    tokens = tuple(secret_tokens)
    _require(all(type(token) is str and token for token in tokens), "UNSAFE_SELF_TEST_REPORT")

    def check_text(value: str) -> None:
        _require(not any(token in value for token in tokens) and _IMAGE_SIGNATURE.search(value) is None,
                 "UNSAFE_SELF_TEST_REPORT")

    def visit(value: object, depth: int) -> None:
        _require(depth <= 32, "UNSAFE_SELF_TEST_REPORT")
        if type(value) is dict:
            for key, item in value.items():
                _require(type(key) is str, "UNSAFE_SELF_TEST_REPORT")
                check_text(key)
                canonical = "".join(c for c in unicodedata.normalize("NFKC", key).casefold() if c.isalnum())
                _require(canonical not in _RAW_NAMES and (
                    canonical in _SAFE_NAME_OVERRIDES or not any(word in canonical for word in _RAW_NAME_FRAGMENTS)
                ), "UNSAFE_SELF_TEST_REPORT")
                visit(item, depth + 1)
        elif type(value) in (list, tuple):
            _require(sum(type(item) in (int, float) for item in value) < 16, "UNSAFE_SELF_TEST_REPORT")
            for item in value:
                visit(item, depth + 1)
        elif type(value) is str:
            check_text(value)
        else:
            _require(value is None or type(value) is bool or _finite_number(value), "UNSAFE_SELF_TEST_REPORT")

    visit(obj, 0)


def write_sanitized_report(path: Path | str, obj: object, secret_tokens=()) -> None:
    """Create a UTF-8 report only after validation and serialization succeed."""
    assert_sanitized_report(obj, secret_tokens)
    try:
        serialized = json.dumps(obj, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        payload = serialized.encode("utf-8")
    except (ValueError, TypeError, RecursionError):
        payload = None
    _require(payload is not None, "UNSAFE_SELF_TEST_REPORT")
    try:
        with Path(path).open("xb") as output:
            output.write(payload)
    except (OSError, ValueError, TypeError):
        pass
    else:
        return
    raise ContractViolationError("SELF_TEST_REPORT_WRITE_FAILED")
