"""Error codes and JSON shapes shared with the R00 private protocol."""

import re
from types import MappingProxyType


ERROR_HTTP_STATUS = MappingProxyType({
    "NO_FACE": 422,
    "MULTI_FACE": 422,
    "LOW_QUALITY": 422,
    "LIVENESS_FAILED": 422,
    "INVALID_REQUEST": 400,
    "PAYLOAD_TOO_LARGE": 413,
    "VERSION_MISMATCH": 409,
    "SERVICE_NOT_READY": 503,
    "INTERNAL_ERROR": 500,
})
OPTIONAL_REQUEST_ID = frozenset({"INVALID_REQUEST", "PAYLOAD_TOO_LARGE"})
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")


def valid_identifier(value: object) -> bool:
    return isinstance(value, str) and _IDENTIFIER.fullmatch(value) is not None


LIVENESS_STAGES = frozenset({
    "REVERSE_TURN", "ACTION_NOT_COMPLETED", "EMBEDDING_CONTINUITY_FAILED",
    "GEOMETRY_CONTINUITY_FAILED", "PASSIVE_PAD_FAILED",
})


class FaceAnalyzeError(Exception):
    def __init__(self, code: str, request_id: str | None = None, *,
                 internal_reason: str | None = None, eligible_count: int | None = None) -> None:
        if code not in ERROR_HTTP_STATUS:
            raise ValueError("Unknown face error code")
        super().__init__(code)
        self.code = code
        self.request_id = request_id
        self.internal_reason = internal_reason if internal_reason in LIVENESS_STAGES else None
        self.eligible_count = eligible_count


def build_reject_body(error_code: str, request_id: str | None = None) -> dict[str, str]:
    if error_code not in ERROR_HTTP_STATUS:
        raise ValueError("Unknown face error code")
    body = {"status": "REJECT", "errorCode": error_code}
    if valid_identifier(request_id):
        body["requestId"] = request_id
    elif request_id is not None or error_code not in OPTIONAL_REQUEST_ID:
        raise ValueError("Invalid or missing request identifier")
    return body
