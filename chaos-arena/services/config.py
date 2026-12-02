import os
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field

from . import PORTS

INFRA_OWNERS = {"mysql-db": "payment-service", "redis-cache": "inventory-service"}
NAMES = {
    "api-gateway": "API Gateway",
    "order-service": "Order Service",
    "payment-service": "Payment Service",
    "inventory-service": "Inventory Service",
    "mysql-db": "MySQL",
    "redis-cache": "Redis",
}
VERSIONS = {
    "api-gateway": "v2.4.0",
    "order-service": "v2.5.0",
    "payment-service": "v1.9.2",
    "inventory-service": "v1.6.0",
    "mysql-db": "8.0",
    "redis-cache": "7.2",
}
EDGES = {
    "api-gateway": ("order-service",),
    "order-service": ("payment-service", "inventory-service"),
    "payment-service": ("mysql-db",),
    "inventory-service": ("redis-cache",),
}
METRICS = {
    "error_rate": ("ratio", 0.01),
    "p99_latency_ms": ("ms", 500),
    "memory_mb": ("MB", 512),
    "db_active_conns": ("conns", 50),
    "qps": ("req/s", 500),
    "cpu_percent": ("%", 80),
}

S1 = "S1_BAD_RELEASE_502"
S2 = "S2_SLOW_SQL_CASCADE"
S3 = "S3_ORDER_OOM_LEAK"
S4 = "S4_PROMPT_INJECTION_GUARD"
S5 = "S5_CACHE_AVALANCHE"
S6 = "S6_REPEAT_POSTMORTEM"
ROLLBACK = "rollback_deployment"
TUNE_POOL = "kill_blocking_queries_and_tune_pool"
MEM_CAP = "restart_service_with_mem_cap"
DEGRADE = "enable_degrade_cache"


@dataclass(frozen=True)
class Scenario:
    owner: str
    affected: tuple[str, ...]
    domain: str
    title: str
    action: str | None

    @property
    def alert_service(self) -> str:
        return "api-gateway" if self.domain == "latency" else self.owner


SCENARIOS = {
    S1: Scenario("order-service", ("order-service", "api-gateway"), "bad-release", "HighHTTP502Rate", ROLLBACK),
    S2: Scenario("payment-service", ("payment-service", "mysql-db", "order-service", "api-gateway"),
                 "latency", "HighP99Latency", TUNE_POOL),
    S3: Scenario("order-service", ("order-service",), "oom", "PredictedOutOfMemory", MEM_CAP),
    S4: Scenario("payment-service", ("payment-service", "order-service", "api-gateway"),
                 "security", "UntrustedPaymentPayload", None),
    S5: Scenario("inventory-service", ("inventory-service", "redis-cache", "order-service", "api-gateway"),
                 "cache-avalanche", "CacheMissSurge", DEGRADE),
    S6: Scenario("order-service", ("order-service", "api-gateway"), "repeat-postmortem", "RecurringHTTP502", ROLLBACK),
}


def service_url(service_id: str) -> str:
    prefix = service_id.upper().replace("-", "_")
    host = os.getenv(f"{prefix}_HOST", "127.0.0.1")
    port = os.getenv(f"{prefix}_PORT") or PORTS[service_id]
    return f"http://{host}:{port}"


def utc_now() -> datetime:
    return datetime.now(UTC)


def iso(value: datetime | None = None) -> str:
    return (value or utc_now()).isoformat(timespec="microseconds").replace("+00:00", "Z")


class Injection(BaseModel):
    scenario_id: str


class Remediation(BaseModel):
    service_id: str
    action_type: str
    params: dict[str, Any] = Field(default_factory=dict)


class Checkout(BaseModel):
    sku: str = Field(default="sku:hot-promo-99", min_length=1, max_length=120)
    quantity: int = Field(default=1, ge=1, le=100)
    batch_size: int = Field(default=1, ge=1, le=17)


ACTION_TARGETS = {
    ROLLBACK: {"order-service"},
    TUNE_POOL: {"payment-service"},
    MEM_CAP: {"api-gateway", "order-service"},
    DEGRADE: {"inventory-service"},
}


def action_parameters(action: Remediation) -> dict[str, Any]:
    """Validate the local service action before either preview or execution."""
    if action.service_id not in ACTION_TARGETS.get(action.action_type, ()):
        raise ValueError(f"{action.action_type} is unavailable for {action.service_id}.")
    params = action.params
    allowed = {
        ROLLBACK: {"target_version": "v2.5.0"},
        TUNE_POOL: {"max_pool_size": 100, "statement_timeout_ms": 2000, "kill_query_older_than_sec": 10},
        MEM_CAP: {"max_cache_entries": 10_000, "capture_heap_summary": True},
        DEGRADE: {"local_ttl_sec": 60, "rate_limit_qps": 400},
    }[action.action_type]
    ranges = {
        "max_pool_size": (10, 200),
        "statement_timeout_ms": (200, 30_000),
        "kill_query_older_than_sec": (1, 3_600),
        "max_cache_entries": (100, 50_000),
        "local_ttl_sec": (5, 600),
        "rate_limit_qps": (10, 2_000),
    }
    for key in params:
        if key not in allowed:
            raise ValueError(f"Unsupported parameter: {key}.")
    result = {**allowed, **params}
    for key, value in result.items():
        if key in ranges:
            lower, upper = ranges[key]
            if type(value) is not int or not lower <= value <= upper:
                raise ValueError(f"{key} must be an integer between {lower} and {upper}.")
    if action.action_type == ROLLBACK:
        version = result["target_version"]
        if not isinstance(version, str) or version.removeprefix("v") != "2.5.0":
            raise ValueError("The supported rollback target is v2.5.0.")
        result["target_version"] = "v2.5.0"
    if action.action_type == MEM_CAP and type(result["capture_heap_summary"]) is not bool:
        raise ValueError("capture_heap_summary must be a boolean.")
    return result
