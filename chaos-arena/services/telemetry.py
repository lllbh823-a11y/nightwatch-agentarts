import math
import os
import sys
from collections import deque
from time import perf_counter, process_time
from uuid import uuid4

from .config import iso

QPS_WINDOW_SEC = 5.0
RESULT_WINDOW_SEC = 60.0


def trace_id() -> str:
    return f"tr-{uuid4().hex[:12]}"


if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    class ProcessCounters(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("PeakPagedPoolUsage", ctypes.c_size_t),
            ("PagedPoolUsage", ctypes.c_size_t),
            ("PeakNonPagedPoolUsage", ctypes.c_size_t),
            ("NonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    _kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel.GetCurrentProcess.restype = wintypes.HANDLE
    _get_memory = _kernel.K32GetProcessMemoryInfo
    _get_memory.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessCounters), wintypes.DWORD]
    _get_memory.restype = wintypes.BOOL

    def rss_mb() -> float:
        counters = ProcessCounters()
        counters.cb = ctypes.sizeof(counters)
        if not _get_memory(_kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        return round(counters.WorkingSetSize / 2**20, 2)

elif sys.platform.startswith("linux"):
    def rss_mb() -> float:
        with open("/proc/self/statm", encoding="ascii") as statm:
            pages = int(statm.read().split()[1])
        return round(pages * os.sysconf("SC_PAGE_SIZE") / 2**20, 2)

else:
    import resource

    def rss_mb() -> float:
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return round(peak / (2**20 if sys.platform == "darwin" else 1024), 2)


class RollingRequests:
    """Bounded arrival and completion windows. Each phase owns separate windows."""

    def __init__(self) -> None:
        self.arrivals = deque(maxlen=2048)
        self.results = deque(maxlen=2048)
        self.started_at = perf_counter()
        self.last_snapshot: tuple[float, float, int] | None = None
        self.pending = 0
        self.total = 0

    def start(self, count: int = 1) -> float:
        now = perf_counter()
        self.arrivals.append((now, count))
        self.total += count
        self.pending += 1
        return now

    def finish(self, started: float, failed: bool | None, scale: float = 1.0) -> None:
        self.pending -= 1
        if failed is not None:
            now = perf_counter()
            self.results.append((now, (now - started) * 1000 * scale, failed))

    def completion_metrics(self) -> tuple[float, float, int]:
        latencies = sorted(value for _, value, _ in self.results)
        count = len(latencies)
        return (round(sum(failed for _, _, failed in self.results) / count, 4),
                latencies[math.ceil(count * 0.99) - 1], count)

    def snapshot(self, pending_latency: float = 0.0, *, retain_last: bool = False) -> dict:
        now = perf_counter()
        while self.arrivals and self.arrivals[0][0] < now - QPS_WINDOW_SEC:
            self.arrivals.popleft()
        cutoff = now - RESULT_WINDOW_SEC
        if retain_last and self.results and self.results[-1][0] < cutoff:
            self.last_snapshot = self.completion_metrics()
        while self.results and self.results[0][0] < cutoff:
            self.results.popleft()
        if self.results:
            self.last_snapshot = self.completion_metrics()
            error_rate, p99, completed = self.last_snapshot
        elif retain_last and self.last_snapshot:
            error_rate, p99, completed = self.last_snapshot
        else:
            error_rate, p99, completed = 0.0, 0.0, 0
        elapsed = min(QPS_WINDOW_SEC, max(1.0, now - self.started_at))
        return {
            "error_rate": error_rate,
            "p99_latency_ms": round(max(p99, pending_latency), 2),
            "qps": round(sum(count for _, count in self.arrivals) / elapsed, 2),
            "pending": self.pending,
            "completed": completed,
            "arrivals_total": self.total,
        }


class Observation:
    def __init__(self, targets: tuple[str, ...]) -> None:
        self.requests = RollingRequests()
        self.edges = {target: RollingRequests() for target in targets}


class Telemetry:
    def __init__(self, targets: tuple[str, ...]) -> None:
        self.targets = targets
        self.observation = Observation(targets)
        self.logs = deque(maxlen=240)
        self.history = deque(maxlen=1860)
        self.cpu_percent = 0.0
        self.cpu_sample = (perf_counter(), process_time())

    def new_phase(self) -> None:
        self.observation = Observation(self.targets)

    def log(self, level: str, trace: str, message: str) -> None:
        self.logs.append({"timestamp": iso(), "level": level, "trace_id": trace, "message": message})

    def sample_cpu(self) -> None:
        now, cpu = perf_counter(), process_time()
        previous, previous_cpu = self.cpu_sample
        if now - previous >= 0.1:
            self.cpu_percent = round(100 * (cpu - previous_cpu) / (now - previous), 2)
            self.cpu_sample = (now, cpu)
