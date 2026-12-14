"""Fault controls for P2-C: fixed image, private temporary model copies, loopback only."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
import hashlib
import http.client
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from uuid import uuid4

from http_checks import (
    ANALYZE, HEALTH, READY, VERSIONS, CheckFailure, jpeg, metadata, multipart,
    open_upload, read_token, reject, request, require, server_reject,
)

ROOT = Path("/opt/yixun/face-auth")
PORT_INSIDE = 8870
TIMEOUT_CPU = "0.04"
TIMEOUT_MS = "500"
ROLE_FILES = {
    "yunet": "face_detection_yunet_2023mar.onnx",
    "sface": "face_recognition_sface_2021dec.onnx",
    "minifasnet_v1se": "minifasnet_v1se.onnx",
    "minifasnet_v2": "minifasnet_v2.onnx",
}
FAULTS = {
    "manifest-not-configured": "FACE_ASSET_MANIFEST_NOT_CONFIGURED",
    "model-missing": "MODEL_MISSING",
    "hash-mismatch": "MODEL_HASH_MISMATCH",
    "size-mismatch": "MODEL_SIZE_MISMATCH",
    "model-symlink": "MODEL_PATH_INVALID",
    "version-mismatch": "VERSION_MISMATCH",
}


def docker(*args: str) -> str:
    """Do not expose Docker command output, settings, or subprocess tracebacks."""
    result = subprocess.run(["docker", *args], text=True, capture_output=True, timeout=65)
    require(result.returncode == 0, f"DOCKER_{args[0].upper()}_FAILED")
    return (result.stdout + (result.stderr if args[0] == "logs" else "")).strip()


def checksum(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def regular(path: Path) -> bool:
    return stat.S_ISREG(path.lstat().st_mode)


def verified_manifest(models: Path) -> tuple[dict, dict[str, tuple[int, str]]]:
    manifest = models / "manifest.json"
    require(regular(manifest), "FAULT_SOURCE_MANIFEST")
    raw = manifest.read_bytes()
    require(len(raw) <= 65536, "FAULT_SOURCE_MANIFEST")
    doc = json.loads(raw)
    require({key: doc.get(key) for key in VERSIONS} == VERSIONS, "FAULT_SOURCE_VERSION")
    rows = doc["models"]
    require(len(rows) == 4 and {v["role"]: v["filename"] for v in rows} == ROLE_FILES, "FAULT_SOURCE_ROLES")
    source = {"manifest.json": (len(raw), hashlib.sha256(raw).hexdigest())}
    for row in rows:
        p = models / row["filename"]
        require(regular(p) and p.stat().st_size == row["sizeBytes"] and checksum(p) == row["sha256"],
                "FAULT_SOURCE_MODEL_IDENTITY")
        source[p.name] = row["sizeBytes"], row["sha256"]
    require({p.name for p in models.iterdir()} == source.keys(), "FAULT_SOURCE_UNEXPECTED_FILE")
    return doc, source


def prepare(kind: str, source: Path, folder: Path, original: dict) -> bool:
    """Return whether the new container should have a configured manifest."""
    folder.mkdir(mode=0o755)
    folder.chmod(0o755)
    if kind == "manifest-not-configured":
        return False
    doc = deepcopy(original)
    row = next(x for x in doc["models"] if x["role"] == "yunet")
    chosen = row["filename"]
    if kind == "hash-mismatch":
        row["sha256"] = ("1" if row["sha256"].startswith("0") else "0") + row["sha256"][1:]
    if kind == "size-mismatch":
        row["sizeBytes"] += 1
    if kind == "version-mismatch":
        doc["modelBundleVersion"] = "p2c-fixture-incompatible-version"
    for name in ROLE_FILES.values():
        if name == chosen and kind == "model-missing":
            continue
        if name == chosen and kind == "model-symlink":
            target = folder / "local-copy.onnx"
            shutil.copyfile(source / name, target)
            target.chmod(0o644)
            (folder / name).symlink_to(target.name)
        else:
            target = folder / name
            shutil.copyfile(source / name, target)
            target.chmod(0o644)
    manifest = folder / "manifest.json"
    manifest.write_text(json.dumps(doc, sort_keys=True) + "\n", encoding="utf-8")
    manifest.chmod(0o644)
    return True


@contextmanager
def disposable(
    image: str, model_copy: Path, token_file: Path, tag: str, configured: bool, *,
    cpus: str = "2", deadline_ms: str = "4500", log_config: Path | None = None,
):
    name = f"p2c-fault-{tag}-{uuid4().hex[:12]}"
    env = {
        "FACE_AUTH_MODEL_DIR": "/models",
        "FACE_AUTH_MANIFEST_PATH": "/models/manifest.json" if configured else "",
        "FACE_AUTH_MODEL_BUNDLE_VERSION": VERSIONS["modelBundleVersion"],
        "FACE_AUTH_POLICY_VERSION": VERSIONS["policyVersion"],
        "FACE_AUTH_PREPROCESS_VERSION": VERSIONS["preprocessVersion"],
        "FACE_AUTH_ORT_INTRA_OP_THREADS": "2",
        "FACE_AUTH_ORT_INTER_OP_THREADS": "1",
        "FACE_AUTH_MAX_INFLIGHT": "2",
        "FACE_AUTH_ANALYZE_TIMEOUT_MS": deadline_ms,
        "OMP_NUM_THREADS": "2",
        "OPENBLAS_NUM_THREADS": "2",
        "MKL_NUM_THREADS": "2",
    }
    extra = [item for pair in env.items() for item in ("--env", "=".join(pair))]
    command = []
    if log_config is not None:
        # The ordinary Uvicorn setup does not expose face_auth INFO. Change
        # only the fault container's logging, not the app or image.
        extra += ["--mount", f"type=bind,source={log_config},target=/p2c-logging.json,readonly"]
        command = [
            "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", str(PORT_INSIDE),
            "--workers", "1", "--no-access-log", "--log-config", "/p2c-logging.json",
        ]
    try:
        cid = docker(
            "run", "--detach", "--pull=never", "--name", name, "--label", "org.yixun.p2c=fault-control",
            "--user", "10001:10001", "--cpus", cpus, "--memory", "1536m", "--memory-swap", "1536m",
            "--pids-limit", "128", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
            "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=32m", "--env-file", str(token_file),
            "--mount", f"type=bind,source={model_copy},target=/models,readonly",
            "--publish", f"127.0.0.1::{PORT_INSIDE}", *extra, image, *command,
        )
        require(re.fullmatch(r"[0-9a-f]{64}", cid) is not None, "FAULT_CONTAINER_ID")
        mapping = docker("port", cid, f"{PORT_INSIDE}/tcp")
        check = re.fullmatch(r"127\.0\.0\.1:([0-9]{1,5})", mapping)
        require(check and int(check[1]) != PORT_INSIDE, "FAULT_LOOPBACK_MAPPING")
        yield cid, int(check[1])
    finally:
        # The random name is owned by this invocation; remove it even if the
        # server failed or Docker's run command timed out after creation.
        found = docker("ps", "-aq", "--filter", f"name=^/{name}$")
        if found:
            require(re.fullmatch(r"[0-9a-f]{12,64}", found) is not None, "FAULT_CLEANUP_ID")
            docker("rm", "-f", found)
        require(not docker("ps", "-aq", "--filter", f"name=^/{name}$"), "FAULT_CONTAINER_RETAINED")


def wait_for_http(port: int, token: str, *, ready: bool) -> None:
    until = monotonic() + 140
    while monotonic() < until:
        try:
            status, data, _ = request(token, "GET", HEALTH, port=port, timeout=2)
            require(status == 200 and json.loads(data) == {"status": "UP"}, "FAULT_HEALTH")
            status, data, _ = request(token, "GET", READY, port=port, timeout=3)
            require(status == (200 if ready else 503) and json.loads(data) ==
                    {"status": "READY" if ready else "NOT_READY"}, "FAULT_READINESS")
            return
        except (OSError, http.client.HTTPException):
            sleep(0.25)
    raise CheckFailure("FAULT_STARTUP_LIMIT")


def fixture(ident: str, *, long: bool = False, fast_reject: bool = False) -> tuple[bytes, str]:
    fields = metadata(ident)
    if fast_reject:
        fields["modelBundleVersion"] = "p2c-version-fixture"
    return multipart(fields, [jpeg(640, 480)] * 8 if long else [jpeg(320, 240)] * 3)


def probe(port: int, token: str) -> tuple[int, bytes, float]:
    body, typ = fixture("p2c-slot-probe", fast_reject=True)
    return request(token, "POST", ANALYZE, body, typ, port=port)


def wait_saturated(port: int, token: str) -> None:
    stop_at = monotonic() + 4
    while monotonic() < stop_at:
        response = probe(port, token)
        if response[0] == 503:
            server_reject(response, "FAULT_EXPECTED_SATURATION")
            return
        reject(response, 409, "VERSION_MISMATCH", "p2c-slot-probe", label="FAULT_PROBE_UNEXPECTED")
        sleep(0.02)
    raise CheckFailure("FAULT_SATURATION_NOT_OBSERVED")


def wait_released(port: int, token: str) -> float:
    started = monotonic()
    while monotonic() - started < 75:
        response = probe(port, token)
        if response[0] == 409:
            reject(response, 409, "VERSION_MISMATCH", "p2c-slot-probe", label="FAULT_RECOVERY_UNEXPECTED")
            return (monotonic() - started) * 1000
        server_reject(response, "FAULT_RECOVERY_STILL_SATURATED")
        sleep(0.15)
    raise CheckFailure("FAULT_WORKER_DID_NOT_RELEASE")


def prove_full_admission(port: int, token: str) -> bool:
    """Occupy both slots with protocol-only requests and complete both."""
    body, typ = fixture("p2c-recovered-two-lanes", fast_reject=True)
    conns = []
    try:
        for _ in range(2):
            conns.append(open_upload(port, token, body, typ))
        wait_saturated(port, token)
        for conn in conns:
            try:
                conn.sendall(body[64:])
            except BrokenPipeError:
                # An early rejection can close the connection before the
                # second write. Its already-received response is checked below.
                pass
        admitted = 0
        for conn in conns:
            result = http.client.HTTPResponse(conn)
            with result:
                result.begin()
                response = result.status, result.read(8193), 0
                if result.status == 503:
                    server_reject(response, "FAULT_RECOVERY_WORKER_HELD_SLOT")
                else:
                    reject(response, 409, "VERSION_MISMATCH", "p2c-recovered-two-lanes",
                           label="FAULT_TWO_LANES_NOT_RECOVERED")
                    admitted += 1
        return admitted == 2
    finally:
        for conn in conns:
            conn.close()


def run_timeout(cid: str, port: int, token: str) -> dict:
    def one(i: int) -> float:
        ident = f"p2c-timeout-{i}"
        body, typ = fixture(ident, long=True)
        response = request(token, "POST", ANALYZE, body, typ, port=port)
        reject(response, 503, "SERVICE_NOT_READY", ident, label="FAULT_TIMEOUT_NOT_OBSERVED")
        return response[2]

    with ThreadPoolExecutor(max_workers=2) as pool:
        elapsed = list(pool.map(one, range(2)))
    server_reject(probe(port, token), "FAULT_TIMEOUT_SLOT_RELEASED_EARLY")
    recovery = wait_released(port, token)
    # A first successful probe only proves one slot. Wait for the remaining
    # worker using a fresh pair of incomplete requests before claiming both.
    wait_for_recovered_capacity(port, token)
    require(docker("logs", cid).count("FACE_ANALYSIS_TIMEOUT") >= 2, "FAULT_TIMEOUT_LOG_MISSING")
    return {"status": 503, "requestIdEchoes": 2, "roundTripMs": elapsed, "slotStillOccupied": True,
            "firstRecoveryDelayMs": recovery, "recoveredCapacity": 2}


def wait_for_recovered_capacity(port: int, token: str) -> None:
    # Holding two unfinished streams makes admission overlap observable.
    # If one receives an early 503, another worker has not finished yet.
    stop_at = monotonic() + 30
    while monotonic() < stop_at:
        if prove_full_admission(port, token):
            return
        sleep(0.2)
    raise CheckFailure("FAULT_RECOVERY_FULL_CAPACITY_LIMIT")


def thread_count(cid: str) -> int:
    # Docker requires the PID column to filter the host ps rows. TID provides
    # separate evidence of threads even when they share the same process ID.
    data = docker("top", cid, "-Lo", "pid,tid").splitlines()
    require(len(data) >= 2 and data[0].split() == ["PID", "TID"], "FAULT_THREAD_OBSERVATION")
    rows = [line.split() for line in data[1:]]
    require(all(len(row) == 2 and all(field.isdecimal() for field in row) for row in rows),
            "FAULT_THREAD_OBSERVATION")
    require(len({pid for pid, _ in rows}) == 1 and len({tid for _, tid in rows}) == len(rows),
            "FAULT_THREAD_OBSERVATION")
    return len(rows)


def cancel_before_upload(port: int, token: str) -> dict:
    body, typ = fixture("p2c-cancel-upload")
    conns = []
    try:
        for _ in range(2):
            conns.append(open_upload(port, token, body, typ))
        wait_saturated(port, token)
    finally:
        for conn in conns:
            conn.close()
    recovery = wait_released(port, token)
    wait_for_recovered_capacity(port, token)
    return {"occupiedBeforeDisconnect": 2, "firstRecoveryDelayMs": recovery, "recoveredCapacity": 2}


def cancel_during_worker(cid: str, port: int, token: str) -> dict:
    # This is a fresh service: the two executor workers are first created
    # after these complete request bodies have entered native analysis.
    before = thread_count(cid)
    conns = []
    try:
        for i in range(2):
            body, typ = fixture(f"p2c-cancel-worker-{i}", long=True)
            conns.append(open_upload(port, token, body, typ, complete=True))
        limit = monotonic() + 5
        now = before
        while monotonic() < limit:
            now = thread_count(cid)
            if now >= before + 2:
                break
            sleep(0.025)
        require(now >= before + 2, "FAULT_WORKER_START_NOT_OBSERVED")
        server_reject(probe(port, token), "FAULT_WORKER_NOT_INFLIGHT_AT_DISCONNECT")
    finally:
        for conn in conns:
            conn.close()
    recovery = wait_released(port, token)
    wait_for_recovered_capacity(port, token)
    return {"completeUploads": 2, "workerThreadCountDeltaLowerBound": now - before,
            "occupiedBeforeDisconnect": 2, "firstRecoveryDelayMs": recovery, "recoveredCapacity": 2}


def run(image: str, models: Path, token_file: Path, scratch: Path, result: dict) -> None:
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", image) is not None, "FAULT_IMAGE_NOT_IMMUTABLE")
    require(models.absolute() == ROOT / "models" and models.resolve(strict=True) == models.absolute(),
            "FAULT_SOURCE_DIRECTORY")
    require(scratch.is_dir() and scratch.resolve() == scratch.absolute() and
            scratch.is_relative_to(ROOT / "build"), "FAULT_SCRATCH_DIRECTORY")
    require(not docker("ps", "-aq", "--filter", "label=org.yixun.p2c=fault-control"), "FAULT_ALREADY_PRESENT")
    require(docker("image", "inspect", "--format", "{{.Id}}", image) == image, "FAULT_IMAGE_ID")
    token = read_token(token_file)
    original, before = verified_manifest(models)
    try:
        with TemporaryDirectory(prefix="p2c-fault-", dir=scratch) as temp:
            base = Path(temp)
            for kind, marker in FAULTS.items():
                with TemporaryDirectory(prefix="copies-", dir=base) as case_dir:
                    folder = Path(case_dir) / "models"
                    configured = prepare(kind, models, folder, original)
                    with disposable(image, folder, token_file, kind, configured) as (cid, port):
                        wait_for_http(port, token, ready=False)
                        body, typ = fixture("p2c-not-ready")
                        server_reject(request(token, "POST", ANALYZE, body, typ, port=port), "FAULT_ANALYZE")
                        require(marker in docker("logs", cid), "FAULT_WRONG_STARTUP_LOG_CATEGORY")
                        result[kind] = {"health": 200, "ready": 503, "analyze": 503, "logCode": marker}
            folder = base / "healthy-copy"
            prepare("healthy", models, folder, original)
            log_config = base / "timeout-logging.json"
            log_config.write_text(json.dumps({
                "version": 1, "disable_existing_loggers": False,
                "handlers": {"marker": {"class": "logging.StreamHandler", "level": "INFO"}},
                "loggers": {"face_auth": {"level": "INFO", "handlers": ["marker"], "propagate": False}},
            }), encoding="utf-8")
            log_config.chmod(0o644)
            with disposable(image, folder, token_file, "timeout", True, cpus=TIMEOUT_CPU,
                            deadline_ms=TIMEOUT_MS, log_config=log_config) as (cid, port):
                wait_for_http(port, token, ready=True)
                result["timeout"] = {"cpus": float(TIMEOUT_CPU), "budgetMs": int(TIMEOUT_MS),
                                     **run_timeout(cid, port, token)}
            with disposable(image, folder, token_file, "cancel-upload", True) as (_, port):
                wait_for_http(port, token, ready=True)
                result["cancel-during-upload"] = cancel_before_upload(port, token)
            with disposable(image, folder, token_file, "cancel-worker", True, cpus=TIMEOUT_CPU) as (cid, port):
                wait_for_http(port, token, ready=True)
                result["cancel-during-worker"] = cancel_during_worker(cid, port, token)
    finally:
        require(verified_manifest(models)[1] == before, "FAULT_SOURCE_CHANGED")
        require(not docker("ps", "-aq", "--filter", "label=org.yixun.p2c=fault-control"),
                "FAULT_CONTAINER_RETAINED")
        result["cleanup"] = {"containers": 0, "sourceTreeUnchanged": True}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--models", type=Path, default=ROOT / "models")
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    args = parser.parse_args()
    results = {}
    try:
        run(args.image, args.models, args.token_file, args.scratch, results)
        out, rc = {"status": "PASS", "checks": results}, 0
    except CheckFailure as exc:
        out, rc = {"status": "FAIL", "checks": results, "error": str(exc)}, 1
    except Exception as exc:
        out, rc = {"status": "FAIL", "checks": results, "error": type(exc).__name__}, 1
    print(json.dumps(out, sort_keys=True))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
