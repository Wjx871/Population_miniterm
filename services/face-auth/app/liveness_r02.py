"""R02 action, identity continuity, and passive presentation checks."""

from __future__ import annotations

from dataclasses import dataclass
from math import fsum, hypot, isfinite
from typing import TYPE_CHECKING, Sequence

from .errors import FaceAnalyzeError
from .vision_r01 import (
    DetectedFace,
    Detector,
    Embedding,
    FrameQualityMetrics,
    QualityPolicy,
    R01FrameAnalysis,
    Recognizer,
    align_face_5pt,
    analyze_frame_quality,
    normalize_model_embedding,
    select_best_frontal_frame,
    validate_embedding,
)

if TYPE_CHECKING:
    import numpy as np

    from .pad_r02 import PassiveLivenessEvaluator


PREPROCESS_VERSION = "r02-bgr112-sface-minifas80-v1"
LIVENESS_POLICY_VERSION = "r02-policy-v1"


@dataclass(frozen=True, slots=True)
class LivenessPolicy:
    """Candidate thresholds; only synthetic input has been verified.

    Positive yaw means nose offset toward the subject's left eye along the
    YuNet eye axis (image right in a non-mirrored frontal view). The physical
    TURN_LEFT mapping of +1 is a hypothesis pending real-camera calibration.
    """

    version: str = LIVENESS_POLICY_VERSION
    yaw_sign_for_turn_left: int = 1
    frontal_max_abs_yaw: float = 0.12
    max_abs_roll: float = 15.0
    min_yaw_delta: float = 0.13
    min_action_abs_yaw: float = 0.20
    max_action_abs_roll: float = 22.0
    reverse_max_abs_yaw: float = 0.17
    continuity_min_cosine: float = 0.45
    max_center_shift: float = 0.55
    max_scale_ratio: float = 1.60

    def __post_init__(self) -> None:
        if type(self.yaw_sign_for_turn_left) is not int or self.yaw_sign_for_turn_left not in (-1, 1):
            raise ValueError("yaw_sign_for_turn_left must be -1 or +1")
        if not (
            0 <= self.frontal_max_abs_yaw < self.min_action_abs_yaw < float("inf")
            and 0 <= self.max_abs_roll <= self.max_action_abs_roll <= 90
            and 0 < self.min_yaw_delta < float("inf")
            and self.frontal_max_abs_yaw <= self.reverse_max_abs_yaw < float("inf")
            and 0 <= self.continuity_min_cosine <= 1
            and 0 < self.max_center_shift < float("inf")
            and 1 <= self.max_scale_ratio < float("inf")
        ):
            raise ValueError("Invalid R02 liveness policy thresholds")


@dataclass(frozen=True, slots=True)
class R02SequenceResult:
    selected_frame_index: int
    embedding: Embedding
    eligible_count: int


def _is_frontal(metrics: FrameQualityMetrics, policy: LivenessPolicy) -> bool:
    return (
        abs(metrics.coarse_yaw_ratio) <= policy.frontal_max_abs_yaw
        and abs(metrics.coarse_roll_deg) <= policy.max_abs_roll
    )


def _verify_action(
    eligible: Sequence[R01FrameAnalysis], direction: int, policy: LivenessPolicy,
) -> list[R01FrameAnalysis]:
    metrics = [_quality_metrics(frame) for frame in eligible]
    yaws = [direction * item.coarse_yaw_ratio for item in metrics]
    frontal_indices = [i for i, item in enumerate(metrics) if _is_frontal(item, policy)]
    for baseline in frontal_indices:
        for returned in frontal_indices:
            if returned <= baseline + 1:
                continue
            for peak in range(baseline + 1, returned):
                if (
                    yaws[peak] >= policy.min_action_abs_yaw
                    and yaws[peak] - yaws[baseline] >= policy.min_yaw_delta
                    and abs(metrics[peak].coarse_roll_deg) <= policy.max_action_abs_roll
                ):
                    return [eligible[i] for i in frontal_indices]
    raise FaceAnalyzeError("LIVENESS_FAILED", internal_reason="ACTION_NOT_COMPLETED", eligible_count=len(eligible))


def _quality_metrics(analysis: R01FrameAnalysis) -> FrameQualityMetrics:
    if analysis.metrics is None:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    return analysis.metrics


def _face(analysis: R01FrameAnalysis) -> DetectedFace:
    if analysis.face is None:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    return analysis.face


def _cosine(a: Embedding, b: Embedding) -> float:
    # Every vector is already checked and normalized before reaching this point.
    value = fsum(x * y for x, y in zip(a, b, strict=True))
    if not isfinite(value):
        raise FaceAnalyzeError("INTERNAL_ERROR")
    return min(1.0, max(-1.0, value))


def _stable_geometry(a: DetectedFace, b: DetectedFace, policy: LivenessPolicy) -> bool:
    ax, ay, aw, ah = a.bbox
    bx, by, bw, bh = b.bbox
    shift = hypot((ax + aw / 2) - (bx + bw / 2), (ay + ah / 2) - (by + bh / 2))
    smaller_side = min(aw, ah, bw, bh)
    return (
        shift <= policy.max_center_shift * smaller_side
        and max(aw / bw, bw / aw, ah / bh, bh / ah) <= policy.max_scale_ratio
    )


class R02FacePipeline:
    def __init__(
        self,
        detector: Detector,
        recognizer: Recognizer,
        passive: PassiveLivenessEvaluator,
        policy: LivenessPolicy = LivenessPolicy(),
        quality: QualityPolicy = QualityPolicy(),
    ) -> None:
        self._detector = detector
        self._recognizer = recognizer
        self._passive = passive
        self._policy = policy
        self._quality = quality

    def analyze(self, frames: Sequence[np.ndarray], expected_action: str) -> R02SequenceResult:
        if not 3 <= len(frames) <= 8 or expected_action not in ("TURN_LEFT", "TURN_RIGHT"):
            raise FaceAnalyzeError("INVALID_REQUEST")

        direction = self._policy.yaw_sign_for_turn_left
        if expected_action == "TURN_RIGHT":
            direction = -direction
        eligible = []
        any_low_quality = False
        reverse_turn = False
        for index, frame in enumerate(frames):
            observation = analyze_frame_quality(self._detector, index, frame, self._quality)
            if observation.error_code == "MULTI_FACE":
                raise FaceAnalyzeError("MULTI_FACE")
            face, metrics = observation.face, observation.metrics
            # Don't let blur or exposure hide a reverse turn when the detected
            # face and landmarks are still geometrically reliable enough.
            if (
                face is not None
                and metrics is not None
                and not metrics.out_of_bounds
                and face.score >= self._quality.min_detection_score
                and min(face.bbox[2:]) >= self._quality.min_face_side_px
                and metrics.face_ratio >= self._quality.min_face_ratio
                and direction * metrics.coarse_yaw_ratio < -self._policy.reverse_max_abs_yaw
            ):
                reverse_turn = True
            if observation.error_code == "LOW_QUALITY":
                any_low_quality = True
            elif observation.error_code is None:
                eligible.append(observation)
        if len(eligible) < 3:
            raise FaceAnalyzeError("LOW_QUALITY" if any_low_quality else "NO_FACE", eligible_count=len(eligible))
        if reverse_turn:
            raise FaceAnalyzeError("LIVENESS_FAILED", internal_reason="REVERSE_TURN", eligible_count=len(eligible))

        frontal = _verify_action(eligible, direction, self._policy)
        selected = select_best_frontal_frame(frontal).frame_index
        embeddings: dict[int, Embedding] = {}
        for frame in eligible:
            aligned = align_face_5pt(frames[frame.frame_index], _face(frame).landmarks_5pt)
            embeddings[frame.frame_index] = normalize_model_embedding(self._recognizer.embed(aligned))

        chosen = embeddings[selected]
        if any(_cosine(vec, chosen) < self._policy.continuity_min_cosine for vec in embeddings.values()):
            raise FaceAnalyzeError("LIVENESS_FAILED", internal_reason="EMBEDDING_CONTINUITY_FAILED", eligible_count=len(eligible))
        for a, b in zip(eligible, eligible[1:]):
            if _cosine(embeddings[a.frame_index], embeddings[b.frame_index]) < self._policy.continuity_min_cosine:
                raise FaceAnalyzeError("LIVENESS_FAILED", internal_reason="EMBEDDING_CONTINUITY_FAILED", eligible_count=len(eligible))
            if not _stable_geometry(_face(a), _face(b), self._policy):
                raise FaceAnalyzeError("LIVENESS_FAILED", internal_reason="GEOMETRY_CONTINUITY_FAILED", eligible_count=len(eligible))

        # Evaluate every eligible frame, including any additional frame outside
        # the successful action triplet; a high score cannot hide another frame.
        passive_results = tuple(
            self._passive.evaluate(frames[item.frame_index], _face(item).bbox)
            for item in eligible
        )
        if any(type(result) is not bool for result in passive_results):
            raise FaceAnalyzeError("INTERNAL_ERROR")
        if not all(passive_results):
            raise FaceAnalyzeError("LIVENESS_FAILED", internal_reason="PASSIVE_PAD_FAILED", eligible_count=len(eligible))
        return R02SequenceResult(selected, validate_embedding(chosen), len(eligible))
