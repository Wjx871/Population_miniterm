"""Verify SIGKILL fail-closed behavior in two disposable P2-C.1 containers."""

import argparse
from contextlib import ExitStack, contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import select
import stat
from time import monotonic, sleep
from uuid import uuid4

from check_runtime import CMD, ENV, MEMORY, NAME, ROOT, audit, command
from fault_checks import checksum, docker, fixture, verified_manifest, wait_saturated
from http_checks import (
    ANALYZE, HEALTH, READY, CheckFailure, jpeg, metadata, multipart, open_upload,
    read_token, reject, request, require,
)


IMAGE = "sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d"
MODEL_DIR = ROOT / "models"
TOKEN_FILE = ROOT / "deploy/p2-c/.env.runtime"
APPROVED = {
    "face_detection_yunet_2023mar.onnx": (232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    "face_recognition_sface_2021dec.onnx": (38696353, "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
    "minifasnet_v1se.onnx": (1742705, "6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5"),
    "minifasnet_v2.onnx": (1743537, "be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe"),
    "manifest.json": (1708, "02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5"),
}
LABEL = "org.yixun.p2c1"
INTERRUPTIONS = (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError, http.client.IncompleteRead)
TMPFS = "rw,noexec,nosuid,nodev,size=32m,mode=1777"


def ms(start: float) -> float:
    return round((monotonic() - start) * 1000, 3)


def record_http(status: int | None, body: bytes, request_id: str | None = None) -> dict:
    try:
        value = json.loads(body)
    except (ValueError, UnicodeError):
        value = None
    return {
        "status": status, "outcome": "HTTP", "idEcho": request_id is not None
        and isinstance(value, dict) and value.get("requestId") == request_id,
        "embeddingPresent": re.search(rb'"embedding"\s*:', body) is not None
        or isinstance(value, dict) and "embedding" in value,
    }


def worker_delta(before, after) -> list[int]:
    return sorted(set(after) - set(before))


def validate_interrupted(results: list[dict]) -> None:
    if len(results) != 2 or not all(
        row.get("status") is None and row.get("embeddingPresent") is False
        and row.get("outcome") in {exc.__name__ for exc in INTERRUPTIONS} for row in results
    ):
        raise ValueError("INFLIGHT_NOT_INTERRUPTED")


def check_exit(state: dict, restart_count: int) -> dict:
    if (state.get("Running") is not False or type(state.get("ExitCode")) is not int
            or state["ExitCode"] != 137 or state.get("OOMKilled") is not False
            or type(restart_count) is not int or restart_count != 0):
        raise ValueError("NOT_A_SIGKILL_WITHOUT_RESTART")
    return {"exitCode": 137, "running": False, "oomKilled": False, "restartCount": 0}


def model_identity() -> dict:
    directory = MODEL_DIR.lstat()
    require(MODEL_DIR.resolve() == MODEL_DIR and stat.S_ISDIR(directory.st_mode)
            and (directory.st_uid, directory.st_gid, stat.S_IMODE(directory.st_mode)) == (0, 0, 0o755),
            "CRASH_MODEL_DIRECTORY")
    _, actual = verified_manifest(MODEL_DIR)
    require(actual == APPROVED, "CRASH_UNAPPROVED_ASSETS")
    for filename in actual:
        desc = (MODEL_DIR / filename).lstat()
        require(stat.S_ISREG(desc.st_mode) and (desc.st_uid, desc.st_gid, stat.S_IMODE(desc.st_mode)) == (0, 0, 0o644),
                "CRASH_MODEL_MODE")
    return {name: {"bytes": size, "sha256": digest, "mode": "0644", "owner": "root:root"}
            for name, (size, digest) in sorted(actual.items())}


def archive_identity() -> dict:
    snapshots = {}
    for folder in ("p2-b2", "p2-c"):
        base = ROOT / "evidence" / folder
        require(base.is_dir() and base.resolve() == base, "CRASH_ARCHIVE_MISSING")
        rows = {}
        for path in sorted([base, *base.rglob("*")]):
            mode = path.lstat().st_mode
            require(stat.S_ISDIR(mode) or stat.S_ISREG(mode), "CRASH_ARCHIVE_UNEXPECTED_ENTRY")
            rows[path.relative_to(base).as_posix()] = [stat.S_IMODE(mode), checksum(path) if stat.S_ISREG(mode) else None]
        count = sum(row[1] is not None for row in rows.values())
        if folder == "p2-c":
            require(count == 42 and rows.get("sha256-index.json") == [
                0o440, "ac295588a0eb4e1ca38c5a41cf19c3c850cd52550b1042da4eaf600204b84d01",
            ], "CRASH_P2C_ARCHIVE_BASELINE")
        snapshots[folder] = {"files": count, "treeSha256": hashlib.sha256(
            json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()).hexdigest()}
    return snapshots


def inspect(target: str) -> dict:
    return json.loads(docker("inspect", target))[0]


def state_snapshot(data: dict) -> dict:
    return {"id": data["Id"], "startedAtUtc": data["State"]["StartedAt"], "pid": data["State"]["Pid"]}


def no_writes_and_log_markers(cid: str, token: str) -> dict:
    require(not docker("diff", cid), "CRASH_WRITABLE_LAYER_CHANGED")
    tmp_count = docker("exec", cid, "/opt/venv/bin/python", "-B", "-c",
                       "from pathlib import Path; print(sum(1 for _ in Path('/tmp').iterdir()))")
    require(tmp_count == "0", "CRASH_TMP_NOT_EMPTY")
    proc = command("docker", "logs", cid)
    log = proc.stdout + proc.stderr
    require(token.encode() not in log and not re.search(
        rb'traceback|embedding|data:image|\xff\xd8\xff|"(?:POST|GET) /|Content-Disposition:|'
        rb'FACE_ASSET_VERIFICATION_FAILED|FACE_CPU_RUNTIME_INITIALIZATION_FAILED|FACE_ASSET_MANIFEST_NOT_CONFIGURED',
        log, re.IGNORECASE), "CRASH_LOG_PRIVACY_OR_STARTUP_FAILURE")
    return {"diffLines": 0, "tmpEntries": 0, "logLines": len(log.splitlines()), "logPrivacy": True,
            "startupCompleteMarkers": log.count(b"Application startup complete."),
            "startupWaitMarkers": log.count(b"Waiting for application startup.")}


def official_snapshot(token: str) -> dict:
    audit(IMAGE, TOKEN_FILE)  # Also enforces sole container and public TCP/22.
    return {**state_snapshot(inspect(NAME)), **no_writes_and_log_markers(NAME, token),
            "health": "UP", "ready": "READY", "otherContainers": 0, "publicTcpPorts": [22]}


@contextmanager
def disposable(tag: str, token: str, receipt: dict):
    require(tag in {"idle", "inflight"}, "CRASH_BAD_SCENARIO")
    name = f"yixun-face-auth-p2-c1-crash-{tag}-{uuid4().hex[:10]}"
    options = [item for field, value in ENV.items() for item in ("--env", f"{field}={value}")]
    cid = docker(
        "create", "--name", name, "--label", f"{LABEL}={tag}", "--pull=never", "--restart=no",
        "--user", "10001:10001", "--cpus", "2", "--memory", "1536m", "--memory-swap", "1536m",
        "--pids-limit", "128", "--read-only", "--tmpfs", f"/tmp:{TMPFS}", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--env-file", str(TOKEN_FILE),
        "--mount", f"type=bind,source={MODEL_DIR},target=/models,readonly",
        "--publish", "127.0.0.1::8870/tcp", *options, IMAGE, *CMD,
    )
    require(re.fullmatch(r"[0-9a-f]{64}", cid) is not None, "CRASH_TEMP_CONTAINER_ID")
    try:
        data = inspect(cid)
        cfg, host = data["Config"], data["HostConfig"]
        env = dict(item.split("=", 1) for item in cfg["Env"])
        require(data["Name"] == "/" + name and cfg["Labels"].get(LABEL) == tag and data["Image"] == IMAGE
                and cfg["User"] == "10001:10001" and cfg["Cmd"] == CMD
                and all(env.get(key) == value for key, value in ENV.items())
                and env.get("FACE_AUTH_INTERNAL_TOKEN") == token, "CRASH_TEMP_IDENTITY")
        require(host["RestartPolicy"]["Name"] == "no" and data["RestartCount"] == 0
                and host["ReadonlyRootfs"] and host["CapDrop"] == ["ALL"]
                and "no-new-privileges:true" in host["SecurityOpt"]
                and host["NanoCpus"] == 2_000_000_000 and host["Memory"] == host["MemorySwap"] == MEMORY
                and host["PidsLimit"] == 128 and set(host["Tmpfs"]["/tmp"].split(",")) == set(TMPFS.split(",")),
                "CRASH_TEMP_LIMITS")
        require(len(data["Mounts"]) == 1 and data["Mounts"][0]["Type"] == "bind"
                and data["Mounts"][0]["Source"] == str(MODEL_DIR)
                and data["Mounts"][0]["Destination"] == "/models" and not data["Mounts"][0]["RW"],
                "CRASH_TEMP_MODEL_MOUNT")
        require(host["PortBindings"] == {"8870/tcp": [{"HostIp": "127.0.0.1", "HostPort": ""}]},
                "CRASH_TEMP_PORT_REQUEST")
        receipt.update({"container": name, "containerId": cid, "restartPolicy": "no", "runtimeConfigVerified": True})
        yield cid
    finally:
        # Only the immutable ID returned by this invocation's docker create.
        docker("rm", "-f", cid)
        receipt["temporaryContainerRemoved"] = True


def start_and_wait(cid: str, token: str) -> tuple[int, dict]:
    start = monotonic()
    docker("start", cid)
    launch = ms(start)
    data = inspect(cid)
    endpoints = data["NetworkSettings"]["Ports"]["8870/tcp"]
    require(len(endpoints) == 1 and endpoints[0]["HostIp"] == "127.0.0.1", "CRASH_LOOPBACK_ONLY")
    port = int(endpoints[0]["HostPort"])
    require(port >= 1024 and port != 8870, "CRASH_NOT_INDEPENDENT_PORT")
    marks = {}
    for route, status, label in ((HEALTH, "UP", "health"), (READY, "READY", "ready")):
        while monotonic() - start < 25:
            try:
                code, payload, _ = request(token, "GET", route, port=port, timeout=1)
            except (OSError, http.client.RemoteDisconnected):
                sleep(0.02)
                continue
            require(code == 200 and json.loads(payload) == {"status": status}, "CRASH_START_PROBE")
            marks[label] = {"http": code, "state": status, "msSinceDockerStart": ms(start)}
            break
        require(label in marks, "CRASH_STARTUP_DEADLINE")
    return port, {**state_snapshot(data), "loopbackPort": port, "dockerStartMs": launch, **marks}


def resources(pid: int) -> dict:
    status = Path(f"/proc/{pid}/status")
    mem = re.search(r"^MemAvailable:\s+(\d+) kB$", Path("/proc/meminfo").read_text(), re.MULTILINE)
    try:
        rss = re.search(r"^VmRSS:\s+(\d+) kB$", status.read_text(), re.MULTILINE) if status.exists() else None
    except OSError:
        rss = None
    require(mem is not None, "CRASH_RESOURCE_UNAVAILABLE")
    space = os.statvfs(ROOT)
    return {"hostMemAvailableKiB": int(mem[1]), "diskAvailableBytes": space.f_frsize * space.f_bavail,
            "residentKiB": int(rss[1]) if rss else None}


def tids(pid: int) -> set[int]:
    return {int(row.name) for row in Path(f"/proc/{pid}/task").iterdir() if row.name.isdecimal()}


def read_after_kill(conn, ident: str) -> dict:
    status = None
    try:
        with http.client.HTTPResponse(conn) as response:
            response.begin()
            status = response.status
            return record_http(status, response.read(8193), ident)
    except (*INTERRUPTIONS, OSError) as exc:
        partial = exc.partial if isinstance(exc, http.client.IncompleteRead) else b""
        return {**record_http(status, partial, ident), "outcome": type(exc).__name__}


def kill_inflight(cid: str, pid: int, port: int, token: str, receipt: dict) -> None:
    # Before any POST this process has no executor workers. Valid complete
    # bodies are the only route to executor.submit in the frozen application.
    before = tids(pid)
    with ExitStack() as stack:
        requests = [(f"p2c1-crash-{i}", fixture(f"p2c1-crash-{i}", long=True)) for i in range(2)]
        conns = [stack.enter_context(open_upload(port, token, *value)) for _, value in requests]
        # Confirm overlap before completing the uploads. That observation does
        # not count as execution evidence; it only confirms both slots are held.
        wait_saturated(port, token)
        stamp = monotonic()
        sent = []
        for conn, (_, (payload, _)) in zip(conns, requests, strict=True):
            conn.sendall(payload[64:])
            sent.append(ms(stamp))
        deadline = monotonic() + 1
        workers = []
        while monotonic() < deadline:
            workers = worker_delta(before, tids(pid))
            if len(workers) >= 2:
                break
            if select.select(conns, [], [], 0.002)[0]:
                break
        receipt["workerWitness"] = {
            "completeUploads": len(sent), "completeUploadMs": sent,
            "baselineThreads": len(before), "newThreads": len(workers), "observationMs": ms(stamp),
        }
        receipt["resourcesDuringAnalysis"] = resources(pid)
        require(len(workers) >= 2 and not select.select(conns, [], [], 0)[0], "CRASH_INFLIGHT_WINDOW_MISSED")
        receipt["workerWitness"]["noResponseBytesBeforeKill"] = True
        receipt["workerWitness"]["killCommandIssuedMs"] = ms(stamp)
        docker("kill", "--signal=SIGKILL", cid)
        receipt["workerWitness"]["killCommandReturnedMs"] = ms(stamp)
        receipt["interruptedRequests"] = [
            read_after_kill(conn, ident) for conn, (ident, _) in zip(conns, requests, strict=True)
        ]
        validate_interrupted(receipt["interruptedRequests"])


def probe_down(port: int, token: str, receipt: dict) -> None:
    for path, key in ((HEALTH, "health"), (READY, "ready")):
        try:
            status, _, _ = request(token, "GET", path, port=port, timeout=1)
        except (ConnectionRefusedError, ConnectionResetError, http.client.RemoteDisconnected) as exc:
            receipt[key] = type(exc).__name__
        else:
            receipt[key] = f"HTTP_{status}"
            raise CheckFailure("CRASH_SERVICE_STILL_LISTENING")


def recovery_requests(port: int, token: str, test_excess: bool) -> dict:
    ident = "p2c1-recovered-single"
    body, typ = fixture(ident)
    r = request(token, "POST", ANALYZE, body, typ, port=port)
    reject(r, 422, "NO_FACE", ident, label="CRASH_SINGLE_RECOVERY")
    with ExitStack() as stack:
        conns = []
        for i in range(2):
            ident = f"p2c1-recovered-slot-{i}"
            body, typ = multipart(metadata(ident), [jpeg(640, 480)] * 8)
            conns.append((ident, body, stack.enter_context(open_upload(port, token, body, typ))))
        if test_excess:
            # Completion of sendall does not mean the server has admitted
            # both partial uploads yet. Wait for the same 503 invariant.
            wait_saturated(port, token)
        for _, payload, conn in conns:
            conn.sendall(payload[64:])
        for ident, _, conn in conns:
            with http.client.HTTPResponse(conn) as response:
                response.begin()
                reject((response.status, response.read(8193), 0), 422, "NO_FACE", ident, label="CRASH_DUAL_RECOVERY")
    report = {"single": 422, "concurrent": [422, 422], "requestIdEchoes": 3, "embeddingPresent": False}
    if test_excess:
        final_id = "p2c1-recovered-post-overload"
        body, typ = fixture(final_id)
        reject(request(token, "POST", ANALYZE, body, typ, port=port), 422, "NO_FACE", final_id,
               label="CRASH_POST_OVERLOAD_RECOVERY")
        report.update({"excess": 503, "serverTraceId": True, "afterExcess": 422, "requestIdEchoes": 4})
    return report


def scenario(tag: str, token: str, receipt: dict) -> None:
    with disposable(tag, token, receipt) as cid:
        port, started = start_and_wait(cid, token)
        receipt["initialStart"] = started
        baseline = no_writes_and_log_markers(cid, token)
        require(baseline["startupCompleteMarkers"] == baseline["startupWaitMarkers"] == 1,
                "CRASH_INITIAL_START_MARKER")
        receipt["beforeKill"] = {**baseline, "resources": resources(started["pid"])}
        if tag == "idle":
            docker("kill", "--signal=SIGKILL", cid)
        else:
            kill_inflight(cid, started["pid"], port, token, receipt)
        receipt["killCommandExit"] = 0
        state = inspect(cid)
        receipt["forcedExit"] = check_exit(state["State"], state["RestartCount"])
        receipt["downProbes"] = {}
        probe_down(port, token, receipt["downProbes"])
        still_down = inspect(cid)
        check_exit(still_down["State"], still_down["RestartCount"])
        require(still_down["State"]["StartedAt"] == started["startedAtUtc"], "CRASH_AUTOMATIC_RESTART")
        new_port, restarted = start_and_wait(cid, token)
        receipt["manualStart"] = restarted
        require(restarted["startedAtUtc"] != started["startedAtUtc"] and restarted["pid"] != started["pid"],
                "CRASH_NEW_PROCESS_NOT_OBSERVED")
        receipt["afterRestart"] = recovery_requests(new_port, token, tag == "inflight")
        after = no_writes_and_log_markers(cid, token)
        require(after["startupCompleteMarkers"] == after["startupWaitMarkers"] == 2,
                "CRASH_MANUAL_START_MARKER")
        receipt["final"] = {**after, "resources": resources(restarted["pid"])}


def run(report: dict) -> None:
    require(docker("image", "inspect", "--format", "{{.Id}}", IMAGE) == IMAGE, "CRASH_RUNTIME_IMAGE_ID")
    token = read_token(TOKEN_FILE)
    report["officialBefore"] = official_snapshot(token)
    report["modelsBefore"] = model_identity()
    report["archivesBefore"] = archive_identity()
    try:
        for tag in ("idle", "inflight"):
            report[tag] = {}
            scenario(tag, token, report[tag])
    finally:
        report["officialAfter"] = official_snapshot(token)
        report["modelsAfter"] = model_identity()
        report["archivesAfter"] = archive_identity()
        for element in ("official", "models", "archives"):
            require(report[element + "After"] == report[element + "Before"], "CRASH_PROTECTED_STATE_CHANGED")


def main() -> int:
    argparse.ArgumentParser(description=__doc__).parse_args()
    report = {"image": IMAGE}
    try:
        run(report)
    except CheckFailure as exc:
        report.update(status="FAIL", error=str(exc))
    except ValueError as exc:
        fixed_errors = {"INFLIGHT_NOT_INTERRUPTED", "NOT_A_SIGKILL_WITHOUT_RESTART"}
        report.update(status="FAIL", error=str(exc) if str(exc) in fixed_errors else "ValueError")
    except Exception as exc:
        report.update(status="FAIL", error=type(exc).__name__)
    else:
        report["status"] = "PASS"
    print(json.dumps(report, indent=2, sort_keys=True))
    return int(report["status"] != "PASS")


if __name__ == "__main__":
    raise SystemExit(main())
