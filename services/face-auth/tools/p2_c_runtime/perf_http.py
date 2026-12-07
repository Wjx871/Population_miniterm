"""Run preregistered P2-C CPU and NO_FACE measurements on the authorized Linux host."""

from argparse import ArgumentParser
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from itertools import count, repeat
from pathlib import Path
from threading import Barrier, Event
from time import monotonic, sleep
import http.client
import json
import os
import re
import subprocess
from uuid import uuid4

from http_checks import ANALYZE, READY, CheckFailure, jpeg, metadata, multipart, read_token, request
from perf_common import SPEC, PerfError, classify, distribution, read_spec
from perf_resource import ResourceSampler


def docker(*args: str, timeout: int = 30) -> str:
    try:
        proc = subprocess.run(["docker", *args], capture_output=True, timeout=timeout, check=False)
        if proc.returncode != 0:
            raise PerfError("PERF_DOCKER_COMMAND_FAILED")
        return proc.stdout.decode("utf-8").strip()
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        raise PerfError("PERF_DOCKER_COMMAND_FAILED") from None


def docker_state(name: str) -> tuple[int, int, bool]:
    # Inspect the permitted subset only. Full docker inspect contains secrets.
    pid, exit_code, oom = docker("inspect", "--format", "{{.State.Pid}} {{.State.ExitCode}} {{.State.OOMKilled}}", name).split()
    return int(pid), int(exit_code), oom == "true"


def save(path: Path, report: dict) -> None:
    with path.open("x", encoding="utf-8", newline="\n") as f:
        json.dump(report, f, ensure_ascii=True, sort_keys=True, indent=2, allow_nan=False)
        f.write("\n")


def run_temp(args, spec: dict, label: str, fn, *, bench: str | None = None) -> tuple[dict, dict]:
    name = "p2c-perf-" + uuid4().hex[:16]
    runtime = spec["runtime"]
    mounts = ["--mount", f"type=bind,src={args.models},dst=/models,readonly"]
    cases = [
        "--pull=never", "--detach", "--name", name, "--user", "10001:10001", "--read-only",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=32m", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        "--cpus", str(runtime["cpus"]), "--memory", f"{runtime['memory_mib']}m",
        "--memory-swap", f"{runtime['memory_swap_mib']}m", "--pids-limit", str(runtime["pids_limit"]),
        *mounts,
    ]
    env = {
        "FACE_AUTH_MODEL_DIR": "/models", "FACE_AUTH_MANIFEST_PATH": "/models/manifest.json",
        "FACE_AUTH_MODEL_BUNDLE_VERSION": "r02-bundle-v1", "FACE_AUTH_POLICY_VERSION": "r02-policy-v1",
        "FACE_AUTH_PREPROCESS_VERSION": "r02-bgr112-sface-minifas80-v1",
        "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "2", "MKL_NUM_THREADS": "2",
        "FACE_AUTH_ORT_INTRA_OP_THREADS": str(runtime["ort_intra_threads"]),
        "FACE_AUTH_ORT_INTER_OP_THREADS": str(runtime["ort_inter_threads"]),
        "FACE_AUTH_MAX_INFLIGHT": str(runtime["max_inflight"]),
        "FACE_AUTH_ANALYZE_TIMEOUT_MS": str(runtime["analyze_timeout_ms"]),
    }
    for k, v in env.items():
        cases.extend(("--env", k + "=" + v))
    tool_dir = SPEC.parent.resolve(strict=True)
    if bench is None:
        cases.extend(("--publish", "127.0.0.1::8870", "--env-file", str(args.token_file), args.image))
    else:
        cases.extend((
            "--network=none", "--mount", f"type=bind,src={tool_dir},dst=/tools,readonly",
            "--env", "PYTHONPATH=/srv/face-auth",
            "--entrypoint", "/opt/venv/bin/python", args.image, "-B", "/tools/bench_models.py",
            "--spec-sha256", args.spec_sha256,
        ))
        if bench == "load-only":
            cases.append("--load-only")

    sampled = None
    started = monotonic()
    cid = docker("run", *cases)
    if not re.fullmatch(r"[0-9a-f]{64}", cid):
        # Only the name allocated by this tool is eligible for cleanup.
        docker("rm", "-f", name)
        raise PerfError("PERF_CONTAINER_ID_INVALID")
    try:
        pid, _, _ = docker_state(cid)
        if pid <= 0:
            raise PerfError("PERF_CONTAINER_ENDED_BEFORE_SAMPLING")
        sampled = ResourceSampler(pid, args.output, spec["metrics"]["sample_interval_seconds"],
                                  spec["stop_limits"], short=(bench is not None))
        sampled.start()
        result = fn(cid, started, sampled)
        sampled.check()
    finally:
        try:
            if sampled is not None:
                resources = sampled.close(args.output / f"{label}.csv")
                save(args.output / f"{label}-resources.json", resources)
        finally:
            docker("rm", "-f", cid)
    return result, resources


def ready_on(port: int, token: str, timeout: float = 2.) -> bool:
    status, raw, _ = request(token, "GET", READY, port=port, timeout=timeout)
    try:
        return status == 200 and json.loads(raw) == {"status": "READY"}
    except (ValueError, TypeError):
        return False


def boot_readiness(cid: str, started: float, sample: ResourceSampler, spec: dict, token: str) -> dict:
    line = docker("port", cid, "8870/tcp")
    m = re.fullmatch(r"127\.0\.0\.1:([0-9]{1,5})", line)
    if not m:
        raise PerfError("PERF_TEMPORARY_PORT_INVALID")
    port = int(m[1])
    cfg = spec["cold_start"]
    while monotonic() - started < cfg["maximum_seconds"]:
        sample.check()
        try:
            if ready_on(port, token, timeout=.25):
                return {"wall_ms": (monotonic() - started) * 1000}
            raise PerfError("PERF_COLD_START_NOT_READY")
        except (OSError, http.client.HTTPException):
            sleep(cfg["ready_poll_ms"] / 1000)
    raise PerfError("PERF_COLD_START_DEADLINE")


def bench_result(cid: str, started: float, sample: ResourceSampler, spec_hash: str) -> dict:
    while monotonic() - started < 120:
        sample.check()
        pid, exit_code, oom = docker_state(cid)
        if pid == 0:
            if exit_code != 0 or oom:
                raise PerfError("PERF_MODEL_CONTAINER_FAILED_OR_OOM")
            rows = []
            for line in docker("logs", cid).splitlines():
                try:
                    item = json.loads(line)
                except ValueError:
                    continue
                if type(item) is dict and "status" in item:
                    rows.append(item)
            if len(rows) != 1 or rows[0].get("status") != "PASS" or rows[0].get("spec_sha256") != spec_hash:
                raise PerfError("PERF_MODEL_RECEIPT_INVALID")
            return rows[0]
        sleep(.15)
    raise PerfError("PERF_MODEL_DEADLINE")


def classify_stats(results: list[tuple[str, float]]) -> dict:
    classes = ("no_face", "overload", "timeout", "transport_error", "unexpected")
    grouped = {k: [t for reason, t in results if reason == k] for k in classes}
    return {"all": distribution([t for _, t in results]), "classes": {k: distribution(grouped[k]) for k in classes}}


def analyzer(token: str, frames_wh: list[int], *, phase: str):
    frames, w, h = frames_wh
    picture = jpeg(w, h)
    sequence = count(1)

    def one(barrier: Barrier | None = None) -> tuple[str, float]:
        request_id = f"p2cperf-{phase}-{frames}-{w}-{next(sequence):07d}"
        body, mime = multipart(metadata(request_id), repeat(picture, frames))
        if barrier is not None:
            barrier.wait(timeout=8)
        started = monotonic()
        try:
            status, content, took = request(token, "POST", ANALYZE, body, mime, port=8870)
        except (OSError, http.client.HTTPException, CheckFailure):
            return "transport_error", (monotonic() - started) * 1000
        return classify(status, content, request_id), took

    return one


def waves(pool, one, total: int, concurrency: int, sampler: ResourceSampler) -> list[tuple[str, float]]:
    if total % concurrency != 0:
        raise PerfError("PERF_WAVE_SIZE_NOT_EXACT")
    result = []
    for _ in range(total // concurrency):
        sampler.check()
        barrier = Barrier(concurrency)
        futures = [pool.submit(one, barrier) for _ in range(concurrency)]
        batch = [f.result() for f in futures]
        result.extend(batch)
        if not accepted(batch, concurrency):
            break
    return result


def accepted(results, concurrency: int) -> bool:
    allow = {"no_face", "overload"} if concurrency == 4 else {"no_face"}
    return all(label in allow for label, _ in results)


def http_matrix(args, token: str, spec: dict, sampler: ResourceSampler) -> list[dict]:
    cfg = spec["http"]
    reports = []
    for triple in cfg["case_frames_wh"]:
        one = analyzer(token, triple, phase="matrix")
        for concurrency in cfg["concurrency_levels"]:
            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                warm = waves(pool, one, cfg["warmups_per_cell"], concurrency, sampler)
                if not accepted(warm, concurrency):
                    save(args.output / "http-warmup-failure.json", {"frames_wh": triple, "concurrency": concurrency,
                                                                  "warmup": classify_stats(warm)})
                    raise PerfError("PERF_HTTP_WARMUP_UNEXPECTED")
                measured = waves(pool, one, cfg["samples_per_cell"], concurrency, sampler)
            row = {"frames_wh": triple, "concurrency": concurrency, "warmup": classify_stats(warm),
                   "measurements": classify_stats(measured)}
            label = f"http-{triple[0]}x{triple[1]}x{triple[2]}-c{concurrency}"
            save(args.output / f"{label}.json", row)
            if not accepted(measured, concurrency) or not any(k == "no_face" for k, _ in measured):
                raise PerfError("PERF_HTTP_UNEXPECTED")
            if concurrency == 4 and not any(k == "overload" for k, _ in measured):
                raise PerfError("PERF_EXCESS_LOAD_NOT_OBSERVED")
            reports.append(row)
    return reports


def sustained(args, token: str, spec: dict, sampler: ResourceSampler) -> dict:
    cfg = spec["sustained"]
    one = analyzer(token, cfg["frames_wh"], phase="sustained")
    width = cfg["concurrency"]
    halted = Event()

    def worker(deadline: float):
        rows = []
        while monotonic() < deadline and not halted.is_set() and not sampler.errors.is_set():
            row = one()
            rows.append(row)
            if row[0] != "no_face":
                halted.set()
        return rows

    with ThreadPoolExecutor(max_workers=width) as pool:
        warm = waves(pool, one, cfg["warmup_requests"], width, sampler)
        if not accepted(warm, width):
            save(args.output / "sustained-warmup-failure.json", {"measurements": classify_stats(warm)})
            raise PerfError("PERF_SUSTAINED_WARMUP_UNEXPECTED")
        start = monotonic()
        end_at = start + cfg["seconds"]
        tasks = [pool.submit(worker, end_at) for _ in range(width)]
        rows = [row for task in tasks for row in task.result()]
        seconds = monotonic() - start
        counts = Counter(key for key, _ in rows)
        errors = len(rows) - counts["no_face"]
        result = {"frames_wh": cfg["frames_wh"], "concurrency": width, "wall_seconds_including_drain": seconds,
                  "starts_window_seconds": cfg["seconds"], "measurements": classify_stats(rows),
                  "completed_requests_per_second": len(rows) / seconds, "warmup": classify_stats(warm),
                  "unexpected_rate": errors / len(rows) if rows else None,
                  "recovery": None}
        if sampler.errors.is_set() or halted.is_set() or seconds < cfg["seconds"] or not rows:
            save(args.output / "sustained-failure.json", result)
            sampler.check()
            raise PerfError("PERF_SUSTAINED_UNEXPECTED")
        recovery = waves(pool, one, cfg["recovery_requests"], width, sampler)
        result["recovery"] = classify_stats(recovery)
        save(args.output / "sustained.json", result)
        if not accepted(recovery, width) or not ready_on(8870, token):
            raise PerfError("PERF_RECOVERY_FAILED")
        return result


def measured_active(args, spec: dict, label: str, fn):
    pid, _, oom = docker_state(args.container)
    if pid <= 0 or oom:
        raise PerfError("PERF_SERVICE_NOT_RUNNING")
    sampler = ResourceSampler(pid, args.output, spec["metrics"]["sample_interval_seconds"], spec["stop_limits"])
    try:
        sampler.start()
        body = fn(sampler)
        sampler.check()
    finally:
        rest = sampler.close(args.output / f"{label}.csv")
        save(args.output / f"{label}-resources.json", rest)
    return {"results": body, "resources": rest}


def run(args, spec: dict, token: str) -> dict:
    if not ready_on(8870, token):
        raise PerfError("PERF_ACTIVE_SERVICE_NOT_READY")
    result = {}
    load = lambda cid, started, sampled: bench_result(cid, started, sampled, args.spec_sha256)
    if args.phase in {"all", "cold"}:
        boots, loads = [], []
        for i in range(spec["cold_start"]["samples"]):
            b, br = run_temp(args, spec, f"cold-http-{i+1}", lambda cid, started, sample: boot_readiness(cid, started, sample, spec, token))
            native, nr = run_temp(args, spec, f"cold-assets-{i+1}", load, bench="load-only")
            boots.append({**b, "resources": br})
            loads.append({**native, "resources": nr})
            save(args.output / f"cold-pair-{i+1}.json", {"http_ready": boots[-1], "assets": loads[-1]})
        result["cold"] = {"ready": distribution([r["wall_ms"] for r in boots]),
                          "load_only": distribution([r["load_ms"] for r in loads]), "samples": {"boots": boots, "loads": loads}}
    if args.phase in {"all", "micro"}:
        model, resources = run_temp(args, spec, "microbench", load, bench="micro")
        result["microbench"] = {**model, "resources": resources}
        save(args.output / "microbench.json", result["microbench"])
    if args.phase in {"all", "http"}:
        result["http"] = measured_active(args, spec, "http-matrix", lambda s: http_matrix(args, token, spec, s))
    if args.phase in {"all", "sustained"}:
        result["sustained"] = measured_active(args, spec, "sustained", lambda s: sustained(args, token, spec, s))
    if not ready_on(8870, token):
        raise PerfError("PERF_ACTIVE_SERVICE_DID_NOT_RECOVER")
    return result


def main() -> int:
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--spec-sha256", required=True)
    parser.add_argument("--image", required=True, help="Exact immutable P2-C runtime image ID")
    parser.add_argument("--container", required=True, help="Official loopback runtime container name or ID")
    parser.add_argument("--models", required=True, type=Path)
    parser.add_argument("--token-file", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path, help="New evidence directory (must not exist)")
    parser.add_argument("--phase", choices=("all", "cold", "micro", "http", "sustained"), default="all")
    args = parser.parse_args()
    os.umask(0o077)
    output_started = False
    try:
        spec = read_spec(SPEC, args.spec_sha256)
        if (not re.fullmatch(r"sha256:[0-9a-f]{64}", args.image)
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", args.container)
                or not args.models.is_absolute() or args.models != args.models.resolve(strict=True)
                or "," in str(args.models) or "," in str(SPEC.parent.resolve(strict=True))):
            raise PerfError("PERF_HOST_ARGUMENT_INVALID")
        if docker("inspect", "--format", "{{.Image}}", args.container) != args.image:
            raise PerfError("PERF_OFFICIAL_IMAGE_MISMATCH")
        if docker("port", args.container, "8870/tcp") != "127.0.0.1:8870":
            raise PerfError("PERF_OFFICIAL_LOOPBACK_BIND_MISMATCH")
        token = read_token(args.token_file)
        args.output.mkdir(mode=0o700)
        output_started = True
        result = run(args, spec, token)
        out = {"status": "PASS", "spec_sha256": args.spec_sha256, "runtime_image": args.image, "phase": args.phase, **result}
        save(args.output / "perf-receipt.json", out)
        print(json.dumps({"status": "PASS", "spec_sha256": args.spec_sha256, "phase": args.phase}, sort_keys=True))
        return 0
    except (PerfError, CheckFailure) as error:
        failure = {"status": "FAIL", "reason": str(error)}
    except Exception:
        failure = {"status": "FAIL", "reason": "PERF_EXECUTION_FAILED"}
    if output_started:
        save(args.output / "perf-failure.json", failure)
    print(json.dumps(failure, sort_keys=True))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
