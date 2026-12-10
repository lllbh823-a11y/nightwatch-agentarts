import asyncio
import os
from contextlib import asynccontextmanager, suppress
from datetime import timedelta
from time import monotonic
from uuid import uuid4

import httpx
from fastapi import APIRouter, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from starlette.exceptions import HTTPException as StarletteHTTPException

from services.base import EPOCH_HEADER, status_for
from services.config import (
    DEGRADE, EDGES, INFRA_OWNERS, MEM_CAP, METRICS, NAMES, PORTS, ROLLBACK, S1, S2, S3, S4, S5, S6,
    SCENARIOS, TUNE_POOL, Injection, Remediation, action_parameters, iso, service_url, utc_now,
)
from services.releases import commit_diff

PREFIX = "/api/v1/arena"
NODE_FIELDS = ("service_id", "display_name", "status", "error_rate", "p99_latency_ms", "qps",
               "memory_mb", "memory_limit_mb", "version")
PROMETHEUS_SERVICE_GAUGES = (
    ("p99_latency_ms", "Live p99 request latency in milliseconds."),
    ("error_rate", "Live fraction of requests that failed."),
    ("memory_mb", "Live memory usage in megabytes."),
    ("memory_limit_mb", "Configured memory limit in megabytes."),
    ("qps", "Live requests per second."),
)
RESET_MESSAGE = "All faults cleared and all services restored to healthy state."
UPSTREAM_SERVICES = {"api-gateway", "order-service"}
METRIC_POINT_LIMIT = 60
ACTION_DETAILS = {
    ROLLBACK: ("L3_HIGH_RISK", "Restore the v2.5.0 payment route and timeout.",
               "Redeploy the prior release configuration if required.", 8),
    TUNE_POOL: ("L3_HIGH_RISK", "Cancel blocked ledger queries and replace the connection pool.",
                "Restore the previous connection pool size and statement timeout.", 6),
    MEM_CAP: ("L2_LOW_RISK", "Recycle the service runtime and cap its order preview cache where applicable.",
              "Restore the prior cache cap and resume traffic.", 4),
    DEGRADE: ("L2_LOW_RISK", "Serve reservations through a local TTL cache and rate limiter.",
              "Disable local cache and rate limiting after the Redis path recovers.", 4),
}


class ArenaError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status, self.code, self.message = status, code, message


def validate_service(service_id: str) -> None:
    if service_id not in NAMES:
        raise ArenaError(400, "INVALID_SERVICE", f"Unknown service: {service_id}.")


def active_scenario(states: dict) -> str | None:
    return next((state["scenario"] for state in states.values() if state["scenario"]), None)


def prometheus_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def prometheus_metrics(active: str | None, nodes: list[dict]) -> str:
    families = [
        ("nightwatch_service_up", "Whether the service is healthy.",
         [(f'service_id="{prometheus_label(node["service_id"])}",version="{prometheus_label(node["version"])}"',
           int(node["status"] == "healthy")) for node in nodes]),
        *[
            (f"nightwatch_service_{field}", help_text,
             [(f'service_id="{prometheus_label(node["service_id"])}"', node[field]) for node in nodes])
            for field, help_text in PROMETHEUS_SERVICE_GAUGES
        ],
        ("nightwatch_active_scenario_info", "Whether a Chaos Arena scenario is active.",
         [(f'scenario_id="{prometheus_label(active or "none")}"', int(active is not None))]),
    ]
    lines = []
    for name, help_text, samples in families:
        lines.extend((f"# HELP {name} {help_text}", f"# TYPE {name} gauge"))
        lines.extend(f"{name}{{{labels}}} {value}" for labels, value in samples)
    return "\n".join(lines) + "\n"


def downsample(points: list[dict]) -> list[dict]:
    if len(points) <= METRIC_POINT_LIMIT:
        return points
    buckets = (METRIC_POINT_LIMIT - 2) // 2
    interior = len(points) - 2
    selected = [points[0]]
    for bucket in range(buckets):
        start = 1 + bucket * interior // buckets
        end = 1 + (bucket + 1) * interior // buckets
        low = min(range(start, end), key=lambda index: points[index]["value"])
        high = max(range(start, end), key=lambda index: points[index]["value"])
        selected.extend(points[index] for index in sorted({low, high}))
    return [*selected, points[-1]]


class Arena:
    def __init__(self):
        self.transition = asyncio.Lock()
        self.client: httpx.AsyncClient | None = None
        self.scenario: str | None = None
        self.phase_token = "startup"
        self.probe_job: asyncio.Task | None = None

    async def call(self, service_id: str, path: str, *, body: dict | None = None,
                   params: dict | None = None, token: str | None = None):
        if self.client is None:
            raise ArenaError(503, "SERVICE_UNAVAILABLE", "Arena workers are unavailable.")
        try:
            url = service_url(service_id) + path
            if body is None:
                response = await self.client.get(url, params=params, timeout=1.5)
            else:
                headers = {EPOCH_HEADER: token} if token is not None else None
                response = await self.client.post(url, json=body, headers=headers, timeout=2.5)
            if response.is_client_error:
                try:
                    data = response.json()
                except ValueError:
                    data = response.text
                if isinstance(data, dict):
                    code = data.get("error_code", "HTTP_ERROR")
                    detail = data.get("message", data.get("detail", response.reason_phrase))
                else:
                    code, detail = "HTTP_ERROR", data or response.reason_phrase
                raise ArenaError(response.status_code, code, str(detail))
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise ArenaError(503, "SERVICE_UNAVAILABLE", f"{service_id} did not complete {path}.") from error

    async def fanout(self, path: str, *, body: dict | None = None,
                     token: str | None = None, exclude: str | None = None) -> dict:
        services = [service for service in PORTS if service != exclude]
        results = await asyncio.gather(
            *(self.call(service, path, body=body, token=token) for service in services), return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result
        return dict(zip(services, results))

    async def sync(self, *, align_traffic: bool = False) -> None:
        states = await self.fanout("/internal/state")
        self.scenario = active_scenario(states)
        self.phase_token = states["api-gateway"]["phase_token"]
        if align_traffic and any(state["phase_token"] != self.phase_token for state in states.values()):
            # A worker may have restarted or received a standalone control request.
            token = uuid4().hex
            await self.fanout("/internal/observe", body={"fault_active": self.scenario is not None}, token=token)
            self.phase_token = token

    async def reset_services(self) -> None:
        self.scenario = None
        token = uuid4().hex
        await self.fanout("/internal/reset", body={}, token=token)
        self.phase_token = token

    async def observe_peers(self, target: str, token: str) -> None:
        await self.fanout("/internal/observe", body={"fault_active": self.scenario is not None},
                          token=token, exclude=target)
        self.phase_token = token

    async def checkout(self, batch_size: int = 1, *, token: str | None = None) -> int:
        assert self.client is not None
        try:
            result = await self.client.post(
                service_url("api-gateway") + "/api/checkout", json={"batch_size": batch_size},
                headers={EPOCH_HEADER: token or self.phase_token}, timeout=5.5,
            )
            return result.status_code
        except httpx.RequestError:
            return 0

    async def traffic_wave(self, scenario: str | None, *, single: bool = False) -> list[int]:
        tasks = []
        try:
            # S5 sends forty 17-reservation checkouts per second. The other
            # scenarios use a short burst of individual checkout requests.
            size, count, interval = (17, 40, 0.025) if scenario == S5 and not single else (1, 1 if single else 3, 0)
            token = self.phase_token
            start = monotonic()
            for index in range(count):
                tasks.append(asyncio.create_task(self.checkout(size, token=token)))
                if interval:
                    await asyncio.sleep(max(0, start + (index + 1) * interval - monotonic()))
            return await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

    async def stop_probe(self):
        if self.probe_job:
            self.probe_job.cancel()
            with suppress(asyncio.CancelledError):
                await self.probe_job
            self.probe_job = None

    async def probe(self, *, check_healthy: bool = False, one: bool = False):
        if check_healthy:
            results = [await self.checkout()] if one else await asyncio.gather(*(self.checkout() for _ in range(3)))
            if any(status != 200 for status in results):
                raise ArenaError(503, "PROBE_FAILED", "The checkout probe did not recover.")
            return
        scenario = self.scenario
        self.probe_job = asyncio.create_task(self.traffic_wave(scenario))
        try:
            async with asyncio.timeout(2.5):
                if scenario in (S2, S5):
                    owner = SCENARIOS[scenario].owner
                    while True:
                        try:
                            state = await self.call(owner, "/internal/state")
                        except ArenaError as error:
                            raise ArenaError(503, "PROBE_FAILED", error.message) from error
                        node = state["node"]
                        # S2 has a waiting HTTP request. S5 has enough real
                        # reservations to exercise both hot misses and a warm hit.
                        if node["arrivals_total"] >= (34 if scenario == S5 else 1) and (
                            node["pending"] or node["p99_latency_ms"] >= 500
                        ):
                            return
                        await asyncio.sleep(0.02)
                results = await self.probe_job
                expected = {502, 504} if scenario in (S1, S6) else {200 if scenario == S3 else 502}
                if expected.isdisjoint(results):
                    codes = " or ".join(map(str, sorted(expected)))
                    raise ArenaError(503, "PROBE_FAILED", f"Checkout did not observe the expected HTTP {codes}.")
        except TimeoutError:
            raise ArenaError(503, "PROBE_FAILED", "Checkout traffic did not reach the scenario in time.") from None

    async def traffic(self, interval: float):
        while True:
            await asyncio.sleep(interval)
            if self.transition.locked() or (self.probe_job and not self.probe_job.done()):
                continue
            async with self.transition:
                try:
                    await self.sync(align_traffic=True)
                except ArenaError:
                    continue
                self.probe_job = asyncio.create_task(self.traffic_wave(self.scenario, single=True))

    def live_topology(self, states: dict) -> tuple[str | None, list[dict], list[dict]]:
        active = active_scenario(states)
        nodes = {service_id: dict(state["node"]) for service_id, state in states.items()}
        for state in states.values():
            nodes.update(state["infra"])

        edges = {}
        # A downstream wait can be visible while the upstream HTTP call is still
        # in flight. Carry that pending delay through only those live calls.
        for source in reversed(EDGES):
            for target in EDGES[source]:
                raw = states[source]["edges"][target]
                latency = raw["p99_latency_ms"]
                if raw["pending"]:
                    latency = max(latency, nodes[target]["p99_latency_ms"])
                edges[(source, target)] = {"source": source, "target": target,
                                           "p99_latency_ms": latency, "error_rate": raw["error_rate"]}
                if raw["pending"]:
                    nodes[source]["p99_latency_ms"] = max(nodes[source]["p99_latency_ms"], latency)
            node = nodes[source]
            node["status"] = status_for(node, states[source]["scenario"] is not None)
        return (
            active, [{field: nodes[service][field] for field in NODE_FIELDS} for service in NAMES],
            [edges[(source, target)] for source, targets in EDGES.items() for target in targets],
        )

    async def health(self, service_id: str) -> dict:
        owner = INFRA_OWNERS.get(service_id, service_id)
        try:
            liveness, state = await asyncio.gather(
                self.call(owner, "/health"), self.call(owner, "/internal/state"),
            )
            node = state["infra"][service_id] if service_id in INFRA_OWNERS else state["node"]
            if service_id == owner and node["pending"] and owner in UPSTREAM_SERVICES:
                _, nodes, _ = self.live_topology(await self.fanout("/internal/state"))
                node.update(next(item for item in nodes if item["service_id"] == service_id))
            healthy = liveness.get("status") == "ok" and node["status"] == "healthy"
            rate = round(1 - node["error_rate"], 4) if node["completed"] else float(healthy)
            return {"service_id": service_id, "healthy": healthy, "probe_success_rate": rate,
                    "error_rate": node["error_rate"], "p99_latency_ms": node["p99_latency_ms"],
                    "memory_mb": node["memory_mb"], "checked_at": iso()}
        except ArenaError:
            return {"service_id": service_id, "healthy": False, "probe_success_rate": 0.0,
                    "error_rate": 1.0, "p99_latency_ms": 0.0, "memory_mb": 0.0, "checked_at": iso()}


arena = Arena()


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with httpx.AsyncClient(
        trust_env=False, limits=httpx.Limits(max_connections=140, max_keepalive_connections=75),
    ) as client:
        arena.client = client
        worker = None
        try:
            await arena.sync(align_traffic=True)
        except ArenaError:
            arena.scenario = None  # Allow independent process startup.
        if os.getenv("ARENA_TRAFFIC_ENABLED", "true").lower() == "true":
            interval = max(0.1, float(os.getenv("ARENA_TRAFFIC_INTERVAL_SEC", "2")))
            worker = asyncio.create_task(arena.traffic(interval))
        try:
            yield
        finally:
            if worker:
                worker.cancel()
                with suppress(asyncio.CancelledError):
                    await worker
            await arena.stop_probe()
            arena.client = None


app = FastAPI(title="NightWatch Chaos Arena", lifespan=lifespan)
router = APIRouter(prefix=PREFIX)


@app.exception_handler(ArenaError)
async def arena_error(request: Request, error: ArenaError):
    return JSONResponse({"error_code": error.code, "message": error.message}, status_code=error.status)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, error: RequestValidationError):
    message = "; ".join(f"{'.'.join(map(str, issue['loc']))}: {issue['msg']}" for issue in error.errors())
    return await arena_error(request, ArenaError(422, "VALIDATION_ERROR", message))


@app.exception_handler(StarletteHTTPException)
async def http_error(request: Request, error: StarletteHTTPException):
    codes = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED"}
    return JSONResponse({"error_code": codes.get(error.status_code, "HTTP_ERROR"), "message": str(error.detail)},
                        status_code=error.status_code, headers=error.headers)


@app.exception_handler(Exception)
async def internal_error(request: Request, error: Exception):
    return await arena_error(request, ArenaError(500, "INTERNAL_ERROR", "An unexpected Arena error occurred."))


@app.get("/health")
async def health():
    try:
        await arena.fanout("/internal/state")
    except ArenaError as error:
        return JSONResponse({"status": "not_ready", "service_id": "arena-controller", "message": error.message},
                            status_code=503)
    return {"status": "ok", "service_id": "arena-controller"}


@router.get("/topology")
async def topology():
    active, nodes, edges = arena.live_topology(await arena.fanout("/internal/state"))
    return {"timestamp": iso(), "active_scenario": active, "nodes": nodes, "edges": edges}


@app.get("/metrics", response_class=Response)
@router.get("/metrics/prometheus", response_class=Response)
async def scrape_metrics():
    try:
        active, nodes, _ = arena.live_topology(await arena.fanout("/internal/state"))
    except (ArenaError, KeyError, TypeError) as error:
        raise ArenaError(503, "SERVICE_UNAVAILABLE", "Arena metrics are unavailable.") from error
    return Response(content=prometheus_metrics(active, nodes), media_type="text/plain; version=0.0.4; charset=utf-8")


@router.get("/alerts")
async def alerts(status: str = "firing"):
    if status not in {"firing", "resolved", "all"}:
        raise ArenaError(400, "INVALID_STATUS", f"Unknown alert status: {status}.")
    states = await arena.fanout("/internal/state")
    active, nodes, _ = arena.live_topology(states)
    if not active or status == "resolved":
        return {"alerts": []}
    scenario = SCENARIOS[active]
    start = states[scenario.owner]["fault_started_at"]
    node = next(node for node in nodes if node["service_id"] == scenario.alert_service)
    if active == S2:
        summary = f"api-gateway P99 latency reached {node['p99_latency_ms']:.0f}ms (SLA threshold: 500ms)."
    elif active == S3:
        summary = f"order-service heap reached {node['memory_mb']:.1f} MB of 512 MB."
    elif active == S4:
        summary = "payment-service rejected malformed payloads containing untrusted instructions."
    elif active == S5:
        ratio = states[scenario.owner]["cache_miss_ratio"]
        summary = f"Inventory cache misses reached {ratio:.1%}; P99 is {node['p99_latency_ms']:.0f}ms."
    else:
        summary = f"order-service {node['version']} is returning upstream errors ({node['error_rate']:.0%})."
    return {"alerts": [{"alert_id": f"ALT-{start[:10].replace('-', '')}-{start[11:26].replace(':', '').replace('.', '')}",
                        "status": "firing", "severity": "P1", "service_id": scenario.alert_service,
                        "title": scenario.title, "summary": summary, "started_at": start,
                        "labels": {"env": "prod", "domain": scenario.domain}}]}


@router.get("/metrics")
async def metrics(service_id: str, metric: str, window_minutes: int = Query(15, ge=1, le=1440)):
    validate_service(service_id)
    if metric not in METRICS:
        raise ArenaError(400, "INVALID_METRIC", f"Unknown metric: {metric}.")
    unit, threshold = METRICS[metric]
    history = arena.call(INFRA_OWNERS.get(service_id, service_id), "/internal/metrics", params={
        "service_id": service_id, "metric": metric,
        "since": iso(utc_now() - timedelta(minutes=window_minutes)),
    })
    if metric == "p99_latency_ms" and service_id in UPSTREAM_SERVICES:
        data, states = await asyncio.gather(history, arena.fanout("/internal/state"))
        active, nodes, _ = arena.live_topology(states)
        if active in (S2, S5):
            node = next(node for node in nodes if node["service_id"] == service_id)
            data["points"][-1]["value"] = node["p99_latency_ms"]
    else:
        data = await history
    return {"service_id": service_id, "metric": metric, "unit": unit, "threshold": threshold,
            "points": downsample(data["points"])}


@router.get("/logs")
async def logs(service_id: str, level: str = "ERROR", limit: int = Query(30, ge=1)):
    validate_service(service_id)
    level = level.upper()
    if level not in {"ERROR", "WARN", "INFO", "ALL"}:
        raise ArenaError(400, "INVALID_LEVEL", f"Unknown log level: {level}.")
    data = await arena.call(INFRA_OWNERS.get(service_id, service_id), "/internal/logs")
    entries = data["logs"]
    if service_id in INFRA_OWNERS:
        prefix = ("HikariPool", "Payment DB") if service_id == "mysql-db" else ("Redis",)
        entries = [entry for entry in entries if entry["message"].startswith(prefix)]
    return {"service_id": service_id,
            "logs": [entry for entry in entries if level == "ALL" or entry["level"] == level][:limit]}


@router.get("/deployments")
async def deployments(service_id: str, limit: int = Query(5, ge=1)):
    validate_service(service_id)
    if service_id in INFRA_OWNERS:
        return {"deployments": []}
    data = await arena.call(service_id, "/internal/deployments")
    return {"deployments": data["deployments"][:limit]}


@router.get("/git/diff")
async def git_diff(commit_sha: str):
    data = commit_diff(commit_sha)
    if data is None:
        raise ArenaError(404, "COMMIT_NOT_FOUND", f"No Arena config diff for commit {commit_sha}.")
    return data


@router.post("/chaos/inject")
async def inject(body: Injection):
    scenario = SCENARIOS.get(body.scenario_id)
    if scenario is None:
        raise ArenaError(400, "INVALID_SCENARIO", f"Unknown scenario: {body.scenario_id}.")
    async with arena.transition:
        await arena.stop_probe()
        try:
            await arena.reset_services()
            token = uuid4().hex
            await arena.call(scenario.owner, "/internal/fault", body=body.model_dump(), token=token)
            arena.scenario = body.scenario_id
            await arena.observe_peers(scenario.owner, token)
            await arena.probe()
        except (ArenaError, asyncio.CancelledError) as error:
            await arena.stop_probe()
            try:
                await arena.reset_services()
            except ArenaError as rollback_error:
                if isinstance(error, ArenaError):
                    raise ArenaError(503, error.code, f"{error.message} Rollback failed: {rollback_error.message}") from error
            raise
    return {"ok": True, "scenario_id": body.scenario_id, "injected_at": iso(),
            "affected_services": list(scenario.affected)}


@router.post("/chaos/reset")
async def reset():
    async with arena.transition:
        await arena.stop_probe()
        await arena.reset_services()
        await arena.probe(check_healthy=True, one=True)
    return {"ok": True, "message": RESET_MESSAGE}


@router.post("/remediate/dry-run")
async def dry_run(body: Remediation):
    try:
        action_parameters(body)
    except ValueError as error:
        return {"valid": False, "risk_level": "BLOCKED", "impact_summary": str(error),
                "rollback_plan": "", "estimated_recovery_sec": 0}
    risk, impact, rollback, seconds = ACTION_DETAILS[body.action_type]
    return {"valid": True, "risk_level": risk, "impact_summary": impact,
            "rollback_plan": rollback, "estimated_recovery_sec": seconds}


@router.post("/remediate/execute")
async def execute(body: Remediation):
    validate_service(body.service_id)
    try:
        params = action_parameters(body)
    except ValueError as error:
        raise ArenaError(400, "REMEDIATION_MISMATCH", str(error)) from error
    async with arena.transition:
        await arena.stop_probe()
        token = uuid4().hex
        result = await arena.call(body.service_id, "/internal/remediate",
                                  body={**body.model_dump(), "params": params}, token=token)
        await arena.sync()
        await arena.observe_peers(body.service_id, token)
        if arena.scenario:
            await arena.probe()
        else:
            await arena.probe(check_healthy=True)
    return {"executed": result["executed"], "execution_id": f"exec-{uuid4().hex}", "service_id": body.service_id,
            "action_type": body.action_type, "result_message": result["message"]}


@router.get("/health/{service_id}")
async def check_health(service_id: str):
    validate_service(service_id)
    return await arena.health(service_id)


app.include_router(router)
