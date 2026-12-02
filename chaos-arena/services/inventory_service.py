import asyncio
from collections import OrderedDict, deque
from time import perf_counter

from fastapi import Header
from fastapi.responses import JSONResponse

from .base import EPOCH_HEADER, TRACE_HEADER, Service, infra_node
from .config import Checkout, DEGRADE, S5
from .telemetry import trace_id

HOT_KEY = "sku:hot-promo-99"
WARM_KEY = "sku:catalog"
FALLBACK_DELAY_SEC = 1.95
CACHE_LIMIT = 256
STORM_LOG_INTERVAL_SEC = 10


class InventoryService(Service):
    def __init__(self):
        super().__init__("inventory-service")
        self.redis: OrderedDict[str, float] = OrderedDict()
        self.local_cache: OrderedDict[str, float] = OrderedDict()
        self.local_ttl_sec = 0
        self.rate_limit_qps = 0
        self.rate_window = deque()
        self.reservations = self.misses = 0
        self.last_storm_log = float("-inf")
        self.warm()

    def warm(self):
        self.redis[WARM_KEY] = float("inf")
        self.store(self.redis, HOT_KEY, 600)

    def store(self, cache: OrderedDict, key: str, ttl: int):
        cache[key] = perf_counter() + ttl
        cache.move_to_end(key)
        if len(cache) > CACHE_LIMIT:
            if cache is self.redis and next(iter(cache)) == WARM_KEY:
                cache.move_to_end(WARM_KEY)
            cache.popitem(last=False)

    @staticmethod
    def hit(cache: OrderedDict, key: str, now: float):
        if cache.get(key, 0.0) > now:
            cache.move_to_end(key)
            return True
        return False

    def admit(self, size: int, now: float) -> bool:
        if not self.rate_limit_qps:
            return True
        while self.rate_window and self.rate_window[0] <= now - 1:
            self.rate_window.popleft()
        if len(self.rate_window) + size > self.rate_limit_qps:
            return False
        self.rate_window.extend([now] * size)
        return True

    def fault_pending_ms(self):
        return FALLBACK_DELAY_SEC * 1000 if self.scenario == S5 else 0.0

    def extra_state(self):
        return {"cache_miss_ratio": self.misses / self.reservations if self.reservations else 0.0,
                "redis_keys": len(self.redis), "local_cache_keys": len(self.local_cache),
                "local_ttl_sec": self.local_ttl_sec, "rate_limit_qps": self.rate_limit_qps}

    def infrastructure(self, edges):
        return {"redis-cache": infra_node("redis-cache", edges["redis-cache"], len(self.redis) * 128 / 2**20,
                                          cpu_percent=self.telemetry.cpu_percent)}

    def log_storm(self, trace: str, now: float):
        if now - self.last_storm_log >= STORM_LOG_INTERVAL_SEC:
            self.last_storm_log = now
            self.telemetry.log("ERROR", trace,
                               "Redis cache miss ratio spiked to 96.4% (hotkey sku:hot-promo-99 expired simultaneously), "
                               "fallback DB QPS surged 4.2x, p99=1950ms")

    async def inject(self, scenario):
        self.redis.pop(HOT_KEY, None)
        self.scenario = scenario
        self.log_storm(trace_id(), perf_counter())

    async def advance_phase(self, token: str | None):
        self.rate_window.clear()
        await super().advance_phase(token)

    async def reset(self):
        self.local_cache.clear()
        self.redis.clear()
        self.rate_window.clear()
        self.local_ttl_sec = self.rate_limit_qps = self.reservations = self.misses = 0
        self.last_storm_log = float("-inf")
        self.warm()
        await super().reset()

    async def remediate(self, action, params):
        assert action == DEGRADE
        self.local_ttl_sec = params["local_ttl_sec"]
        self.rate_limit_qps = params["rate_limit_qps"]
        self.store(self.local_cache, HOT_KEY, self.local_ttl_sec)
        self.rate_window.clear()
        self.reservations = self.misses = 0
        if self.scenario == S5:
            self.scenario = None
        return f"Enabled local TTL cache and rate limit of {self.rate_limit_qps} reservations/s."


service = InventoryService()
app = service.app()


@app.post("/v1/inventory/reserve")
async def reserve(body: Checkout, incoming_trace: str | None = Header(default=None, alias=TRACE_HEADER),
                  incoming_epoch: str | None = Header(default=None, alias=EPOCH_HEADER)):
    trace = incoming_trace or trace_id()
    with service.track_request(incoming_epoch) as observation:
        start = observation.requests.start(body.batch_size)
        if not service.admit(body.batch_size, start):
            observation.requests.finish(start, True)
            service.telemetry.log("WARN", trace, "Inventory rate limit exceeded")
            return JSONResponse({"ok": False, "trace_id": trace}, status_code=429)

        storm = service.scenario == S5
        window = observation.edges["redis-cache"]
        cache_started = window.start(body.batch_size)
        misses = set()
        for _ in range(body.batch_size):
            service.reservations += 1
            key = WARM_KEY if storm and service.reservations % 28 == 0 else body.sku
            if not (service.hit(service.local_cache, key, start) or service.hit(service.redis, key, start)):
                service.misses += 1
                misses.add(key)
        failed = None
        try:
            if misses:
                if storm:
                    service.log_storm(trace, start)
                await asyncio.sleep(FALLBACK_DELAY_SEC if storm else 0.008)
                service.require_current(observation)
                for key in misses:
                    if service.local_ttl_sec:
                        service.store(service.local_cache, key, service.local_ttl_sec)
                    elif not storm:
                        service.store(service.redis, key, 30)
            failed = False
            return {"ok": True, "trace_id": trace, "reserved": body.quantity * body.batch_size}
        finally:
            if service.is_current(observation):
                window.finish(cache_started, failed)
                observation.requests.finish(start, failed)
