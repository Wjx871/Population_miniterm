"""Read-only verification of the four standalone ONNX assets needed by R02."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import stat
from pathlib import Path, PureWindowsPath
from typing import TYPE_CHECKING, Any, Protocol

if TYPE_CHECKING:
    from .config import FaceAuthConfig


_MANIFEST_LIMIT = 65_536
_HASH_CHUNK = 1 << 20
_PENDING = "PENDING_VERIFICATION"
_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")
_ONNX_FILENAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,122}\.onnx")
_HASH = re.compile(r"[0-9a-f]{64}")
_VERSION_FIELDS = ("modelBundleVersion", "policyVersion", "preprocessVersion")
_CPU_PROVIDER = "CPUExecutionProvider"
_INPUT_SPECS = {
    "yunet": ("HWC", "uint8", [None, None, 3]),
    "sface": ("HWC", "uint8", [112, 112, 3]),
    "minifasnet_v1se": ("NCHW", "float32", [1, 3, 80, 80]),
    "minifasnet_v2": ("NCHW", "float32", [1, 3, 80, 80]),
}
_REQUIRED_ROLES = tuple(_INPUT_SPECS)


class AssetVerificationError(RuntimeError):
    """A startup failure with a category safe for local logging."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class _Session(Protocol):
    def get_providers(self) -> list[str]: ...


class _SessionFactory(Protocol):
    def __call__(self, path: Path, *, intra_threads: int, inter_threads: int) -> _Session: ...


def _cpu_session(path: Path, *, intra_threads: int, inter_threads: int) -> _Session:
    return _cpu_session_from_bytes(
        path.read_bytes(),
        intra_threads=intra_threads,
        inter_threads=inter_threads,
        external_folder_blocker=path,
    )


def _cpu_session_from_bytes(
    blob: bytes, *, intra_threads: int, inter_threads: int, external_folder_blocker: Path | None = None
) -> _Session:
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = intra_threads
    options.inter_op_num_threads = inter_threads
    options.log_severity_level = 4
    if external_folder_blocker is not None:
        # With a byte source ORT can otherwise resolve external tensors under
        # the working directory. The verified path is a regular file, so no
        # external-data path can resolve within it.
        options.add_session_config_entry(
            "session.model_external_initializers_file_folder_path",
            str(external_folder_blocker),
        )
    return ort.InferenceSession(blob, sess_options=options, providers=[_CPU_PROVIDER])


def _unique_object(items: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in items:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _reject_non_json_constant(_: str) -> None:
    raise ValueError


def _is_link(info: Any) -> bool:
    # On Windows junctions and other reparse points can redirect a read too.
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0)
        & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


def _root_path(config: FaceAuthConfig) -> Path:
    directory = config.model_dir
    if str(directory).startswith(("//", "\\\\")) or ".." in directory.parts:
        raise AssetVerificationError("MODEL_PATH_INVALID")
    try:
        # Walk the configured path before resolving it so a link/junction is
        # rejected before Python can follow it outside the offline mount.
        absolute = directory.absolute()
        for item in (*reversed(absolute.parents), absolute):
            info = item.lstat()
            if _is_link(info) or not stat.S_ISDIR(info.st_mode):
                raise AssetVerificationError("MODEL_PATH_INVALID")
        return absolute.resolve(strict=True)
    except FileNotFoundError:
        raise AssetVerificationError("MANIFEST_MISSING") from None
    except AssetVerificationError:
        raise
    except (OSError, RuntimeError):
        raise AssetVerificationError("MODEL_PATH_INVALID") from None


def _regular_inside(root: Path, path: Path, *, missing: str, invalid: str) -> Path:
    try:
        if path.is_absolute():
            path = path.relative_to(root)
        if path.anchor or not path.parts or ".." in path.parts:
            raise AssetVerificationError(invalid)
        current = root
        for part in path.parts[:-1]:
            current = current / part
            info = current.lstat()
            if _is_link(info) or not stat.S_ISDIR(info.st_mode):
                raise AssetVerificationError(invalid)
        file = current / path.parts[-1]
        info = file.lstat()
        if _is_link(info) or not stat.S_ISREG(info.st_mode):
            raise AssetVerificationError(invalid)
        resolved = file.resolve(strict=True)
        if not resolved.is_relative_to(root):
            raise AssetVerificationError(invalid)
        return resolved
    except FileNotFoundError:
        raise AssetVerificationError(missing) from None
    except AssetVerificationError:
        raise
    except (OSError, ValueError, RuntimeError):
        raise AssetVerificationError(invalid) from None


def _read_manifest(file: Path) -> dict[str, Any]:
    try:
        with file.open("rb") as stream:
            raw = stream.read(_MANIFEST_LIMIT + 1)
        if len(raw) > _MANIFEST_LIMIT:
            raise ValueError
        doc = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_unique_object,
            parse_constant=_reject_non_json_constant,
        )
        if type(doc) is not dict or doc.keys() != {*_VERSION_FIELDS, "models"}:
            raise ValueError
        return doc
    except (OSError, ValueError, RecursionError):
        raise AssetVerificationError("MANIFEST_INVALID") from None


def _valid_input_spec(spec: object, role: str) -> bool:
    if type(spec) is not dict or spec.keys() != {"layout", "dtype", "colorOrder", "shape"}:
        return False
    shape = spec["shape"]
    layout, dtype, expected_shape = _INPUT_SPECS[role]
    return (
        spec["layout"] == layout
        and spec["dtype"] == dtype
        and spec["colorOrder"] == "BGR"
        and type(shape) is list
        and all(value is None or type(value) is int for value in shape)
        and shape == expected_shape
    )


def _check_file(file: Path, size: int, sha256: str) -> None:
    try:
        if file.stat().st_size != size:
            raise AssetVerificationError("MODEL_SIZE_MISMATCH")
        digest = hashlib.sha256()
        length = 0
        with file.open("rb") as stream:
            for chunk in iter(lambda: stream.read(_HASH_CHUNK), b""):
                length += len(chunk)
                if length > size:
                    raise AssetVerificationError("MODEL_SIZE_MISMATCH")
                digest.update(chunk)
        if length != size:
            raise AssetVerificationError("MODEL_SIZE_MISMATCH")
        if not hmac.compare_digest(digest.hexdigest(), sha256):
            raise AssetVerificationError("MODEL_HASH_MISMATCH")
    except FileNotFoundError:
        raise AssetVerificationError("MODEL_MISSING") from None
    except OSError:
        raise AssetVerificationError("MODEL_PATH_INVALID") from None


class AssetVerifier:
    """Verify manifest, size/hash, and CPU initialization before becoming ready."""

    def __init__(
        self, config: FaceAuthConfig, *, session_factory: _SessionFactory | None = None
    ) -> None:
        self._config = config
        self._session_factory = _cpu_session if session_factory is None else session_factory

    def verify(self) -> dict[str, Path]:
        """Return the verified paths when the caller does not need ORT sessions."""
        resolved, _ = self.verify_with_sessions()
        return resolved

    def verify_with_sessions(self) -> tuple[dict[str, Path], dict[str, _Session]]:
        """Initialize and return sessions from the same verified bundle."""
        cfg = self._config
        root = _root_path(cfg)
        manifest = _regular_inside(
            root,
            cfg.manifest_path if cfg.manifest_path is not None else Path("manifest.json"),
            missing="MANIFEST_MISSING",
            invalid="MANIFEST_INVALID",
        )
        doc = _read_manifest(manifest)
        expected = (cfg.model_bundle_version, cfg.policy_version, cfg.preprocess_version)
        for name, value in zip(_VERSION_FIELDS, expected, strict=True):
            actual = doc[name]
            if type(actual) is not str or actual == _PENDING or not _VERSION.fullmatch(actual):
                raise AssetVerificationError("MANIFEST_INVALID")
            if actual != value:
                raise AssetVerificationError("VERSION_MISMATCH")
        rows = doc["models"]
        if type(rows) is not list or len(rows) != len(_REQUIRED_ROLES):
            raise AssetVerificationError("MANIFEST_INVALID")

        resolved: dict[str, Path] = {}
        for item in rows:
            if type(item) is not dict or item.keys() != {
                "role", "filename", "sha256", "sizeBytes", "inputSpec"
            }:
                raise AssetVerificationError("MANIFEST_INVALID")
            role = item["role"]
            if type(role) is not str or role not in _INPUT_SPECS or role in resolved:
                raise AssetVerificationError("MANIFEST_INVALID")
            filename, sha256, size = item["filename"], item["sha256"], item["sizeBytes"]
            if (
                type(filename) is not str
                or not _ONNX_FILENAME.fullmatch(filename)
                or PureWindowsPath(filename).is_reserved()
            ):
                raise AssetVerificationError("MODEL_PATH_INVALID")
            if (
                type(sha256) is not str
                or not _HASH.fullmatch(sha256)
                or type(size) is not int
                or size <= 0
                or not _valid_input_spec(item["inputSpec"], role)
            ):
                raise AssetVerificationError("MANIFEST_INVALID")
            file = _regular_inside(
                root,
                Path(filename),
                missing="MODEL_MISSING",
                invalid="MODEL_PATH_INVALID",
            )
            if file in resolved.values():
                raise AssetVerificationError("MANIFEST_INVALID")
            _check_file(file, size, sha256)
            resolved[role] = file

        # Load only after every asset has passed integrity checks. Native
        # exceptions may include local file paths, so expose only the category.
        sessions: dict[str, _Session] = {}
        for role in _REQUIRED_ROLES:
            try:
                session = self._session_factory(
                    resolved[role],
                    intra_threads=cfg.ort_intra_op_threads,
                    inter_threads=cfg.ort_inter_op_threads,
                )
                if list(session.get_providers()) != [_CPU_PROVIDER]:
                    raise AssetVerificationError("CPU_RUNTIME_FAILED")
                sessions[role] = session
            except Exception:
                raise AssetVerificationError("CPU_RUNTIME_FAILED") from None
        return resolved, sessions
