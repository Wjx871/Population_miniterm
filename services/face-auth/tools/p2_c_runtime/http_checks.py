"""Exercise the mounted, loopback-only P2-C service with in-memory synthetic inputs."""

import argparse
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import http.client
import json
import os
from pathlib import Path
import re
import socket
import stat
from struct import pack
from time import monotonic, sleep

ANALYZE = "/internal/v1/face/analyze"
HEALTH = "/internal/v1/health"
READY = "/internal/v1/ready"
MAX_FRAME = 204800
MAX_BODY = 3145728
HEADER = "x-face-internal-token"
BOUNDARY = b"P2C-SYNTHETIC-FRAME-20261207"
WRONG_TOKEN = "p2c-intentionally-invalid"
VERSIONS = {
    "modelBundleVersion": "r02-bundle-v1",
    "policyVersion": "r02-policy-v1",
    "preprocessVersion": "r02-bgr112-sface-minifas80-v1",
}


class CheckFailure(RuntimeError):
    """Message is an allowlisted test label or a fixed error code."""


def require(value, label: str) -> None:
    if not value:
        raise CheckFailure(label)


def read_token(path: Path) -> str:
    """Do not accept secrets on a command line or print configuration."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600 and st.st_size <= 4096,
                "TOKEN_FILE_NOT_PRIVATE")
        data = f.read(4097)
    values = [line.partition(b"=")[2] for line in data.splitlines()
              if line.startswith(b"FACE_AUTH_INTERNAL_TOKEN=")]
    require(len(values) == 1 and re.fullmatch(rb"[A-Za-z0-9_-]{32,256}", values[0]) is not None,
            "TOKEN_FILE_FORMAT")
    return values[0].decode("ascii")


def _segment(marker: int, payload: bytes) -> bytes:
    return bytes((0xff, marker)) + pack(">H", len(payload) + 2) + payload


@lru_cache(maxsize=32)
def jpeg(width: int, height: int, pad_to: int | None = None) -> bytes:
    """Encode a uniform grayscale field: zero DC delta and EOB for each block."""
    if not (1 <= width <= 65535 and 1 <= height <= 65535 and width * height <= 1_000_000):
        raise ValueError("SYNTHETIC_SIZE")
    if pad_to is not None and not 0 <= pad_to <= MAX_FRAME + 1:
        raise ValueError("SYNTHETIC_SIZE")
    dqt = _segment(0xdb, b"\0" + bytes([1]) * 64)
    sof = _segment(0xc0, pack(">BHHBBBB", 8, height, width, 1, 1, 0x11, 0))
    counts = b"\x01" + b"\0" * 15
    dht = _segment(0xc4, b"\0" + counts + b"\0" + b"\x10" + counts + b"\0")
    sos = _segment(0xda, b"\x01\x01\0\0\x3f\0")
    bits = 2 * ((width + 7) // 8) * ((height + 7) // 8)
    entropy = bytes(bits // 8) + (bytes([(1 << (8 - bits % 8)) - 1]) if bits % 8 else b"")
    body = dqt + sof + dht + sos + entropy + b"\xff\xd9"
    overhead = 2 + len(body)
    if pad_to is None:
        return b"\xff\xd8" + body
    if pad_to < overhead or 0 < pad_to - overhead < 4:
        raise ValueError("SYNTHETIC_PADDING_SIZE")
    padding = []
    surplus = pad_to - overhead
    while surplus:
        size = min(surplus, 65537)
        if 0 < surplus - size < 4:
            size -= 4 - (surplus - size)
        # Legal COM marker, rather than trailing bytes after EOI.
        padding.append(_segment(0xfe, b"P" * (size - 4)))
        surplus -= size
    return b"\xff\xd8" + b"".join(padding) + body


def metadata(request_id: str) -> dict[str, str]:
    return {"requestId": request_id, "purpose": "LOGIN", "expectedAction": "TURN_LEFT", **VERSIONS}


def multipart(
    fields: Mapping[str, str] | Sequence[tuple[str, str]], frames: Iterable[bytes], *,
    order: str = "first", filename: str | None = "fixture.jpg", media: str = "image/jpeg",
) -> tuple[bytes, str]:
    def part(disposition: bytes, payload: bytes, media: bytes | None) -> bytes:
        return (b"--" + BOUNDARY + b"\r\nContent-Disposition: form-data; " + disposition + b"\r\n"
                + (b"Content-Type: " + media + b"\r\n" if media else b"") + b"\r\n" + payload + b"\r\n")

    text = [part(f'name="{k}"'.encode("ascii"), v.encode("ascii"), None)
            for k, v in (fields.items() if isinstance(fields, Mapping) else fields)]
    disp = b'name="frames"' + (f'; filename="{filename}"'.encode("ascii") if filename is not None else b"")
    pictures = [part(disp, frame, media.encode("ascii")) for frame in frames]
    if order == "first":
        parts = text + pictures
    elif order == "last":
        parts = pictures + text
    elif order == "interleave":
        parts = text[:2] + pictures[:1] + text[2:4] + pictures[1:2] + text[4:] + pictures[2:]
    else:
        raise ValueError("INVALID_FIXTURE_ORDER")
    return b"".join(parts) + b"--" + BOUNDARY + b"--\r\n", f"multipart/form-data; boundary={BOUNDARY.decode()}"


def request(
    token: str | None, method: str, path: str, body: bytes | None = None, content_type: str | None = None,
    *, port: int = 8870, timeout: float = 12, duplicate_token: bool = False,
) -> tuple[int, bytes, float]:
    started = monotonic()
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        client.putrequest(method, path)
        if token is not None:
            client.putheader(HEADER, token)
            if duplicate_token:
                client.putheader(HEADER, token)
        if content_type is not None:
            client.putheader("Content-Type", content_type)
        if body is not None:
            client.putheader("Content-Length", str(len(body)))
        client.endheaders(body)
        response = client.getresponse()
        payload = response.read(8193)
        require(len(payload) <= 8192, "RESPONSE_TOO_LARGE")
        return response.status, payload, (monotonic() - started) * 1000
    finally:
        client.close()


def reject(
    response: tuple[int, bytes, float], status: int, code: str, request_id: str | None, *, label: str
) -> str | None:
    result, raw, _ = response
    try:
        doc = json.loads(raw)
    except ValueError:
        raise CheckFailure(label) from None
    require(result == status and isinstance(doc, dict)
            and set(doc).issubset({"status", "errorCode", "requestId"})
            and doc.get("status") == "REJECT" and doc.get("errorCode") == code, label)
    actual = doc.get("requestId")
    if request_id is not None:
        require(actual == request_id, label)
    return actual


def server_reject(response: tuple[int, bytes, float], label: str) -> None:
    actual = reject(response, 503, "SERVICE_NOT_READY", None, label=label)
    require(isinstance(actual, str) and re.fullmatch(r"srv-[0-9a-f]{32}", actual) is not None, label)


def open_upload(port: int, token: str, body: bytes, content_type: str, *, complete: bool = False) -> socket.socket:
    conn = socket.create_connection(("127.0.0.1", port), timeout=8)
    try:
        head = (f"POST {ANALYZE} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                f"{HEADER}: {token}\r\nContent-Length: {len(body)}\r\n"
                f"Content-Type: {content_type}\r\nConnection: close\r\n\r\n").encode("ascii")
        conn.sendall(head + (body if complete else body[:64]))
        return conn
    except BaseException:
        conn.close()
        raise


def require_two_lanes(port: int, token: str, prefix: str) -> None:
    def one(n: int) -> None:
        fields = metadata(f"{prefix}-{n}")
        body, ctype = multipart(fields, [jpeg(320, 240)] * 3)
        reject(request(token, "POST", ANALYZE, body, ctype, port=port), 422, "NO_FACE",
               fields["requestId"], label=prefix)

    with ThreadPoolExecutor(max_workers=2) as executor:
        list(executor.map(one, range(2)))


def check_overload(port: int, token: str) -> dict:
    body, ctype = multipart(metadata("p2c-held-upload"), [jpeg(320, 240)] * 3)
    conns = []
    try:
        # Keep two admitted uploads incomplete; no native-worker slowdown needed.
        for _ in range(2):
            conns.append(open_upload(port, token, body, ctype))
        end = monotonic() + 5
        while True:
            response = request(token, "POST", ANALYZE, body, ctype, port=port)
            if response[0] == 503:
                server_reject(response, "OVERLOAD_EXPECTED")
                break
            require(monotonic() < end, "OVERLOAD_NOT_OBSERVED")
            sleep(0.025)
        for conn in conns:
            conn.sendall(body[64:])
        for conn in conns:
            result = http.client.HTTPResponse(conn)
            with result:
                result.begin()
                reject((result.status, result.read(8193), 0), 422, "NO_FACE", "p2c-held-upload",
                       label="OVERLOAD_HELD_REQUEST")
    finally:
        for conn in conns:
            conn.close()
    require_two_lanes(port, token, "p2c-overload-recovery")
    return {"capacity": 2, "excessStatus": 503, "serverTraceId": True, "recoveredAtConcurrency": 2}


def checks(port: int, token: str, results: dict) -> None:
    for path, label in ((HEALTH, "health"), (READY, "ready"), (ANALYZE, "analyze")):
        method = "POST" if path == ANALYZE else "GET"
        for label2, auth, dup in (("missing", None, False), ("wrong", WRONG_TOKEN, False),
                                  ("duplicate", token, True)):
            status, _, _ = request(auth, method, path, port=port, duplicate_token=dup)
            require(status == 401, f"{label}.{label2}")
            results[f"{label}.{label2}"] = status
    for path, label, status_value in ((HEALTH, "health", "UP"), (READY, "ready", "READY")):
        status, data, _ = request(token, "GET", path, port=port)
        require(status == 200 and json.loads(data) == {"status": status_value}, label)
        results[label] = status
    for path in ("/docs", "/redoc", "/openapi.json"):
        status, _, _ = request(token, "GET", path, port=port)
        require(status == 404, "DOC_ENDPOINT_NOT_DISABLED")
        results[path] = status

    frame = jpeg(320, 240)

    def case(label, status, code, *, frames=None, fields=None, order="first",
             filename="fixture.jpg", media="image/jpeg", tail=0, echo=True):
        ident = "p2c-" + label
        if fields is None:
            fields = metadata(ident)
        content, typ = multipart(fields, frames if frames is not None else [frame] * 3,
                                 order=order, filename=filename, media=media)
        value = request(token, "POST", ANALYZE, content + b"P" * tail, typ, port=port)
        reject(value, status, code, ident if echo else None, label=label)
        results[label] = {"status": status, "errorCode": code, "echo": echo}

    for n in range(3, 9):
        case(f"frames-{n}", 422, "NO_FACE", frames=[frame] * n)
    case("fields-last", 422, "NO_FACE", order="last")
    case("fields-interleaved", 422, "NO_FACE", order="interleave")
    case("frames-2", 400, "INVALID_REQUEST", frames=[frame] * 2)
    case("frames-9", 400, "INVALID_REQUEST", frames=[frame] * 9)
    for label, name in (("missing-metadata", "expectedAction"), ("duplicate-metadata", "purpose"),
                        ("unknown-metadata", "syntheticUnknown")):
        fields = list(metadata("p2c-" + label).items())
        fields = [kv for kv in fields if kv[0] != name] if label.startswith("missing") else fields + [(name, "LOGIN")]
        case(label, 400, "INVALID_REQUEST", fields=fields)
    case("missing-filename", 400, "INVALID_REQUEST", filename=None)
    case("non-jpeg-mime", 400, "INVALID_REQUEST", media="image/png")
    case("frame-at-cap", 422, "NO_FACE", frames=[jpeg(320, 240, MAX_FRAME), frame, frame])
    case("frame-over-cap", 413, "PAYLOAD_TOO_LARGE", frames=[jpeg(320, 240, MAX_FRAME + 1), frame, frame])
    # No compliant multipart with only up to eight 200 KiB frames is 3 MiB.
    # A long epilogue exercises the aggregate body gate rather than part caps.
    body, _ = multipart(metadata("p2c-body-over-cap"), [frame] * 3)
    case("body-over-cap", 413, "PAYLOAD_TOO_LARGE", tail=MAX_BODY + 1 - len(body))
    case("jpeg-640x480", 422, "NO_FACE", frames=[jpeg(640, 480)] * 3)
    for w, h in ((641, 480), (640, 481)):
        case(f"jpeg-{w}x{h}", 400, "INVALID_REQUEST", frames=[jpeg(w, h), frame, frame])
    case("jpeg-damaged", 400, "INVALID_REQUEST", frames=[frame[:-2], frame, frame])
    case("non-jpeg-bytes", 400, "INVALID_REQUEST", frames=[b"synthetic non-jpeg", frame, frame])
    for key in VERSIONS:
        label = "version-" + key
        fields = {**metadata("p2c-" + label), key: "fixture-version-mismatch"}
        case(label, 409, "VERSION_MISMATCH", fields=fields)
    results["overload"] = check_overload(port, token)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8870)
    parser.add_argument("--token-file", type=Path, required=True)
    args = parser.parse_args()
    results = {}
    try:
        checks(args.port, read_token(args.token_file), results)
        output = {"status": "PASS", "checks": results}
        rc = 0
    except CheckFailure as exc:
        output = {"status": "FAIL", "checks": results, "error": str(exc)}
        rc = 1
    except Exception as exc:
        output = {"status": "FAIL", "checks": results, "error": type(exc).__name__}
        rc = 1
    print(json.dumps(output, sort_keys=True))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
