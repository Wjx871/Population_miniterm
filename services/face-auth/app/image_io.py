"""Validate JPEG structure and dimensions before invoking the native decoder."""

import cv2
import numpy as np

from .config import FaceAuthConfig
from .errors import FaceAnalyzeError


_SOF_MARKERS = frozenset({0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF})
_SUPPORTED_SOF = frozenset({0xC0, 0xC1, 0xC2})


def _probe_jpeg_dimensions(raw: bytes, config: FaceAuthConfig) -> tuple[int, int]:
    """Walk marker segments, including progressive scan boundaries, without decoding."""
    pos = 2
    dimensions: tuple[int, int] | None = None
    saw_scan = False
    in_scan = False
    while pos < len(raw):
        if in_scan:
            pos = raw.find(b"\xff", pos)
            if pos < 0:
                break
        elif raw[pos] != 0xFF:
            break
        while pos < len(raw) and raw[pos] == 0xFF:
            pos += 1
        if pos == len(raw):
            break
        marker = raw[pos]
        pos += 1

        if in_scan and (marker == 0 or 0xD0 <= marker <= 0xD7):
            # Entropy data can contain a stuffed FF byte or one of eight
            # restart markers; neither ends a scan.
            continue
        in_scan = False
        if marker == 0xD9:
            if saw_scan and dimensions is not None and pos == len(raw):
                return dimensions
            break
        if marker in (0, 0x01, 0xD8, 0xDC, 0xDE, 0xDF) or 0xD0 <= marker <= 0xD7:
            # Reject unexpected standalone markers, DNL (height can be
            # supplied after SOF), and hierarchical JPEG dimensions.
            break
        if pos + 2 > len(raw):
            break
        size = int.from_bytes(raw[pos:pos + 2], "big")
        segment_end = pos + size
        if size < 2 or segment_end > len(raw):
            break
        if marker in _SOF_MARKERS:
            if marker not in _SUPPORTED_SOF or dimensions is not None or size < 8:
                break
            precision, components = raw[pos + 2], raw[pos + 7]
            height = int.from_bytes(raw[pos + 3:pos + 5], "big")
            width = int.from_bytes(raw[pos + 5:pos + 7], "big")
            if (
                precision != 8
                or components not in (1, 3, 4)
                or size != 8 + 3 * components
                or not 1 <= width <= config.max_width
                or not 1 <= height <= config.max_height
            ):
                break
            dimensions = (width, height)
        elif marker == 0xDA:
            if dimensions is None or size < 6:
                break
            saw_scan = in_scan = True
        pos = segment_end
    raise FaceAnalyzeError("INVALID_REQUEST")


def decode_jpeg(raw: bytes, config: FaceAuthConfig) -> np.ndarray:
    """Return a three-channel BGR frame; no file reads or writes are involved."""
    if len(raw) > config.max_frame_bytes:
        raise FaceAnalyzeError("PAYLOAD_TOO_LARGE")
    if not raw.startswith(b"\xff\xd8\xff"):
        raise FaceAnalyzeError("INVALID_REQUEST")
    width, height = _probe_jpeg_dimensions(raw, config)
    try:
        # Match the SOF pixel layout, rather than allowing EXIF metadata to
        # rotate the image and implicitly alter the input coordinate system.
        frame = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    except cv2.error:
        raise FaceAnalyzeError("INVALID_REQUEST") from None
    if frame is None or frame.dtype != np.uint8 or frame.shape != (height, width, 3):
        raise FaceAnalyzeError("INVALID_REQUEST")
    return frame
