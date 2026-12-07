"""Pure helpers for the hashed P2-C performance specification."""

from hashlib import sha256
from math import ceil, isfinite
from pathlib import Path
import hmac
import json
import re


SPEC = Path(__file__).with_name("perf_spec.json")
OPERATIONS = (
    "yunet_320x240", "yunet_640x480", "sface_112x112_l2", "minifasnet_v1se",
    "minifasnet_v2", "minifasnet_dual_fusion",
)
RESOURCE_FIELDS = (
    "sample_seconds", "cpu_usage_usec", "cpu_percent", "cgroup_memory_bytes", "rss_kib",
    "host_available_kib", "disk_free_bytes", "host_steal_percent", "oom_kills",
)


class PerfError(RuntimeError):
    """Stable operational error code, never a request or credential."""


def quantity(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def read_spec(path: Path, expected_hash: str) -> dict:
    source = path.read_bytes()
    if not re.fullmatch(r"[0-9a-f]{64}", expected_hash) or not hmac.compare_digest(sha256(source).hexdigest(), expected_hash):
        raise PerfError("PERF_SPEC_HASH_MISMATCH")

    def unique(pairs: list[tuple[str, object]]) -> dict:
        data: dict[str, object] = {}
        for key, value in pairs:
            if key in data:
                raise PerfError("PERF_SPEC_DUPLICATE_KEY")
            data[key] = value
        return data

    spec = json.loads(source, object_pairs_hook=unique)
    runtime, cold, micro, http, duration, metrics, limits = (
        spec[key] for key in ("runtime", "cold_start", "microbench", "http", "sustained", "metrics", "stop_limits")
    )
    if not (
        spec["spec_id"] == "p2-c-synthetic-runtime-perf-v1"
        and runtime == {"cpus": 2, "memory_mib": 1536, "memory_swap_mib": 1536, "pids_limit": 128,
                        "ort_intra_threads": 2, "ort_inter_threads": 1, "analyze_timeout_ms": 4500,
                        "max_inflight": 2}
        and quantity(cold["samples"], 3, 3) and cold["warmups"] == 0
        and cold["ready_poll_ms"] == 50 and cold["maximum_seconds"] == 30
        and micro["operations"] == list(OPERATIONS) and micro["concurrency"] == 1
        and micro["samples_per_operation"] == 24 and micro["warmups_per_operation"] == 4
        and micro["inputs"]["yunet_bgr_uint8"] == [128, 128, 128]
        and micro["inputs"]["sface_bgr_uint8"] == [30, 95, 190]
        and micro["inputs"]["pad_frame_wh"] == [160, 128] and micro["inputs"]["pad_bbox_xywh"] == [42, 35, 47, 51]
        and http["samples_per_cell"] == 24 and http["warmups_per_cell"] == 4
        and http["concurrency_levels"] == [1, 2, 4]
        and http["case_frames_wh"] == [[3, 320, 240], [3, 640, 480], [8, 640, 480]]
        and duration["seconds"] == 60 and duration["concurrency"] == 2 and duration["frames_wh"] == [8, 640, 480]
        and duration["warmup_requests"] == 4 and duration["recovery_requests"] == 2
        and metrics["sample_interval_seconds"] == 1
        and limits == {"host_available_kib_min": 614400, "disk_free_bytes_min": 5368709120,
                       "cgroup_memory_bytes_stop": 1449551462, "container_oom_kills_stop": 1}
    ):
        raise PerfError("PERF_SPEC_CONTRACT_MISMATCH")
    return spec


def distribution(samples: list[float]) -> dict:
    if not all(isfinite(x) and x >= 0 for x in samples):
        raise PerfError("PERF_SAMPLE_INVALID")
    if not samples:
        return dict(n=0, p50_ms=None, p95_ms=None, max_ms=None)
    ordered = sorted(samples)
    n = len(samples)
    return dict(n=n, p50_ms=ordered[ceil(n * .50) - 1], p95_ms=ordered[ceil(n * .95) - 1], max_ms=ordered[-1])


def classify(status: int, raw_body: bytes, request_id: str) -> str:
    try:
        payload = json.loads(raw_body)
    except (TypeError, ValueError):
        return "unexpected"
    if (type(payload) is not dict or set(payload) != {"status", "requestId", "errorCode"}
            or payload["status"] != "REJECT"):
        return "unexpected"
    if status == 422 and payload["errorCode"] == "NO_FACE" and payload["requestId"] == request_id:
        return "no_face"
    if status == 503 and payload["errorCode"] == "SERVICE_NOT_READY":
        if payload["requestId"] == request_id:
            return "timeout"
        if isinstance(payload["requestId"], str) and re.fullmatch(r"srv-[0-9a-f]{32}", payload["requestId"]):
            return "overload"
    return "unexpected"
