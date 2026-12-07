"""Audit a running image without mounting models or supplying a token."""

from collections import Counter
import hashlib
from importlib import metadata, util
import json
import os
from pathlib import Path
import platform
import re
import sys


LOCK_SHA256 = "a72a4fde93708381371f67c488b9fc64a8b9889aaa8ebda303721a2aed611f99"
LOCK_ROW = re.compile(r"([A-Za-z0-9_.-]+)==([A-Za-z0-9.+!-]+) --hash=sha256:[0-9a-f]{64}")
MODEL_SUFFIXES = frozenset({".onnx", ".pth", ".pt", ".ckpt", ".safetensors", ".tflite", ".whl"})


class AuditError(RuntimeError):
    pass


def require(condition, code):
    if not condition:
        raise AuditError(code)


def normalized_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def read_lock(data: bytes) -> Counter:
    require(hashlib.sha256(data).hexdigest() == LOCK_SHA256, "LOCK_SHA256_MISMATCH")
    expected = Counter()
    for raw in data.decode("ascii").splitlines():
        if not raw or raw.startswith("#"):
            continue
        row = LOCK_ROW.fullmatch(raw)
        require(row is not None, "LOCK_ROW_INVALID")
        name, version = row.groups()
        expected[(normalized_name(name), version)] += 1
    require(len(expected) == 21 and all(count == 1 for count in expected.values()), "LOCK_SET_INVALID")
    return expected


def audit(lock: Path) -> dict:
    require(sys.prefix == "/opt/venv" and sys.executable == "/opt/venv/bin/python", "NOT_LOCKED_VENV")
    require(
        "include-system-site-packages = false" in Path("/opt/venv/pyvenv.cfg").read_text().splitlines(),
        "SYSTEM_SITE_PACKAGES_VISIBLE",
    )
    require((os.getuid(), os.getgid()) == (10001, 10001), "WRONG_CONTAINER_USER")
    require(platform.system() == "Linux" and platform.machine() == "x86_64", "PLATFORM_MISMATCH")
    require(Path("/models").is_dir() and not any(Path("/models").iterdir()), "MODEL_MOUNT_NOT_EMPTY")
    require(not os.getenv("FACE_AUTH_INTERNAL_TOKEN"), "AUDIT_MUST_NOT_USE_TOKEN")

    locked = read_lock(lock.read_bytes())
    installed = Counter((normalized_name(item.metadata["Name"]), item.version) for item in metadata.distributions())
    require(locked == installed, "DISTRIBUTIONS_NOT_EXACT")
    require(util.find_spec("torch") is None and util.find_spec("onnx") is None, "TRAINING_PACKAGES_PRESENT")
    require(all(not name.startswith(("nvidia-", "cuda-")) for name, _ in installed), "GPU_DISTRIBUTIONS_PRESENT")

    for root in (Path("/srv/face-auth"), Path("/opt/venv"), Path("/models")):
        for item in root.rglob("*"):
            if item.name == "manifest.json":
                require("modelBundleVersion" not in item.read_text(encoding="utf-8"), "RUNTIME_MANIFEST_IN_IMAGE")
            if item.suffix.lower() == ".pth" and item.is_file():
                # Python's text .pth files differ from PyTorch checkpoints.
                try:
                    item.read_text(encoding="utf-8")
                except UnicodeError:
                    raise AuditError("MODEL_BINARY_IN_IMAGE") from None
            else:
                require(item.suffix.lower() not in MODEL_SUFFIXES, "MODEL_OR_WHEEL_IN_IMAGE")

    import cv2
    import fastapi
    import numpy
    import onnxruntime
    import python_multipart
    import uvicorn
    from app.main import app

    require(isinstance(app, fastapi.FastAPI), "APP_IMPORT_INVALID")
    providers = onnxruntime.get_available_providers()
    require("CPUExecutionProvider" in providers, "CPU_PROVIDER_MISSING")
    require(
        not any(any(marker in provider.lower() for marker in ("cuda", "tensorrt", "rocm", "migraphx", "dml"))
                for provider in providers),
        "GPU_PROVIDER_PRESENT",
    )
    return {
        "audit": "p2c-runtime-image-v1", "status": "PASS", "uid": 10001, "gid": 10001,
        "python": platform.python_version(), "venv": sys.prefix, "lockSha256": LOCK_SHA256,
        "distributionCount": len(installed), "modelsInApplicationRoots": 0, "appImport": True,
        "versions": {
            "opencv": cv2.__version__, "numpy": numpy.__version__, "onnxruntime": onnxruntime.__version__,
            "python-multipart": python_multipart.__version__, "uvicorn": uvicorn.__version__,
        },
        "runtimeAvailableProviders": providers,
    }


def main() -> int:
    if len(sys.argv) != 2:
        print('{"audit":"p2c-runtime-image-v1","status":"FAIL","reason":"USAGE"}')
        return 2
    try:
        report = audit(Path(sys.argv[1]))
    except AuditError as exc:
        print(json.dumps({"audit": "p2c-runtime-image-v1", "status": "FAIL", "reason": str(exc)}, sort_keys=True))
        return 1
    except Exception:
        print('{"audit":"p2c-runtime-image-v1","status":"FAIL","reason":"AUDIT_EXECUTION_FAILED"}')
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
