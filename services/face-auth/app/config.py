"""Bounded service settings; deployment cannot opt into a model download or PAD bypass."""

from dataclasses import dataclass, field
from pathlib import Path
import os


@dataclass(frozen=True, slots=True)
class FaceAuthConfig:
    internal_token: str = field(default="", repr=False)
    model_dir: Path = Path("/models")
    manifest_path: Path | None = None
    policy_version: str = "r02-policy-v1"
    model_bundle_version: str = "r02-bundle-v1"
    preprocess_version: str = "r02-bgr112-sface-minifas80-v1"
    min_frames: int = 3
    max_frames: int = 8
    max_width: int = 640
    max_height: int = 480
    max_frame_bytes: int = 204800
    max_request_bytes: int = 3145728
    max_inflight: int = 2
    ort_intra_op_threads: int = 2
    ort_inter_op_threads: int = 1
    analyze_timeout_ms: int = 4500
    allow_auto_download: bool = field(default=False, init=False)

    def __post_init__(self) -> None:
        from .errors import valid_identifier

        for name in ("policy_version", "model_bundle_version", "preprocess_version"):
            if not valid_identifier(getattr(self, name)):
                raise ValueError(f"Invalid setting: {name}")
        if self.internal_token and (
            len(self.internal_token) > 512 or any(not 33 <= ord(c) <= 126 for c in self.internal_token)
        ):
            raise ValueError("Invalid FACE_AUTH_INTERNAL_TOKEN format")
        for name, lo, hi in (
            ("min_frames", 3, 8), ("max_frames", 3, 8),
            ("max_width", 1, 640), ("max_height", 1, 480),
            ("max_frame_bytes", 3, 204800), ("max_request_bytes", 1, 3145728),
            ("max_inflight", 1, 32), ("ort_intra_op_threads", 1, 32),
            ("ort_inter_op_threads", 1, 32),
            ("analyze_timeout_ms", 500, 15000),
        ):
            val = getattr(self, name)
            if type(val) is not int or not lo <= val <= hi:
                raise ValueError(f"Invalid setting: {name}")
        if self.max_frames < self.min_frames:
            raise ValueError("Invalid frame range")

    @classmethod
    def from_env(cls) -> "FaceAuthConfig":
        def bounded_int(name: str, default: int) -> int:
            try:
                return int(os.environ.get(name, str(default)))
            except ValueError:
                raise ValueError(f"Invalid setting: {name}") from None

        manifest = os.environ.get("FACE_AUTH_MANIFEST_PATH")
        return cls(
            internal_token=os.environ.get("FACE_AUTH_INTERNAL_TOKEN", ""),
            model_dir=Path(os.environ.get("FACE_AUTH_MODEL_DIR", "/models")),
            manifest_path=Path(manifest) if manifest else None,
            policy_version=os.environ.get("FACE_AUTH_POLICY_VERSION", "r02-policy-v1"),
            model_bundle_version=os.environ.get("FACE_AUTH_MODEL_BUNDLE_VERSION", "r02-bundle-v1"),
            preprocess_version=os.environ.get("FACE_AUTH_PREPROCESS_VERSION", "r02-bgr112-sface-minifas80-v1"),
            max_inflight=bounded_int("FACE_AUTH_MAX_INFLIGHT", 2),
            ort_intra_op_threads=bounded_int("FACE_AUTH_ORT_INTRA_OP_THREADS", 2),
            ort_inter_op_threads=bounded_int("FACE_AUTH_ORT_INTER_OP_THREADS", 1),
            analyze_timeout_ms=bounded_int("FACE_AUTH_ANALYZE_TIMEOUT_MS", 4500),
        )
