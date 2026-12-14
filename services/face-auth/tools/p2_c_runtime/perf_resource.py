"""Linux cgroup-v2 resource evidence for P2-C synthetic runs."""

from pathlib import Path
from threading import Event, Thread
from time import monotonic
import csv
import shutil

from perf_common import RESOURCE_FIELDS, PerfError


def proc_field(path: Path, name: str) -> int:
    for row in path.read_text(encoding="ascii").splitlines():
        if row.startswith(name + ":"):
            return int(row.split()[1])
    raise PerfError("PERF_REQUIRED_PROC_FIELD_MISSING")


def stat_field(path: Path, name: str) -> int:
    for row in path.read_text(encoding="ascii").splitlines():
        key, value = row.split()
        if key == name:
            return int(value)
    raise PerfError("PERF_REQUIRED_CGROUP_FIELD_MISSING")


def host_jiffies() -> tuple[int, int]:
    with Path("/proc/stat").open(encoding="ascii") as f:
        cpu = f.readline().split()
    if cpu[0] != "cpu" or len(cpu) < 9:
        raise PerfError("PERF_HOST_CPU_STATS_MISSING")
    values = tuple(map(int, cpu[1:9]))  # Guest counters duplicate user/nice; do not sum them.
    return sum(values), values[7]


def cgroup_path(pid: int) -> Path:
    fs = Path("/sys/fs/cgroup").resolve(strict=True)
    line = Path(f"/proc/{pid}/cgroup").read_text(encoding="ascii").strip()
    prefix = "0::/"
    if not line.startswith(prefix) or "\n" in line:
        raise PerfError("PERF_CGROUP_V2_REQUIRED")
    target = (fs / line[len(prefix):]).resolve(strict=True)
    if target == fs or not target.is_relative_to(fs):
        raise PerfError("PERF_CONTAINER_CGROUP_INVALID")
    return target


class ResourceSampler:
    def __init__(self, pid: int, disk: Path, interval: float, limits: dict, *, short: bool = False):
        self.pid = pid
        self.cg = cgroup_path(pid)
        self.disk = disk
        self.interval = interval
        self.limits = limits
        self.short = short
        self.rows: list[dict] = []
        self.failure: str | None = None
        self.stopping = Event()
        self.errors = Event()
        self.worker: Thread | None = None
        self.origin = monotonic()
        self.prev: tuple[float, int, int, int] | None = None

    def capture(self) -> None:
        now = monotonic()
        usage = stat_field(self.cg / "cpu.stat", "usage_usec")
        total_jiffies, steal = host_jiffies()
        cpu_pct = steal_pct = None
        if self.prev:
            before, before_usage, before_total, before_steal = self.prev
            if now > before:
                cpu_pct = 100 * (usage - before_usage) / ((now - before) * 1_000_000)
            if total_jiffies > before_total:
                steal_pct = 100 * (steal - before_steal) / (total_jiffies - before_total)
        self.prev = (now, usage, total_jiffies, steal)
        row = dict(sample_seconds=now - self.origin, cpu_usage_usec=usage, cpu_percent=cpu_pct,
                   cgroup_memory_bytes=int((self.cg / "memory.current").read_text(encoding="ascii")),
                   rss_kib=proc_field(Path(f"/proc/{self.pid}/status"), "VmRSS"),
                   host_available_kib=proc_field(Path("/proc/meminfo"), "MemAvailable"),
                   disk_free_bytes=shutil.disk_usage(self.disk).free, host_steal_percent=steal_pct,
                   oom_kills=stat_field(self.cg / "memory.events", "oom_kill"))
        self.rows.append(row)
        limit = self.limits
        if (row["host_available_kib"] < limit["host_available_kib_min"]
                or row["disk_free_bytes"] < limit["disk_free_bytes_min"]
                or row["cgroup_memory_bytes"] >= limit["cgroup_memory_bytes_stop"]
                or row["oom_kills"] >= limit["container_oom_kills_stop"]):
            self.failure = "PERF_RESOURCE_STOP"
            self.errors.set()

    def _periodic(self) -> None:
        tick = self.origin + self.interval
        while not self.stopping.wait(max(0, tick - monotonic())):
            try:
                self.capture()
            except (OSError, ValueError, PerfError):
                if self.short and not Path(f"/proc/{self.pid}").exists():
                    return  # Docker exit status/OOM are independently verified by the caller.
                self.failure = "PERF_RESOURCE_SAMPLE_FAILED"
                self.errors.set()
            if self.errors.is_set():
                return
            tick += self.interval

    def start(self) -> None:
        self.capture()
        self.check()
        self.worker = Thread(target=self._periodic, name="p2c-perf-resource", daemon=True)
        self.worker.start()

    def check(self) -> None:
        if self.failure:
            raise PerfError(self.failure)

    def close(self, filename: Path) -> dict:
        self.stopping.set()
        if self.worker is not None:
            self.worker.join(timeout=3)
            if self.worker.is_alive():
                raise PerfError("PERF_SAMPLER_DID_NOT_EXIT")
        with filename.open("x", encoding="ascii", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=RESOURCE_FIELDS)
            writer.writeheader()
            writer.writerows(self.rows)

        def series(key: str, aggregate):
            return aggregate((row[key] for row in self.rows if row[key] is not None), default=None)

        return dict(resource_csv=filename.name, sample_count=len(self.rows), resource_stop=self.failure,
                    cpu_peak_percent=series("cpu_percent", max), cgroup_peak_bytes=series("cgroup_memory_bytes", max),
                    rss_peak_kib=series("rss_kib", max), host_available_min_kib=series("host_available_kib", min),
                    disk_free_min_bytes=series("disk_free_bytes", min), host_steal_peak_percent=series("host_steal_percent", max),
                    oom_kills=series("oom_kills", max), cpu_credits="not sampled; unavailable from guest /proc")
