"""Initialize the approved Azure P2-C manifest and test-token file once."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import stat


BASE = Path("/opt/yixun/face-auth")
ASSETS = {
    "yunet": ("face_detection_yunet_2023mar.onnx", 232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    "sface": ("face_recognition_sface_2021dec.onnx", 38696353, "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
    "minifasnet_v1se": ("minifasnet_v1se.onnx", 1742705, "6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5"),
    "minifasnet_v2": ("minifasnet_v2.onnx", 1743537, "be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe"),
}
VERSIONS = {
    "modelBundleVersion": "r02-bundle-v1", "policyVersion": "r02-policy-v1",
    "preprocessVersion": "r02-bgr112-sface-minifas80-v1",
}


def manifest_bytes(template: dict) -> bytes:
    if set(template) != {"models", *VERSIONS}:
        raise ValueError("unexpected template fields")
    models = template["models"]
    if len(models) != len(ASSETS) or {row["role"] for row in models} != ASSETS.keys():
        raise ValueError("unexpected model role set")
    for row in models:
        name, size, digest = ASSETS[row["role"]]
        if set(row) != {"filename", "role", "inputSpec", "sizeBytes", "sha256"} or row["filename"] != name:
            raise ValueError("unexpected model entry")
        if row["sizeBytes"] != "PENDING_VERIFICATION" or row["sha256"] != "PENDING_VERIFICATION":
            raise ValueError("template must be unpopulated")
        row.update(sizeBytes=size, sha256=digest)
    return (json.dumps({**template, **VERSIONS}, indent=2, ensure_ascii=True) + "\n").encode("ascii")


def write_new(path: Path, content: bytes, mode: int) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(content)
        stream.flush()
        os.fchmod(stream.fileno(), mode)
        os.fsync(stream.fileno())


def prepare_manifest(path: Path) -> None:
    directory = BASE / "models"
    mode = directory.lstat()
    if os.geteuid() != 0 or not stat.S_ISDIR(mode.st_mode) or (
        mode.st_uid, mode.st_gid, stat.S_IMODE(mode.st_mode)
    ) != (0, 0, 0o755):
        raise ValueError("unexpected model directory identity")
    if {p.name for p in directory.iterdir()} != {row[0] for row in ASSETS.values()}:
        raise ValueError("expected four model files and no existing manifest")
    for name, size, digest in ASSETS.values():
        model = directory / name
        info = model.lstat()
        if not stat.S_ISREG(info.st_mode) or (info.st_size, info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (
            size, 0, 0, 0o644
        ):
            raise ValueError("unexpected model file identity")
        with model.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("model checksum mismatch")
    blob = path.read_bytes()
    if hashlib.sha256(blob).hexdigest() != "f022208f48339c89f4af610d25b7e6f2578cb6e320d8bb3c273bb86cc04ce221":
        raise ValueError("unexpected template checksum")
    data = manifest_bytes(json.loads(blob))
    write_new(directory / "manifest.json", data, 0o644)
    print(json.dumps({"sizeBytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "mode": "0644"}))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=("manifest", "token"))
    args = parser.parse_args()
    if args.step == "manifest":
        prepare_manifest(BASE / "build/p2-c/model_manifest.template.json")
    else:
        parent = BASE / "deploy/p2-c"
        info = parent.lstat()
        if os.geteuid() == 0 or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            raise ValueError("unexpected deployment directory identity")
        write_new(parent / ".env.runtime", f"FACE_AUTH_INTERNAL_TOKEN={secrets.token_hex(32)}\n".encode(), 0o600)
        print("runtime token file initialized (0600)")


if __name__ == "__main__":
    main()
