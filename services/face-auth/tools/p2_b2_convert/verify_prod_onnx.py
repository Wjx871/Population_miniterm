"""Offline P2-B.2 ONNX check and production dependency smoke (Linux/amd64).

In an isolated, non-root, no-network container, mount approved models and
metadata read-only, use a writable tmpfs at /tmp (128 MiB recommended), and run:

    python -B verify_prod_onnx.py --check-onnx-only --provenance /input/reviewed-models.json
    python -B verify_prod_onnx.py --provenance /input/reviewed-models.json \
        --onnx-receipt /input/onnx-static-receipt.json

Capture the first command's stdout as the separately reviewed receipt. It needs
locked onnx==1.23.2 from the tooling environment. The second command uses the
unchanged production lock and frozen app package (use PYTHONPATH=/srv/face-auth
in the production image); no onnx checker package or PyTorch is needed there.
The provenance file has exactly schemaVersion (1), reviewId, and models (an
object keyed by the four roles below, with sha256 and sizeBytes per role).
Review both metadata files outside this tool; a receipt is not a signature or
authorization. Never put weights, receipts or temp manifests in the repo.
Only generated tensors are used; this does not measure matching or PAD accuracy.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import stat
import sys
import tempfile
from typing import Any, BinaryIO

sys.dont_write_bytecode = True

ROLE_SPECS = {
    "yunet": ("face_detection_yunet_2023mar.onnx", "HWC", "uint8", [None, None, 3]),
    "sface": ("face_recognition_sface_2021dec.onnx", "HWC", "uint8", [112, 112, 3]),
    "minifasnet_v1se": ("minifasnet_v1se.onnx", "NCHW", "float32", [1, 3, 80, 80]),
    "minifasnet_v2": ("minifasnet_v2.onnx", "NCHW", "float32", [1, 3, 80, 80]),
}
UPSTREAM_ONNX = {
    "yunet": (232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    "sface": (38696353, "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
}
PAD_ROLES = ("minifasnet_v1se", "minifasnet_v2")
METADATA_LIMIT = 65536
CHUNK = 1 << 20
BUNDLE_LIMIT = 64 * CHUNK
ONNX_VERSION = "1.23.2"
PRODUCTION = {
    "fastapi": "0.165.2",
    "uvicorn": "0.55.0",
    "python-multipart": "0.0.34",
    "numpy": "2.2.6",
    "opencv-python-headless": "4.13.0.92",
    "onnxruntime": "1.32.0",
}
CPU = "CPUExecutionProvider"


class CheckFailed(RuntimeError):
    """Report controlled categories without local paths or native diagnostics."""


def require(condition: bool, code: str) -> None:
    if not condition:
        raise CheckFailed(code)


def _unique_object(items: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in items:
        if key in obj:
            raise ValueError
        obj[key] = value
    return obj


def _invalid_constant(_: str) -> None:
    raise ValueError


def decode_metadata(raw: bytes) -> dict[str, Any]:
    obj = json.loads(
        raw.decode("utf-8"), object_pairs_hook=_unique_object, parse_constant=_invalid_constant
    )
    if type(obj) is not dict:
        raise ValueError
    return obj


def plain_directory(path: Path) -> Path:
    require(".." not in path.parts and not str(path).startswith("//"), "DIRECTORY_INVALID")
    path = path.absolute()
    for item in (*reversed(path.parents), path):
        require(stat.S_ISDIR(item.lstat().st_mode), "DIRECTORY_INVALID")
    return path


def open_plain_file(path: Path) -> BinaryIO:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "FILE_NOT_REGULAR")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def read_metadata(path: Path, code: str) -> tuple[dict[str, Any], str]:
    try:
        require(path.name not in {"", ".", ".."}, code)
        parent = plain_directory(path.parent)
        with open_plain_file(parent / path.name) as file:
            require(bool(os.fstatvfs(file.fileno()).f_flag & os.ST_RDONLY), code)
            raw = file.read(METADATA_LIMIT + 1)
        require(len(raw) <= METADATA_LIMIT, code)
        return decode_metadata(raw), hashlib.sha256(raw).hexdigest()
    except (OSError, ValueError, CheckFailed, RecursionError):
        raise CheckFailed(code) from None


def validate_provenance(doc: dict[str, Any]) -> dict[str, Any]:
    code = "PROVENANCE_INVALID"
    require(doc.keys() == {"schemaVersion", "reviewId", "models"}, code)
    require(type(doc["schemaVersion"]) is int and doc["schemaVersion"] == 1, code)
    review = doc["reviewId"]
    require(isinstance(review, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,79}", review) is not None, code)
    models = doc["models"]
    require(type(models) is dict and models.keys() == ROLE_SPECS.keys(), code)
    for role, expected in models.items():
        require(type(expected) is dict and expected.keys() == {"sha256", "sizeBytes"}, code)
        digest, size = expected["sha256"], expected["sizeBytes"]
        require(
            isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest) is not None
            and digest != "0" * 64 and type(size) is int and 0 < size <= BUNDLE_LIMIT,
            code,
        )
        if role in UPSTREAM_ONNX:
            require((size, digest) == UPSTREAM_ONNX[role], f"UPSTREAM_POINTER_MISMATCH:{role}")
    require(sum(row["sizeBytes"] for row in models.values()) <= BUNDLE_LIMIT, code)
    require(len({row["sha256"] for row in models.values()}) == len(ROLE_SPECS), code)
    return models


def verify_tmpfs(path: Path, required: int) -> Path:
    path = plain_directory(path)
    kind, longest = "", -1
    for line in Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="surrogateescape").splitlines():
        left, right = line.split(" - ", 1)
        mount = Path(re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), left.split()[4]))
        if path.is_relative_to(mount) and len(mount.parts) >= longest:
            kind, longest = right.split()[0], len(mount.parts)
    require(kind == "tmpfs", "WORKSPACE_NOT_TMPFS")
    info = os.statvfs(path)
    require(not info.f_flag & os.ST_RDONLY, "WORKSPACE_READ_ONLY")
    require(info.f_bavail * info.f_frsize >= required + CHUNK, "WORKSPACE_TOO_SMALL")
    return path


def stage_models(src: Path, dst: Path, models: dict[str, Any]) -> None:
    for role, (filename, *_spec) in ROLE_SPECS.items():
        expected = models[role]
        try:
            with open_plain_file(src / filename) as source, (dst / filename).open("xb") as target:
                require(bool(os.fstatvfs(source.fileno()).f_flag & os.ST_RDONLY), f"MODEL_NOT_READ_ONLY:{role}")
                require(os.fstat(source.fileno()).st_size == expected["sizeBytes"], f"MODEL_SIZE_MISMATCH:{role}")
                digest, count = hashlib.sha256(), 0
                for block in iter(lambda: source.read(CHUNK), b""):
                    count += len(block)
                    require(count <= expected["sizeBytes"], f"MODEL_SIZE_MISMATCH:{role}")
                    digest.update(block)
                    target.write(block)
        except OSError:
            raise CheckFailed(f"MODEL_IO_FAILED:{role}") from None
        require(count == expected["sizeBytes"], f"MODEL_SIZE_MISMATCH:{role}")
        require(hmac.compare_digest(digest.hexdigest(), expected["sha256"]), f"MODEL_HASH_MISMATCH:{role}")


def _require_platform() -> None:
    require(
        sys.platform == "linux" and platform.machine() == "x86_64"
        and platform.python_implementation() == "CPython" and sys.version_info[:2] == (3, 11),
        "LINUX_AMD64_CPYTHON311_REQUIRED",
    )
    require(os.geteuid() != 0, "NON_ROOT_REQUIRED")


def _version(package: str, expected: str) -> str:
    try:
        installed = importlib.metadata.version(package)
    except importlib.metadata.PackageNotFoundError:
        raise CheckFailed(f"DEPENDENCY_MISSING:{package}") from None
    require(installed == expected, f"DEPENDENCY_VERSION_MISMATCH:{package}")
    return installed


def _check_embedded_tensors(model: Any, onnx: Any) -> bool:
    stack = [model]
    while stack:
        message = stack.pop()
        if message.DESCRIPTOR.full_name == onnx.TensorProto.DESCRIPTOR.full_name and (
            message.data_location != onnx.TensorProto.DEFAULT or message.external_data
        ):
            return False
        for field, value in message.ListFields():
            if field.type == field.TYPE_MESSAGE:
                if field.is_repeated:
                    stack.extend(value)
                else:
                    stack.append(value)
    return True


def _pad_graph_contract(model: Any, onnx: Any) -> bool:
    def expected_tensor(value: Any, name: str, shape: tuple[int, ...]) -> bool:
        tensor = value.type.tensor_type
        return (
            value.name == name and tensor.elem_type == onnx.TensorProto.FLOAT
            and all(dim.HasField("dim_value") for dim in tensor.shape.dim)
            and tuple(dim.dim_value for dim in tensor.shape.dim) == shape
        )

    def default_domain_graph(graph: Any) -> bool:
        for node in graph.node:
            if node.domain not in {"", "ai.onnx"} or node.op_type == "Softmax":
                return False
            for attr in node.attribute:
                if attr.HasField("g") and not default_domain_graph(attr.g):
                    return False
                if not all(default_domain_graph(subgraph) for subgraph in attr.graphs):
                    return False
        return True

    graph = model.graph
    return (
        model.ir_version == 8 and [(item.domain, item.version) for item in model.opset_import] == [("", 17)]
        and not model.functions and not model.training_info and len(graph.input) == len(graph.output) == 1
        and expected_tensor(graph.input[0], "images", (1, 3, 80, 80))
        and expected_tensor(graph.output[0], "logits", (1, 3)) and default_domain_graph(graph)
    )


def check_static(root: Path) -> None:
    _version("onnx", ONNX_VERSION)
    import onnx

    for role, (filename, *_spec) in ROLE_SPECS.items():
        try:
            # Loading serialized bytes cannot resolve external data. Inspect
            # every nested tensor before invoking the checker or either engine.
            model = onnx.load_model_from_string((root / filename).read_bytes())
            require(_check_embedded_tensors(model, onnx), f"ONNX_EXTERNAL_DATA:{role}")
            if role in PAD_ROLES:
                require(_pad_graph_contract(model, onnx), f"ONNX_PAD_CONTRACT:{role}")
            onnx.checker.check_model(model, full_check=role in PAD_ROLES, check_custom_domain=True)
            del model
        except CheckFailed:
            raise
        except Exception:
            raise CheckFailed(f"ONNX_STATIC_CHECK_FAILED:{role}") from None


def receipt_for(doc: dict[str, Any], provenance_hash: str) -> dict[str, Any]:
    return {
        "check": "p2-b2-onnx-static-v1", "status": "PASS", "onnxVersion": ONNX_VERSION,
        "reviewId": doc["reviewId"], "provenanceSha256": provenance_hash, "models": doc["models"],
    }


def manifest_for(cfg: Any, models: dict[str, Any]) -> dict[str, Any]:
    return {
        "modelBundleVersion": cfg.model_bundle_version,
        "policyVersion": cfg.policy_version,
        "preprocessVersion": cfg.preprocess_version,
        "models": [
            {
                "role": role, "filename": filename, **models[role],
                "inputSpec": {"layout": layout, "dtype": dtype, "colorOrder": "BGR", "shape": shape},
            }
            for role, (filename, layout, dtype, shape) in ROLE_SPECS.items()
        ],
    }


def check_rejections(cfg: Any, manifest: dict[str, Any]) -> list[str]:
    from app.assets import AssetVerificationError, AssetVerifier
    from dataclasses import replace

    def reject(name: str, expected: str, rows: list[dict[str, Any]]) -> str:
        location = cfg.model_dir / f"negative-{name}.json"
        with location.open("x", encoding="utf-8") as file:
            json.dump({**manifest, "models": rows}, file)
        session_called = False

        def must_not_initialize(*_args: Any, **_kw: Any) -> Any:
            nonlocal session_called
            session_called = True
            raise AssertionError

        try:
            AssetVerifier(
                replace(cfg, manifest_path=Path(location.name)),
                session_factory=must_not_initialize,
            ).verify_with_sessions()
        except AssetVerificationError as exc:
            require(not session_called and exc.code == expected, f"NEGATIVE_CONTROL_FAILED:{name}")
            return exc.code
        raise CheckFailed(f"NEGATIVE_CONTROL_FAILED:{name}")

    first, *other = manifest["models"]
    symlink_name = "negative-link.onnx"
    (cfg.model_dir / symlink_name).symlink_to(first["filename"])
    wrong_hash = ("0" if first["sha256"][0] != "0" else "1") + first["sha256"][1:]
    return [
        reject("symlink", "MODEL_PATH_INVALID", [{**first, "filename": symlink_name}, *other]),
        reject("hash", "MODEL_HASH_MISMATCH", [{**first, "sha256": wrong_hash}, *other]),
        reject("size", "MODEL_SIZE_MISMATCH", [{**first, "sizeBytes": first["sizeBytes"] + 1}, *other]),
        reject("missing-role", "MANIFEST_INVALID", other),
    ]


def check_yunet(session: Any, path: Path, np: Any) -> None:
    from app.vision_r01 import YuNetDetector

    frame = np.zeros((320, 320, 3), dtype=np.uint8)
    for hit in YuNetDetector(path).detect(frame):
        bbox, landmarks = np.asarray(hit.bbox), np.asarray(hit.landmarks_5pt)
        require(
            bbox.shape == (4,) and landmarks.shape == (5, 2) and np.isfinite(bbox).all()
            and np.isfinite(landmarks).all() and np.isfinite(hit.score),
            "YUNET_NATIVE_OUTPUT_INVALID",
        )
    # A blank frame may validly produce no detections. Independently exercise
    # the graph outputs, so that case cannot make finite/shape checks vacuous.
    inputs, outputs = session.get_inputs(), session.get_outputs()
    require(len(inputs) == 1 and len(outputs) == 12, "YUNET_GRAPH_IO_INVALID")
    image = inputs[0]
    shape = tuple(image.shape)
    require(
        image.type == "tensor(float)" and len(shape) == 4 and shape[:2] == (1, 3)
        and all(type(dim) is int and 32 <= dim <= 640 and dim % 32 == 0 for dim in shape[2:]),
        "YUNET_GRAPH_INPUT_INVALID",
    )
    dims = {"cls": 1, "obj": 1, "bbox": 4, "kps": 10}
    # OpenCV 4.13 reads these heads as flat buffers per grid cell:
    # modules/objdetect/src/face_detect.cpp, FaceDetectorYNImpl::postProcess.
    expected = {
        f"{head}_{stride}": (shape[2] // stride) * (shape[3] // stride) * features
        for stride in (8, 16, 32) for head, features in dims.items()
    }
    names = [value.name for value in outputs]
    require(set(names) == expected.keys(), "YUNET_GRAPH_OUTPUT_INVALID")
    for name, value in zip(names, session.run(names, {image.name: np.zeros(shape, dtype=np.float32)}), strict=True):
        require(
            value.size == expected[name] and value.dtype == np.float32 and np.isfinite(value).all(),
            "YUNET_GRAPH_OUTPUT_INVALID",
        )


def check_production(root: Path, models: dict[str, Any]) -> dict[str, Any]:
    versions = {package: _version(package, pin) for package, pin in PRODUCTION.items()}
    require(importlib.util.find_spec("torch") is None, "PYTORCH_IN_PRODUCTION_SMOKE")
    require(importlib.util.find_spec("onnx") is None, "ONNX_CHECKER_IN_PRODUCTION_SMOKE")
    require(set(importlib.metadata.packages_distributions().get("onnxruntime", [])) == {"onnxruntime"},
            "ORT_DISTRIBUTION_NOT_CPU_ONLY")
    os.environ.setdefault("OPENCV_LOG_LEVEL", "SILENT")
    import cv2
    import numpy as np
    import onnxruntime as ort
    from app.assets import AssetVerificationError, AssetVerifier
    from app.config import FaceAuthConfig
    from app.pad_r02 import (
        MINIFASNET_V1SE, MINIFASNET_V2, MiniFasNetPassiveEvaluator, OrtMiniFasNet, preprocess_minifasnet,
    )
    from app.vision_r01 import SFaceRecognizer, normalize_model_embedding

    set_log = getattr(cv2, "setLogLevel", None)
    if callable(set_log):
        set_log(0)
    cv2.setNumThreads(2)
    ort.set_default_logger_severity(4)
    cfg = FaceAuthConfig(model_dir=root)
    manifest = manifest_for(cfg, models)
    rejected = check_rejections(cfg, manifest)
    with (root / "manifest.json").open("x", encoding="utf-8") as file:
        json.dump(manifest, file)
    try:
        paths, sessions = AssetVerifier(cfg).verify_with_sessions()
    except AssetVerificationError as exc:
        raise CheckFailed(f"ASSET_VERIFIER:{exc.code}") from None
    require(paths.keys() == sessions.keys() == ROLE_SPECS.keys(), "ROLE_SET_MISMATCH")
    require(all(session.get_providers() == [CPU] for session in sessions.values()), "PROVIDER_NOT_CPU_ONLY")

    try:
        check_yunet(sessions["yunet"], paths["yunet"], np)
    except CheckFailed:
        raise
    except Exception:
        raise CheckFailed("YUNET_ADAPTER_FAILED") from None
    try:
        # Channel constants deliberately differ to exercise the BGR path.
        aligned = np.empty((112, 112, 3), dtype=np.uint8)
        aligned[:] = (30, 95, 190)
        raw = SFaceRecognizer(paths["sface"]).embed(aligned)
        require(raw.shape == (128,) and raw.dtype == np.float32 and np.isfinite(raw).all(), "SFACE_OUTPUT_INVALID")
        normalize_model_embedding(raw)
    except CheckFailed:
        raise
    except Exception:
        raise CheckFailed("SFACE_ADAPTER_FAILED") from None

    y, x = np.indices((128, 160), dtype=np.uint16)
    frame = np.stack(((x * 3 + y) % 256, (x + y * 2) % 256, (y * 3 + 53) % 256), axis=-1).astype(np.uint8)
    bbox = (42.0, 35.0, 47.0, 51.0)
    for spec in (MINIFASNET_V1SE, MINIFASNET_V2):
        try:
            session = sessions[spec.role]
            inputs, outputs = session.get_inputs(), session.get_outputs()
            require(
                len(inputs) == len(outputs) == 1
                and (inputs[0].name, inputs[0].shape, inputs[0].type) == ("images", [1, 3, 80, 80], "tensor(float)")
                and (outputs[0].name, outputs[0].shape, outputs[0].type) == ("logits", [1, 3], "tensor(float)"),
                f"PAD_SESSION_IO_INVALID:{spec.role}",
            )
            tensor = preprocess_minifasnet(frame, bbox, spec)
            require(tensor.shape == (1, 3, 80, 80) and tensor.dtype == np.float32
                    and np.isfinite(tensor).all(), f"PAD_INPUT_INVALID:{spec.role}")
            logits = OrtMiniFasNet(session).predict(tensor)
            require(logits.shape == (1, 3) and logits.dtype == np.float32
                    and np.isfinite(logits).all(), f"PAD_OUTPUT_INVALID:{spec.role}")
        except CheckFailed:
            raise
        except Exception:
            raise CheckFailed(f"PAD_ADAPTER_FAILED:{spec.role}") from None
    try:
        evaluator = MiniFasNetPassiveEvaluator.from_sessions(*(sessions[role] for role in PAD_ROLES))
        require(type(evaluator.evaluate(frame, bbox)) is bool, "DUAL_PAD_RESULT_INVALID")
    except CheckFailed:
        raise
    except Exception:
        raise CheckFailed("DUAL_PAD_ADAPTER_FAILED") from None

    return {
        "provider": CPU, "dependencies": versions,
        "checks": ["asset_verifier", "yunet_opencv_and_ort", "sface_opencv", *PAD_ROLES, "dual_pad"],
        "negativeControls": dict(zip(("symlink", "hash", "size", "missingRole"), rejected, strict=True)),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--models-dir", type=Path, default=Path("/input/models"))
    parser.add_argument("--provenance", required=True, type=Path, help="read-only, reviewed SHA-256 and size JSON")
    parser.add_argument("--tmpfs-dir", type=Path, default=Path("/tmp"))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-onnx-only", action="store_true", help="check with tooling ONNX; emit the static receipt")
    mode.add_argument("--onnx-receipt", type=Path, help="reviewed static receipt; run the production smoke")
    args = parser.parse_args(argv)
    stage = "p2-b2-onnx-static-v1" if args.check_onnx_only else "p2-b2-production-smoke-v1"
    try:
        _require_platform()
        doc, provenance_hash = read_metadata(args.provenance, "PROVENANCE_INVALID")
        models = validate_provenance(doc)
        receipt = receipt_for(doc, provenance_hash)
        if not args.check_onnx_only:
            supplied, _ = read_metadata(args.onnx_receipt, "STATIC_RECEIPT_INVALID")
            require(supplied == receipt, "STATIC_RECEIPT_MISMATCH")
        source = plain_directory(args.models_dir)
        require(bool(os.statvfs(source).f_flag & os.ST_RDONLY), "MODEL_MOUNT_NOT_READ_ONLY")
        tmpfs = verify_tmpfs(args.tmpfs_dir, sum(row["sizeBytes"] for row in models.values()))
        with tempfile.TemporaryDirectory(prefix="p2-b2-smoke-", dir=tmpfs) as work:
            root = Path(work)
            stage_models(source, root, models)
            if args.check_onnx_only:
                check_static(root)
                report = receipt
            else:
                reports = check_production(root, models)
                report = {**receipt, "check": stage, **reports}
    except CheckFailed as exc:
        print(json.dumps({"check": stage, "status": "FAIL", "error": str(exc)}, sort_keys=True))
        return 1
    except Exception:
        print(json.dumps({"check": stage, "status": "FAIL", "error": "SMOKE_EXECUTION_FAILED"}, sort_keys=True))
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
