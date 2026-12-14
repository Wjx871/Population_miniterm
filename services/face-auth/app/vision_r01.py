"""CPU-only visual gates and SFace preprocessing. This module has no PAD gate."""

from dataclasses import dataclass
from math import atan2, ceil, degrees, floor, hypot, isfinite
from pathlib import Path
from threading import Lock
from typing import Protocol, Sequence

import cv2
import numpy as np

from .errors import FaceAnalyzeError

PREPROCESS_VERSION = "r01-bgr112-sface-native-v1"
_SFACE_SIZE = (112, 112)
# YuNet's landmark order (subject's right eye, left eye, nose, right mouth, left mouth).
_SFACE_REFERENCE = np.array(
    [(38.2946, 51.6963), (73.5318, 51.5014), (56.0252, 71.7366),
     (41.5493, 92.3655), (70.7299, 92.2041)],
    dtype=np.float32,
)
Point = tuple[float, float]
Embedding = tuple[float, ...]


@dataclass(frozen=True, slots=True)
class DetectedFace:
    bbox: tuple[float, float, float, float]  # x, y, width, height in input pixels
    score: float
    landmarks_5pt: tuple[Point, Point, Point, Point, Point]


@dataclass(frozen=True, slots=True)
class FrameQualityMetrics:
    blur_var: float
    brightness: float
    face_ratio: float
    out_of_bounds: bool
    coarse_yaw_ratio: float
    coarse_roll_deg: float
    frontal_score: float


@dataclass(frozen=True, slots=True)
class R01FrameAnalysis:
    frame_index: int
    face: DetectedFace | None = None
    metrics: FrameQualityMetrics | None = None
    error_code: str | None = None


@dataclass(frozen=True, slots=True)
class R01SequenceResult:
    selected_frame_index: int
    embedding: Embedding
    frames: tuple[R01FrameAnalysis, ...]


@dataclass(frozen=True, slots=True)
class QualityPolicy:
    """Illustrative R01 defaults; PoC-01 must calibrate and version these limits."""

    min_detection_score: float = 0.85
    min_face_side_px: int = 48
    min_face_ratio: float = 0.025
    min_blur_var: float = 60.0
    min_brightness: float = 45.0
    max_brightness: float = 210.0
    max_clipped_fraction: float = 0.10


class Detector(Protocol):
    def detect(self, frame: np.ndarray) -> Sequence[DetectedFace]: ...


class Recognizer(Protocol):
    def embed(self, aligned_face: np.ndarray) -> np.ndarray | list[float] | Embedding: ...


class YuNetDetector:
    """Native OpenCV DNN on CPU. Input is the decoded BGR uint8 image."""

    def __init__(self, path: Path):
        self._engine = cv2.FaceDetectorYN.create(
            str(path), "", (320, 320), 0.60, 0.30, 5000,
            cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU,
        )
        self._lock = Lock()

    def detect(self, frame: np.ndarray) -> list[DetectedFace]:
        height, width = frame.shape[:2]
        # setInputSize and detect mutate one shared engine; keep the pair atomic.
        with self._lock:
            self._engine.setInputSize((width, height))
            _, hits = self._engine.detect(frame)
            if hits is None:
                return []
            rows = np.asarray(hits)
            if rows.ndim != 2 or rows.shape[1] != 15 or not np.isfinite(rows).all():
                raise FaceAnalyzeError("INTERNAL_ERROR")
            return [
                DetectedFace(
                    tuple(float(x) for x in row[:4]),
                    float(row[14]),
                    tuple((float(row[i]), float(row[i + 1])) for i in range(4, 14, 2)),
                )
                for row in rows
            ]


class SFaceRecognizer:
    """Native OpenCV DNN; the caller supplies a BGR uint8 112 × 112 face.

    FaceRecognizerSF.feature changes BGR to RGB, creates a float32 blob without
    extra crop, and uses scale 1 and zero mean. Output remains raw until the
    pipeline checks model output and performs L2 normalization.
    """

    def __init__(self, path: Path):
        self._engine = cv2.FaceRecognizerSF.create(
            str(path), "", cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU,
        )
        self._lock = Lock()

    def embed(self, aligned_face: np.ndarray) -> np.ndarray:
        if aligned_face.shape != (112, 112, 3) or aligned_face.dtype != np.uint8:
            raise FaceAnalyzeError("INTERNAL_ERROR")
        with self._lock:
            raw = np.asarray(self._engine.feature(aligned_face))
            # Only canonical native outputs qualify; do not flatten arbitrary shapes.
            if raw.shape == (1, 128):
                raw = raw[0]
            return raw.copy()


def _points(landmarks_5pt: Sequence[Point]) -> np.ndarray:
    points = np.asarray(landmarks_5pt, dtype=np.float64)
    if points.shape != (5, 2) or not np.isfinite(points).all():
        raise FaceAnalyzeError("LOW_QUALITY")
    return points


def estimate_coarse_pose(landmarks_5pt: Sequence[Point]) -> tuple[float, float]:
    """Estimate signed normalized nose offset and eye-line roll, not 3D pose/PAD."""
    p = _points(landmarks_5pt)
    axis = p[1] - p[0]
    eye_distance = hypot(*axis)
    if eye_distance < 1.0:
        raise FaceAnalyzeError("LOW_QUALITY")
    nose_offset = p[2] - (p[0] + p[1]) / 2
    yaw = float(np.dot(nose_offset, axis / eye_distance) / eye_distance)
    roll = degrees(atan2(axis[1], axis[0]))
    return yaw, roll


def align_face_5pt(frame: np.ndarray, landmarks_5pt: Sequence[Point]) -> np.ndarray:
    points = _points(landmarks_5pt)
    if np.linalg.matrix_rank(points - points.mean(axis=0)) < 2:
        raise FaceAnalyzeError("LOW_QUALITY")
    transform, inliers = cv2.estimateAffinePartial2D(
        points.astype(np.float32), _SFACE_REFERENCE, method=cv2.LMEDS,
    )
    if (
        transform is None
        or not np.isfinite(transform).all()
        or np.linalg.det(transform[:, :2]) <= 1e-8
        or inliers is None
        or np.count_nonzero(inliers) < 3
    ):
        raise FaceAnalyzeError("LOW_QUALITY")
    return cv2.warpAffine(
        frame, transform, _SFACE_SIZE, flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0),
    )


def _embedding_coordinates(raw: object) -> tuple[Embedding, float]:
    if isinstance(raw, np.ndarray):
        if raw.shape != (128,) or raw.dtype.kind != "f":
            raise FaceAnalyzeError("INTERNAL_ERROR")
    elif not isinstance(raw, (list, tuple)) or len(raw) != 128:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    if any(not isinstance(value, (float, np.floating)) for value in raw):
        raise FaceAnalyzeError("INTERNAL_ERROR")
    coordinates = tuple(float(value) for value in raw)
    if not all(isfinite(value) for value in coordinates):
        raise FaceAnalyzeError("INTERNAL_ERROR")
    norm = hypot(*coordinates)
    if not isfinite(norm) or norm <= 1e-6:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    return coordinates, norm


def validate_embedding(raw: object) -> Embedding:
    """Validate a unit vector at the protocol boundary without repairing it."""
    coordinates, norm = _embedding_coordinates(raw)
    if not 0.999 <= norm <= 1.001:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    return coordinates


def normalize_model_embedding(raw: object) -> Embedding:
    """Check an unnormalized SFace output, normalize it, then validate the result."""
    coordinates, norm = _embedding_coordinates(raw)
    return validate_embedding(tuple(value / norm for value in coordinates))


def _frame_metrics(
    frame: np.ndarray, face: DetectedFace, policy: QualityPolicy,
) -> FrameQualityMetrics:
    height, width = frame.shape[:2]
    x, y, bw, bh = face.bbox
    if not all(isfinite(v) for v in (x, y, bw, bh, face.score)):
        raise FaceAnalyzeError("INTERNAL_ERROR")
    if bw <= 0 or bh <= 0 or not 0.0 <= face.score <= 1.0:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    right, bottom = x + bw, y + bh
    left_i, top_i = max(0, floor(x)), max(0, floor(y))
    right_i, bottom_i = min(width, ceil(right)), min(height, ceil(bottom))
    if left_i >= right_i or top_i >= bottom_i:
        raise FaceAnalyzeError("LOW_QUALITY")
    crop = frame[top_i:bottom_i, left_i:right_i]
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    points = _points(face.landmarks_5pt)
    clipped_width = min(float(width), right) - max(0.0, x)
    clipped_height = min(float(height), bottom) - max(0.0, y)
    visible_area = clipped_width * clipped_height
    out_of_bounds = bool(
        1.0 - visible_area / (bw * bh) > policy.max_clipped_fraction
        or (points < 0).any()
        or (points[:, 0] >= width).any()
        or (points[:, 1] >= height).any()
    )
    yaw, roll = estimate_coarse_pose(points)
    return FrameQualityMetrics(
        blur_var=float(cv2.Laplacian(gray, cv2.CV_64F).var()),
        brightness=float(gray.mean()),
        face_ratio=visible_area / (width * height),
        out_of_bounds=out_of_bounds,
        coarse_yaw_ratio=yaw,
        coarse_roll_deg=roll,
        frontal_score=1.0 / (1.0 + 2.0 * abs(yaw) + abs(roll) / 30.0),
    )


def select_best_frontal_frame(frames: Sequence[R01FrameAnalysis]) -> R01FrameAnalysis:
    """Rank eligible candidates by frontality, sharpness, score, earliest index."""
    candidates = [
        frame for frame in frames
        if frame.error_code is None and frame.face is not None and frame.metrics is not None
    ]
    if not candidates:
        raise FaceAnalyzeError(
            "LOW_QUALITY" if any(frame.error_code == "LOW_QUALITY" for frame in frames)
            else "NO_FACE",
        )
    return max(
        candidates,
        key=lambda frame: (
            frame.metrics.frontal_score, frame.metrics.blur_var,
            frame.face.score, -frame.frame_index,
        ),
    )


def analyze_frame_quality(
    detector: Detector, i: int, frame: np.ndarray, policy: QualityPolicy,
) -> R01FrameAnalysis:
    """Detect and evaluate basic quality without ruling out a turned pose."""
    detections = detector.detect(frame)
    if len(detections) != 1:
        return R01FrameAnalysis(i, error_code="MULTI_FACE" if detections else "NO_FACE")
    face = detections[0]
    try:
        metrics = _frame_metrics(frame, face, policy)
    except FaceAnalyzeError as error:
        if error.code != "LOW_QUALITY":
            raise
        return R01FrameAnalysis(i, face, error_code=error.code)
    passed = (
        face.score >= policy.min_detection_score
        and min(face.bbox[2:]) >= policy.min_face_side_px
        and metrics.face_ratio >= policy.min_face_ratio
        and metrics.blur_var >= policy.min_blur_var
        and policy.min_brightness <= metrics.brightness <= policy.max_brightness
        and not metrics.out_of_bounds
    )
    return R01FrameAnalysis(i, face, metrics, None if passed else "LOW_QUALITY")


class R01Vision:
    def __init__(
        self, detector: Detector, recognizer: Recognizer, quality: QualityPolicy = QualityPolicy(),
    ):
        self._detector = detector
        self._recognizer = recognizer
        self._quality = quality

    def analyze(self, frames: Sequence[np.ndarray]) -> R01SequenceResult:
        analyzed = tuple(
            analyze_frame_quality(self._detector, i, frame, self._quality)
            for i, frame in enumerate(frames)
        )
        # Never select a different frame to hide a second face in this sequence.
        if any(frame.error_code == "MULTI_FACE" for frame in analyzed):
            raise FaceAnalyzeError("MULTI_FACE")
        best = select_best_frontal_frame(analyzed)
        assert best.face is not None
        aligned = align_face_5pt(frames[best.frame_index], best.face.landmarks_5pt)
        embedding = normalize_model_embedding(self._recognizer.embed(aligned))
        return R01SequenceResult(best.frame_index, embedding, analyzed)
