"""Verify the deployed loopback container without outputting logs or secrets."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

from http_checks import HEALTH, READY, CheckFailure, read_token, request, require


NAME = "yixun-face-auth-p2-c"
ROOT = Path("/opt/yixun/face-auth")
ENV = {
    "FACE_AUTH_MODEL_DIR": "/models",
    "FACE_AUTH_MANIFEST_PATH": "/models/manifest.json",
    "FACE_AUTH_MODEL_BUNDLE_VERSION": "r02-bundle-v1",
    "FACE_AUTH_POLICY_VERSION": "r02-policy-v1",
    "FACE_AUTH_PREPROCESS_VERSION": "r02-bgr112-sface-minifas80-v1",
    "FACE_AUTH_ORT_INTRA_OP_THREADS": "2",
    "FACE_AUTH_ORT_INTER_OP_THREADS": "1",
    "FACE_AUTH_MAX_INFLIGHT": "2",
    "FACE_AUTH_ANALYZE_TIMEOUT_MS": "4500",
    "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "2", "MKL_NUM_THREADS": "2",
}
CMD = ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8870", "--workers", "1", "--no-access-log"]
MEMORY = 1536 * 1024 * 1024


def command(*args: str) -> subprocess.CompletedProcess:
    out = subprocess.run(args, capture_output=True, timeout=20)
    require(out.returncode == 0, "RUNTIME_COMMAND_FAILED")
    return out


def audit(image: str, token_file: Path) -> dict:
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", image) is not None, "RUNTIME_BAD_IMAGE_ID")
    require(command("docker", "ps", "-a", "--format", "{{.Names}}").stdout.decode().splitlines() == [NAME],
            "RUNTIME_UNEXPECTED_CONTAINERS")
    data = json.loads(command("docker", "inspect", NAME).stdout)[0]
    cfg, host, state = (data[key] for key in ("Config", "HostConfig", "State"))
    require(data["Image"] == image and state["Running"] and not state["OOMKilled"] and data["RestartCount"] == 0,
            "RUNTIME_IMAGE_OR_STATE")
    require(cfg["User"] == "10001:10001" and cfg["Cmd"] == CMD, "RUNTIME_USER_OR_WORKERS")
    require(host["ReadonlyRootfs"] and host["CapDrop"] == ["ALL"] and "no-new-privileges:true" in host["SecurityOpt"],
            "RUNTIME_ROOTFS_OR_SECURITY")
    require(host["NanoCpus"] == 2_000_000_000 and host["Memory"] == host["MemorySwap"] == MEMORY
            and host["PidsLimit"] == 128, "RUNTIME_RESOURCE_LIMITS")
    require(host["PortBindings"] == {"8870/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8870"}]},
            "RUNTIME_PORT_BINDING")
    require(set(host["Tmpfs"]["/tmp"].split(",")) >= {"rw", "noexec", "nosuid", "nodev", "size=32m"},
            "RUNTIME_TMPFS_LIMITS")
    require(len(data["Mounts"]) == 1 and data["Mounts"][0]["Source"] == str(ROOT / "models")
            and data["Mounts"][0]["Destination"] == "/models" and not data["Mounts"][0]["RW"],
            "RUNTIME_MODELS_BINDING")
    env = dict(pair.split("=", 1) for pair in cfg["Env"])
    token = read_token(token_file)
    require(all(env.get(key) == expected for key, expected in ENV.items())
            and env.get("FACE_AUTH_INTERNAL_TOKEN") == token, "RUNTIME_ENV_MISMATCH")
    listeners = command("ss", "-lntH").stdout.decode().splitlines()
    public = [row.split()[3] for row in listeners if not row.split()[3].startswith(("127.", "[::1]:"))]
    require(sorted(public) == ["0.0.0.0:22", "[::]:22"], "RUNTIME_PUBLIC_LISTENERS")
    require(any(row.split()[3] == "127.0.0.1:8870" for row in listeners), "RUNTIME_LOOPBACK_NOT_LISTENING")
    require(command("docker", "diff", NAME).stdout == b"", "RUNTIME_WRITABLE_LAYER_CHANGED")
    tmp = command("docker", "exec", NAME, "/opt/venv/bin/python", "-B", "-c",
                  "from pathlib import Path;raise SystemExit(int(any(Path('/tmp').iterdir())))")
    require(not tmp.stdout and not tmp.stderr, "RUNTIME_TMP_FILES")
    logs = command("docker", "logs", NAME)
    combined = logs.stdout + logs.stderr
    require(token.encode() not in combined and b"Traceback (most recent call last)" not in combined
            and b"embedding" not in combined.lower() and b"data:image" not in combined.lower()
            and b"\xff\xd8\xff" not in combined and not re.search(rb'"(?:POST|GET) /', combined),
            "RUNTIME_LOG_PRIVACY")
    for route, code, status in ((HEALTH, 200, "UP"), (READY, 200, "READY")):
        got, payload, _ = request(token, "GET", route, port=8870)
        require(got == code and json.loads(payload) == {"status": status}, "RUNTIME_PROBE_FAILED")
    return {
        "status": "PASS", "image": image, "container": NAME, "health": "UP", "ready": "READY",
        "uid": 10001, "gid": 10001, "memoryBytes": MEMORY, "swapAdditionalBytes": 0,
        "cpus": 2, "pids": 128, "publicTcpPorts": [22], "loopback": "127.0.0.1:8870",
        "analyzeTimeoutMs": 4500, "maxInflight": 2, "readOnlyRoot": True, "readOnlyModels": True,
        "dockerDiffLines": 0, "tmpEntries": 0, "logLines": len(combined.splitlines()),
        "logSha256": hashlib.sha256(combined).hexdigest(), "tokenOrAccessLogOrStackTrace": False,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--token-file", required=True, type=Path)
    args = parser.parse_args()
    try:
        result, rc = audit(args.image, args.token_file), 0
    except CheckFailure as exc:
        result, rc = {"status": "FAIL", "reason": str(exc)}, 1
    except Exception:
        result, rc = {"status": "FAIL", "reason": "RUNTIME_AUDIT_FAILED"}, 1
    print(json.dumps(result, sort_keys=True))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
