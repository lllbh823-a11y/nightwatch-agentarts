import asyncio
from collections import OrderedDict
from datetime import datetime, timedelta

from fastapi import Header
from fastapi.responses import JSONResponse

from .base import EPOCH_HEADER, SCALE_HEADER, TRACE_HEADER, Service
from .config import Checkout, MEM_CAP, ROLLBACK, S3, iso, service_url, utc_now
from .releases import RELEASES, STABLE
from .telemetry import trace_id

PREVIEW_BYTES = 1024
HOST_SAFETY_ENTRIES = 10_000
LEAK_MEMORY_MB = (240.0, 318.0, 398.0, 478.0)


class OrderService(Service):
    uses_http = True

    def __init__(self):
        super().__init__("order-service")
        self.release = STABLE
        self.order_preview_cache: OrderedDict[object, bytearray] = OrderedDict()
        self.max_cache_entries: int | None = None
        self.heap_summary: dict | None = None

    @property
    def version(self) -> str:
        return self.release.version

    def extra_metrics(self):
        return {"memory_mb": LEAK_MEMORY_MB[-1] if self.scenario == S3 else 195.0}

    def memory_series(self, since: datetime) -> list[dict] | None:
        if self.scenario != S3:
            return None
        now = utc_now()
        # Keep the first sample just inside the requested range, even for short windows.
        span = min(timedelta(seconds=899), (now - since) * 0.999)
        intervals = len(LEAK_MEMORY_MB) - 1
        return [{"ts": iso(now - span * (intervals - index) / intervals), "value": value}
                for index, value in enumerate(LEAK_MEMORY_MB)]

    def extra_state(self):
        return {
            "config": {"version": self.version, "commit_sha": self.release.commit,
                       "payment_endpoint": service_url("payment-service") + self.release.payment_path,
                       "timeout_ms": self.release.timeout_ms},
            "heap_summary": self.heap_summary,
            "cache_entries": len(self.order_preview_cache), "max_cache_entries": self.max_cache_entries,
            "allocated_leak_bytes": sum(len(self.order_preview_cache.get(index, b"")) for index in range(4)),
        }

    def preview(self, key: tuple[str, int]):
        cache = self.order_preview_cache
        if key in cache:
            cache.move_to_end(key)
            return
        if len(cache) >= (self.max_cache_entries or HOST_SAFETY_ENTRIES):
            # During the leak the four retained chunks survive until reset or restart.
            if self.scenario == S3:
                return
            cache.popitem(last=False)
        cache[key] = bytearray(PREVIEW_BYTES)

    def restore_release(self) -> None:
        if self.release != STABLE:
            previous = self.version
            self.release = STABLE
            self.record_deployment(STABLE.version, previous, STABLE.commit, "Restored stable payment config")

    async def inject(self, scenario: str):
        self.scenario = scenario
        if scenario in RELEASES:
            self.release = RELEASES[scenario]
            self.record_deployment(self.version, STABLE.version, self.release.commit, self.release.summary, "dev-zhang")
            return
        # Each committed chunk represents a batch of previews on the simulated heap.
        for index in range(len(LEAK_MEMORY_MB)):
            chunk = bytearray(5 * 2**20)
            chunk[::4096] = b"\x01" * (len(chunk) // 4096)
            self.order_preview_cache[index] = chunk
        self.telemetry.log("ERROR", trace_id(),
                           "GC overhead / OOM risk: unbounded order_preview_cache grew to 285,000 entries (heap 478MB / 512MB)")

    async def reset(self):
        self.restore_release()
        self.order_preview_cache.clear()
        self.max_cache_entries = None
        self.heap_summary = None
        await super().reset()

    async def remediate(self, action: str, params: dict):
        if action == ROLLBACK:
            self.restore_release()
            if self.scenario in RELEASES:
                self.scenario = None
            return f"order-service rolled back to {self.version} successfully."
        assert action == MEM_CAP
        if params["capture_heap_summary"]:
            self.heap_summary = {"captured_at": iso(), "memory_mb": self.extra_metrics()["memory_mb"],
                                 "cache_entries": len(self.order_preview_cache),
                                 "allocated_leak_bytes": self.extra_state()["allocated_leak_bytes"]}
        self.order_preview_cache.clear()
        self.max_cache_entries = params["max_cache_entries"]
        if self.scenario == S3:
            self.scenario = None
        return f"Order runtime restarted with max_cache_entries={self.max_cache_entries}."


service = OrderService()
app = service.app()


@app.post("/api/orders")
async def create_order(body: Checkout, incoming_trace: str | None = Header(default=None, alias=TRACE_HEADER),
                       incoming_epoch: str | None = Header(default=None, alias=EPOCH_HEADER)):
    trace = incoming_trace or trace_id()
    with service.track_request(incoming_epoch) as observation:
        start = observation.requests.start()
        release = service.release
        payment_url = service_url("payment-service") + release.payment_path
        inventory_url = service_url("inventory-service") + "/v1/inventory/reserve"
        payload = body.model_dump()
        failed, scale = None, 1.0
        try:
            payment, inventory = await asyncio.gather(
                service.forward(payment_url, payload, trace, observation, "payment-service", release.timeout_ms / 1000),
                service.forward(inventory_url, payload, trace, observation, "inventory-service", 3.0),
                return_exceptions=True,
            )
            service.require_current(observation)
            for result in (payment, inventory):
                if isinstance(result, BaseException):
                    raise result
            scale = payment[2]
            failed = payment[0] >= 400 or inventory[0] >= 400
            if payment[0] >= 400:
                canonical_url = f"http://payment-service:8103{release.payment_path}"
                if release in RELEASES.values() and payment[0] in (404, 502):
                    detail = f"Upstream HTTP 404/502 calling {canonical_url} (timeout_ms={release.timeout_ms} exceeded)"
                else:
                    detail = f"Upstream {payment[1]} calling {canonical_url} (timeout_ms={release.timeout_ms})"
                service.telemetry.log("ERROR", trace, detail)
            if inventory[0] >= 400:
                service.telemetry.log("ERROR", trace, f"Upstream {inventory[1]} calling {inventory_url}")
            if failed:
                return JSONResponse(
                    {"ok": False, "trace_id": trace}, status_code=504 if 504 in (payment[0], inventory[0]) else 502,
                    headers={SCALE_HEADER: str(int(scale))},
                )
            service.preview((body.sku, body.quantity))
            return {"ok": True, "trace_id": trace}
        finally:
            if service.is_current(observation):
                observation.requests.finish(start, failed, scale)
