"""Parse the private multipart contract from bounded ASGI body chunks."""

from collections.abc import AsyncIterable
from dataclasses import dataclass
import logging
import re

from python_multipart import MultipartParser
from python_multipart.exceptions import MultipartParseError

from .config import FaceAuthConfig
from .errors import FaceAnalyzeError, valid_identifier


_TEXT_FIELDS = frozenset(
    {"requestId", "purpose", "expectedAction", "policyVersion", "modelBundleVersion", "preprocessVersion"}
)
_PURPOSES = frozenset({"ENROLL", "UPDATE", "LOGIN"})
_ACTIONS = frozenset({"TURN_LEFT", "TURN_RIGHT"})
_MAX_HEADER_BYTES = 1024
_MAX_TEXT_BYTES = 64
_BOUNDARY = re.compile(rb"[A-Za-z0-9'()+_,./:=? -]{1,70}")
# A parameter is either an RFC token or a quoted string. Parse every
# parameter so duplicate name, filename and boundary cannot be collapsed.
_PARAMETER = re.compile(
    rb""";[ \t]*([-!#$%&'*+.^_`|~0-9A-Za-z]+)[ \t]*=[ \t]*"""
    rb"""(?:"((?:[^"\\\x00-\x1f\x7f]|\\[^\x00-\x1f\x7f])*)"|([-!#$%&'*+.^_`|~0-9A-Za-z]+))[ \t]*"""
)
_QUIET_LOGGER = logging.Logger("face_auth.multipart.internal")
_QUIET_LOGGER.addHandler(logging.NullHandler())


@dataclass(frozen=True, slots=True)
class ParsedMultipart:
    metadata: dict[str, str]
    frames: tuple[bytes, ...]


def _header_options(raw: bytes) -> tuple[bytes, dict[bytes, bytes]]:
    """Read header value without guessing at malformed or duplicate options."""
    kind, sep, remainder = raw.partition(b";")
    options: dict[bytes, bytes] = {}
    if sep:
        pending = sep + remainder
        offset = 0
        while offset < len(pending):
            match = _PARAMETER.match(pending, offset)
            if match is None:
                raise ValueError
            key = match[1].lower()
            if key in options:
                raise ValueError
            options[key] = re.sub(rb"\\(.)", rb"\1", match[2]) if match[2] is not None else match[3]
            offset = match.end()
    return kind.strip(b" \t").lower(), options


def _read_boundary(content_type: str) -> bytes:
    if len(content_type) > _MAX_HEADER_BYTES:
        raise ValueError
    kind, options = _header_options(content_type.encode("ascii"))
    boundary = options.get(b"boundary", b"")
    if (
        kind != b"multipart/form-data"
        or options.keys() != {b"boundary"}
        or _BOUNDARY.fullmatch(boundary) is None
        or boundary.endswith(b" ")
    ):
        raise ValueError
    return boundary


async def parse_multipart(
    content_type: str, chunks: AsyncIterable[bytes], config: FaceAuthConfig
) -> ParsedMultipart:
    """Do not create UploadFile/File objects or consult Content-Length."""
    metadata: dict[str, str] = {}
    frames: list[bytes] = []
    part_name: str | None = None
    ended = False
    headers: dict[bytes, bytes] = {}
    header_name = bytearray()
    header_value = bytearray()
    body = bytearray()

    def reject(code: str = "INVALID_REQUEST") -> None:
        raise FaceAnalyzeError(code, metadata.get("requestId"))

    def part_begin() -> None:
        nonlocal part_name
        part_name = None
        headers.clear()
        header_name.clear()
        header_value.clear()
        body.clear()

    def header_field(data: bytes, start: int, end: int) -> None:
        if len(header_name) + end - start > _MAX_HEADER_BYTES:
            reject()
        header_name.extend(data[start:end])

    def header_bytes(data: bytes, start: int, end: int) -> None:
        if len(header_name) + len(header_value) + end - start > _MAX_HEADER_BYTES:
            reject()
        header_value.extend(data[start:end])

    def header_end() -> None:
        key = bytes(header_name).lower()
        if key not in {b"content-disposition", b"content-type"} or key in headers:
            reject()
        headers[key] = bytes(header_value)
        header_name.clear()
        header_value.clear()

    def headers_finished() -> None:
        nonlocal part_name
        kind, options = _header_options(headers.get(b"content-disposition", b""))
        if kind != b"form-data" or not options.keys() <= {b"name", b"filename"}:
            reject()
        name = options.get(b"name", b"").decode("ascii")
        has_filename = b"filename" in options
        media_type = headers.get(b"content-type", b"").strip(b" \t").lower()
        if name == "frames":
            if not has_filename or media_type != b"image/jpeg" or len(frames) >= config.max_frames:
                reject()
        elif name in _TEXT_FIELDS:
            if name in metadata:
                # Do not echo an ambiguous request ID.
                if name == "requestId":
                    metadata.pop(name)
                reject()
            if has_filename:
                reject()
            if media_type:
                text_kind, text_params = _header_options(media_type)
                if text_kind != b"text/plain" or text_params not in ({}, {b"charset": b"utf-8"}):
                    reject()
        else:
            reject()
        part_name = name

    def part_data(data: bytes, start: int, end: int) -> None:
        is_frame = part_name == "frames"
        limit = config.max_frame_bytes if is_frame else _MAX_TEXT_BYTES
        if len(body) + end - start > limit:
            reject("PAYLOAD_TOO_LARGE" if is_frame else "INVALID_REQUEST")
        body.extend(data[start:end])

    def part_end() -> None:
        if part_name == "frames":
            if not body:
                reject()
            frames.append(bytes(body))
        else:
            if part_name is None:
                reject()
                return
            value = body.decode("utf-8")
            if part_name == "purpose":
                allowed = value in _PURPOSES
            elif part_name == "expectedAction":
                allowed = value in _ACTIONS
            else:
                allowed = valid_identifier(value)
            if not allowed:
                reject()
            metadata[part_name] = value

    def end_message() -> None:
        nonlocal ended
        ended = True

    callbacks = {
        "on_part_begin": part_begin,
        "on_header_field": header_field,
        "on_header_value": header_bytes,
        "on_header_end": header_end,
        "on_headers_finished": headers_finished,
        "on_part_data": part_data,
        "on_part_end": part_end,
        "on_end": end_message,
    }
    try:
        parser = MultipartParser(
            _read_boundary(content_type), callbacks, max_header_count=2, max_header_size=_MAX_HEADER_BYTES
        )
        # A third-party syntax diagnostic can include raw input byte values.
        parser.logger = _QUIET_LOGGER
        total = 0
        async for chunk in chunks:
            total += len(chunk)
            if total > config.max_request_bytes:
                reject("PAYLOAD_TOO_LARGE")
            if chunk:
                parser.write(chunk)
        parser.finalize()
    except FaceAnalyzeError:
        raise
    except (MultipartParseError, ValueError):
        # Keep protocol errors intentionally uninformative.
        raise FaceAnalyzeError("INVALID_REQUEST", metadata.get("requestId")) from None
    if not ended or metadata.keys() != _TEXT_FIELDS or len(frames) < config.min_frames:
        reject()
    return ParsedMultipart(metadata, tuple(frames))
