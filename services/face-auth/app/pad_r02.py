"""Dual MiniFASNet passive liveness; no asset discovery or network access."""

from dataclasses import dataclass
from math import isfinite
from typing import Protocol

import cv2
import numpy as np

from .errors import FaceAnalyzeError, valid_identifier

PREPROCESS_VERSION = "r02-bgr112-sface-minifas80-v1"
PAD_POLICY_VERSION = "r02-policy-v1"
_CPU_PROVIDER = "CPUExecutionProvider"
_INPUT_SHAPE = (1, 3, 80, 80)
Box = tuple[float, float, float, float]


@dataclass(frozen=True, slots=True)
class MiniFasNetSpec:
    role: str
    scale: float
    out_width: int = 80
    out_height: int = 80
    color_order: str = "BGR"
    real_class_index: int = 1
    num_classes: int = 3
    weight: float = 1.0

    def __post_init__(self) -> None:
        if self.role not in {"minifasnet_v1se", "minifasnet_v2"}:
            raise ValueError("Invalid MiniFASNet role")
        if not isfinite(self.scale) or self.scale < 1.0:
            raise ValueError("Invalid MiniFASNet crop scale")
        if (self.out_width, self.out_height, self.color_order, self.real_class_index, self.num_classes) != (
            80, 80, "BGR", 1, 3,
        ):
            raise ValueError("Unsupported MiniFASNet preprocessing version")
        if not isfinite(self.weight) or self.weight <= 0.0:
            raise ValueError("Invalid MiniFASNet fusion weight")


MINIFASNET_V1SE = MiniFasNetSpec(role="minifasnet_v1se", scale=4.0)
MINIFASNET_V2 = MiniFasNetSpec(role="minifasnet_v2", scale=2.7)


@dataclass(frozen=True, slots=True)
class PadPolicy:
    """Versioned candidate thresholds, pending PoC-02 calibration."""

    passive_real_threshold: float = 0.65
    per_model_min_real_probability: float | None = None
    version: str = PAD_POLICY_VERSION

    def __post_init__(self) -> None:
        if not valid_identifier(self.version):
            raise ValueError("Invalid PAD policy version")
        for value in (self.passive_real_threshold, self.per_model_min_real_probability):
            if value is not None and (not isfinite(value) or not 0.0 <= value <= 1.0):
                raise ValueError("PAD probability threshold must be in [0, 1]")
        if self.passive_real_threshold is None:
            raise ValueError("Missing PAD fusion threshold")


class PassiveLivenessEvaluator(Protocol):
    """Frame-level seam; the sequence pipeline must evaluate every eligible frame."""

    def evaluate(self, frame: np.ndarray, bbox: Box) -> bool: ...


class MiniFasNetLogits(Protocol):
    def predict(self, tensor: np.ndarray) -> np.ndarray: ...


def _is_batch_one(dim: object) -> bool:
    return dim == 1 or dim is None or isinstance(dim, str)


class OrtMiniFasNet:
    """Adapter for an already verified, thread-bounded CPU session."""

    def __init__(self, session):
        try:
            if session.get_providers() != [_CPU_PROVIDER]:
                raise ValueError
            inputs, outputs = session.get_inputs(), session.get_outputs()
            if len(inputs) != 1 or len(outputs) != 1:
                raise ValueError
            image, logits = inputs[0], outputs[0]
            if image.type != "tensor(float)" or logits.type != "tensor(float)":
                raise ValueError
            i_shape, o_shape = tuple(image.shape), tuple(logits.shape)
            if len(i_shape) != 4 or not _is_batch_one(i_shape[0]) or i_shape[1:] != _INPUT_SHAPE[1:]:
                raise ValueError
            if o_shape != (3,) and (len(o_shape) != 2 or not _is_batch_one(o_shape[0]) or o_shape[1] != 3):
                raise ValueError
            self._session = session
            self._input_name = image.name
            self._output_name = logits.name
        except Exception:
            raise FaceAnalyzeError("INTERNAL_ERROR") from None

    def predict(self, tensor: np.ndarray) -> np.ndarray:
        if tensor.shape != _INPUT_SHAPE or tensor.dtype != np.float32:
            raise FaceAnalyzeError("INTERNAL_ERROR")
        try:
            return self._session.run([self._output_name], {self._input_name: tensor})[0]
        except Exception:
            # Native diagnostics can include locally configured names or paths.
            raise FaceAnalyzeError("INTERNAL_ERROR") from None


def crop_bounds(
    width: int, height: int, bbox: Box, scale: float,
) -> tuple[int, int, int, int]:
    """Return inclusive bounds using the reference CropImage translated window."""

    if width <= 1 or height <= 1 or not isfinite(scale) or scale < 1.0:
        raise FaceAnalyzeError("LOW_QUALITY")
    try:
        x, y, face_width, face_height = bbox
        valid = all(isfinite(v) for v in bbox) and face_width >= 1.0 and face_height >= 1.0
    except (TypeError, ValueError, OverflowError):
        raise FaceAnalyzeError("LOW_QUALITY") from None
    if not valid or x >= width or y >= height or x + face_width <= 0 or y + face_height <= 0:
        raise FaceAnalyzeError("LOW_QUALITY")
    effective = min(scale, (width - 1) / face_width, (height - 1) / face_height)

    def edges(start: float, span: float, limit: int) -> tuple[int, int]:
        center, half = start + span / 2, effective * span / 2
        left, right = center - half, center + half
        if left < 0:
            right -= left
            left = 0
        if right > limit:
            left -= right - limit
            right = limit
        # Clamp rounding at the edges only after shifting the intended extent.
        a, b = int(max(0, min(left, limit))), int(max(0, min(right, limit)))
        if a >= b:
            raise FaceAnalyzeError("LOW_QUALITY")
        return a, b

    x0, x1 = edges(x, face_width, width - 1)
    y0, y1 = edges(y, face_height, height - 1)
    return x0, y0, x1, y1


def preprocess_minifasnet(frame: np.ndarray, bbox: Box, spec: MiniFasNetSpec) -> np.ndarray:
    if not isinstance(frame, np.ndarray) or frame.ndim != 3 or frame.shape[2] != 3 or frame.dtype != np.uint8:
        raise FaceAnalyzeError("INTERNAL_ERROR")
    height, width = frame.shape[:2]
    left, top, right, bottom = crop_bounds(width, height, bbox, spec.scale)
    patch = frame[top : bottom + 1, left : right + 1]
    if patch.size == 0:
        raise FaceAnalyzeError("LOW_QUALITY")
    resized = cv2.resize(patch, (spec.out_width, spec.out_height), interpolation=cv2.INTER_LINEAR)
    # Under PREPROCESS_VERSION, the reference NumPy ToTensor branch makes CHW
    # float values without dividing by 255. Preserve OpenCV's BGR channel order.
    return np.ascontiguousarray(resized.transpose(2, 0, 1)[None, ...], dtype=np.float32)


def softmax_logits(raw: object) -> np.ndarray:
    try:
        arr = np.asarray(raw)
        if arr.shape not in {(3,), (1, 3)} or arr.dtype.kind != "f" or not np.isfinite(arr).all():
            raise ValueError
        values = np.asarray(arr[0] if arr.ndim == 2 else arr, dtype=np.float64)
        if not np.isfinite(values).all():
            raise ValueError
        with np.errstate(over="ignore", under="ignore"):
            # Extremely distant finite logits may underflow to zero mass.
            exponentials = np.exp(values - values.max())
        return exponentials / exponentials.sum()
    except (TypeError, ValueError, OverflowError):
        raise FaceAnalyzeError("INTERNAL_ERROR") from None


class MiniFasNetPassiveEvaluator:
    """Softmax each model's logits, then average weighted class probabilities."""

    def __init__(
        self,
        v1se: MiniFasNetLogits,
        v2: MiniFasNetLogits,
        policy: PadPolicy = PadPolicy(),
        *,
        v1se_spec: MiniFasNetSpec = MINIFASNET_V1SE,
        v2_spec: MiniFasNetSpec = MINIFASNET_V2,
    ):
        if v1se is None or v2 is None:
            raise ValueError("Both MiniFASNet models are required")
        if (v1se_spec.role, v2_spec.role) != (MINIFASNET_V1SE.role, MINIFASNET_V2.role):
            raise ValueError("MiniFASNet roles cannot be exchanged")
        self._models = ((v1se, v1se_spec), (v2, v2_spec))
        self._policy = policy

    @classmethod
    def from_sessions(cls, v1se_session, v2_session, policy: PadPolicy = PadPolicy()):
        return cls(OrtMiniFasNet(v1se_session), OrtMiniFasNet(v2_session), policy)

    def evaluate(self, frame: np.ndarray, bbox: Box) -> bool:
        scores = []
        for model, spec in self._models:
            tensor = preprocess_minifasnet(frame, bbox, spec)
            scores.append(softmax_logits(model.predict(tensor)))
        real = MINIFASNET_V1SE.real_class_index
        floor = self._policy.per_model_min_real_probability
        if floor is not None and any(probabilities[real] < floor for probabilities in scores):
            return False
        # Scale weights first so their sum cannot overflow.
        max_weight = max(spec.weight for _, spec in self._models)
        weights = [spec.weight / max_weight for _, spec in self._models]
        fused = np.average(scores, axis=0, weights=weights)
        real_score = fused[real]
        # A tied highest class is not sufficient evidence of liveness.
        return bool(real_score >= self._policy.passive_real_threshold
                    and all(real_score > p for i, p in enumerate(fused) if i != real))
