"""Offline tests of the measurement contract; no model/container/network use."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import json
import math

import pytest

import perf_http
import perf_resource
from perf_common import SPEC, PerfError, classify, distribution, read_spec


def test_nearest_rank_and_undefined_empty_percentiles():
    assert distribution(list(range(24, 0, -1))) == {"n": 24, "p50_ms": 12, "p95_ms": 23, "max_ms": 24}
    assert distribution([3.5, 3.0, 2.0]) == {"n": 3, "p50_ms": 3.0, "p95_ms": 3.5, "max_ms": 3.5}
    assert distribution([]) == {"n": 0, "p50_ms": None, "p95_ms": None, "max_ms": None}
    for x in [math.inf, math.nan, -0.1]:
        with pytest.raises(PerfError, match="PERF_SAMPLE_INVALID"):
            distribution([x])


def test_spec_hash_and_values_are_fail_closed(tmp_path):
    frozen = SPEC.read_bytes()
    digest = sha256(frozen).hexdigest()
    assert read_spec(SPEC, digest)["sustained"]["seconds"] == 60
    path = tmp_path / "spec.json"
    changed = json.loads(frozen)
    changed["sustained"]["seconds"] = 30
    data = json.dumps(changed).encode()
    path.write_bytes(data)
    with pytest.raises(PerfError, match="PERF_SPEC_HASH_MISMATCH"):
        read_spec(path, digest)
    with pytest.raises(PerfError, match="PERF_SPEC_CONTRACT_MISMATCH"):
        read_spec(path, sha256(data).hexdigest())


def test_service_rejection_timeout_and_overload_are_separate():
    rid = "p2c-test"

    def fake(code, echoed=rid, **other):
        return json.dumps({"status": "REJECT", "errorCode": code, "requestId": echoed, **other}).encode()

    assert classify(422, fake("NO_FACE"), rid) == "no_face"
    assert classify(503, fake("SERVICE_NOT_READY", "srv-" + "1" * 32), rid) == "overload"
    assert classify(503, fake("SERVICE_NOT_READY"), rid) == "timeout"
    assert classify(503, fake("SERVICE_NOT_READY", "other"), rid) == "unexpected"
    assert classify(422, fake("NO_FACE", embedding=[0]), rid) == "unexpected"
    assert classify(422, fake("NO_FACE", "wrong"), rid) == "unexpected"
    assert classify(200, b'{"status":"PASS"}', rid) == "unexpected"
    assert classify(422, b"non-json", rid) == "unexpected"
    assert not perf_http.accepted([("timeout", 505.0)], 4)
    assert not perf_http.accepted([("overload", 0.5)], 2)
    assert perf_http.accepted([("overload", 0.5), ("no_face", 24.0)], 4)


def test_fixed_waves_stop_after_first_unexpected_batch():
    class Sampler:
        def check(self):
            pass

    def once(barrier):
        barrier.wait()
        return "timeout", 501.0

    with ThreadPoolExecutor(max_workers=2) as pool:
        rows = perf_http.waves(pool, once, total=8, concurrency=2, sampler=Sampler())
    assert rows == [("timeout", 501.0)] * 2
    assert perf_http.classify_stats(rows)["classes"]["timeout"]["n"] == 2


def test_cgroup_resource_gate_has_evidence_before_stop(tmp_path, monkeypatch):
    cg = tmp_path / "cgroup"
    cg.mkdir()
    (cg / "memory.current").write_text("512\n", encoding="ascii")
    (cg / "memory.events").write_text("oom_kill 0\n", encoding="ascii")
    (cg / "cpu.stat").write_text("usage_usec 25000\n", encoding="ascii")
    monkeypatch.setattr(perf_resource, "cgroup_path", lambda _: cg)
    monkeypatch.setattr(perf_resource, "host_jiffies", lambda: (100, 0))
    monkeypatch.setattr(perf_resource, "proc_field", lambda p, _: 700000 if p.name == "meminfo" else 128)
    monkeypatch.setattr(perf_resource.shutil, "disk_usage", lambda _: type("Disk", (), {"free": 6 << 30})())
    guard = perf_resource.ResourceSampler(456, Path(tmp_path), 1, {
        "host_available_kib_min": 614400, "disk_free_bytes_min": 5 << 30,
        "cgroup_memory_bytes_stop": 512, "container_oom_kills_stop": 1,
    })
    with pytest.raises(PerfError, match="PERF_RESOURCE_STOP"):
        guard.start()
    row = guard.close(tmp_path / "test-resource.csv")
    assert row["sample_count"] == 1 and row["cgroup_peak_bytes"] == 512
    assert row["resource_stop"] == "PERF_RESOURCE_STOP"
