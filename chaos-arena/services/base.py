from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, contextmanager, suppress
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import uuid4

from fastapi import Body, FastAPI, Header, HTTPException
from pydantic import AwareDatetime

from .config import EDGES, INFRA_OWNERS, NAMES, SCENARIOS, VERSIONS, Injection, Remediation, action_parameters, iso
from .telemetry import Observation, Telemetry, rss_mb, trace_id

if TYPE_CHECKING:
    import httpx

TRACE_HEADER = "X-Arena-Trace-Id"
SCALE_HEADER = "X-Arena-Latency-Scale"
EPOCH_HEADER = "X-Arena-Epoch"
STALE_HEADER = "X-Arena-Stale"


class StaleRequest(HTTPException):
    def __init__(self):
        super().__init__(409, "Checkout phase changed", headers={STALE_HEADER: "1"})


def status_for(metrics: dict, fault: bool = False) -> str:
    if fault or metrics["memory_mb"] >= 0.9 * metrics["memory_limit_mb"]:
        return "critical"
    if metrics["error_rate"] >= 0.01 or metrics["p99_latency_ms"] >= 500:
        return "degraded"
    return "healthy"


class Service:
    uses_http = False

    def __init__(self, service_id: str) -> None:
        self.service_id = service_id
        self.scenario: str | None = None
        self.fault_started_at: str | None = None
        self.telemetry = Telemetry(EDGES[service_id])
        self.started_at = iso()
        self.client: httpx.AsyncClient | None = None
        self.control = asyncio.Lock()
        self.epoch = 0
        self.phase_token = "startup"
        self.incident_active = False
        self.in_flight: set[asyncio.Task] = set()
        self.deployments = [self.deployment(VERSIONS[service_id], None, None, "Stable startup deployment")]

    def deployment(self, version, previous, sha, summary, author="arena") -> dict:
        return {
            "deploy_id": f"dep-{uuid4().hex[:12]}",
            "service_id": self.service_id,
            "version": version,
            "previous_version": previous or version,
            "commit_sha": sha or {"api-gateway": "f9240b1", "order-service": "7e8c250",
                                  "payment-service": "bc192a0", "inventory-service": "d6a0e91"}[self.service_id],
            "author": author,
            "deployed_at": iso(),
            "summary": summary,
        }

    def record_deployment(self, *args) -> None:
        self.deployments.insert(0, self.deployment(*args))
        del self.deployments[50:]

    @property
    def version(self) -> str:
        return VERSIONS[self.service_id]

    def fault_pending_ms(self) -> float:
        return 0.0

    def extra_metrics(self) -> dict:
        return {}

    def extra_state(self) -> dict:
        return {}

    def infrastructure(self, edges: dict) -> dict:
        return {}

    def memory_series(self, since: datetime) -> list[dict] | None:
        return None

    def snapshot(self) -> dict:
        observation = self.telemetry.observation
        pending_ms = self.fault_pending_ms()
        retain_last = self.scenario is not None or self.incident_active
        request = observation.requests.snapshot(pending_ms if observation.requests.pending else 0,
                                                retain_last=retain_last)
        edges = {
            target: window.snapshot(pending_ms if window.pending and target in INFRA_OWNERS else 0,
                                    retain_last=retain_last)
            for target, window in observation.edges.items()
        }
        rss = rss_mb()
        metrics = {
            **request, "memory_mb": rss, "memory_limit_mb": 512,
            "cpu_percent": self.telemetry.cpu_percent, "db_active_conns": 0,
            **self.extra_metrics(),
        }
        node = {
            "service_id": self.service_id, "display_name": NAMES[self.service_id],
            "version": self.version, "status": status_for(metrics, self.scenario is not None),
            **metrics,
        }
        return {
            "node": node, "edges": edges, "infra": self.infrastructure(edges),
            "scenario": self.scenario, "rss_mb": rss, "started_at": self.started_at,
            "fault_started_at": self.fault_started_at, "epoch": self.epoch, "phase_token": self.phase_token,
            **self.extra_state(),
        }

    def sample(self) -> None:
        self.telemetry.sample_cpu()
        state = self.snapshot()
        self.telemetry.history.append((iso(), {self.service_id: state["node"], **state["infra"]}))

    async def collect_metrics(self) -> None:
        while True:
            await asyncio.sleep(2)
            if not self.control.locked():
                self.sample()

    async def inject(self, scenario: str) -> None:
        raise NotImplementedError

    async def reset(self) -> None:
        self.scenario = None
        self.fault_started_at = None
        self.incident_active = False

    async def remediate(self, action: str, params: dict) -> str:
        raise NotImplementedError

    async def advance_phase(self, token: str | None) -> None:
        self.epoch += 1
        self.phase_token = token or uuid4().hex
        self.telemetry.new_phase()
        tasks = tuple(self.in_flight)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def is_current(self, observation: Observation) -> bool:
        return observation is self.telemetry.observation

    def require_current(self, observation: Observation) -> None:
        if not self.is_current(observation):
            raise StaleRequest()

    @contextmanager
    def track_request(self, token: str | None):
        if self.control.locked() or (token is not None and token != self.phase_token):
            raise StaleRequest()
        task = asyncio.current_task()
        assert task is not None
        observation = self.telemetry.observation
        self.in_flight.add(task)
        try:
            yield observation
        except asyncio.CancelledError:
            self.require_current(observation)
            raise
        finally:
            self.in_flight.discard(task)

    @staticmethod
    def open_http() -> httpx.AsyncClient:
        import httpx

        return httpx.AsyncClient(trust_env=False,
                                 limits=httpx.Limits(max_connections=160, max_keepalive_connections=80))

    async def forward(self, url: str, payload: dict, trace: str, observation: Observation,
                      target: str, timeout: float) -> tuple[int, str, float]:
        import httpx

        self.require_current(observation)
        window = observation.edges[target]
        start = window.start()
        status, scale = 502, 1.0
        failed = None
        try:
            assert self.client is not None
            response = await self.client.post(
                url, json=payload, headers={TRACE_HEADER: trace, EPOCH_HEADER: self.phase_token}, timeout=timeout,
            )
            self.require_current(observation)
            if response.headers.get(STALE_HEADER) == "1":
                raise StaleRequest()
            status = response.status_code if response.status_code >= 400 or response.is_success else 502
            failed = status >= 400
            if response.headers.get(SCALE_HEADER) == "3":
                scale = 3.0
            return status, f"HTTP {response.status_code}", scale
        except httpx.TimeoutException:
            status = 504
            failed = True
            return status, "timeout", scale
        except (httpx.RequestError, RuntimeError) as error:
            failed = True
            return status, type(error).__name__, scale
        finally:
            if self.is_current(observation):
                window.finish(start, failed, scale)

    def app(self) -> FastAPI:
        @asynccontextmanager
        async def lifespan(app: FastAPI):
            if self.uses_http:
                self.client = self.open_http()
            self.sample()
            collector = asyncio.create_task(self.collect_metrics())
            try:
                yield
            finally:
                collector.cancel()
                with suppress(asyncio.CancelledError):
                    await collector
                async with self.control:
                    await self.advance_phase(None)
                    await self.reset()
                if self.client:
                    await self.client.aclose()

        app = FastAPI(title=self.service_id, lifespan=lifespan)

        @app.get("/health")
        async def health():
            node = self.snapshot()["node"]
            return {"service_id": self.service_id, "status": "ok", "healthy": node["status"] == "healthy"}

        @app.get("/internal/state")
        async def state():
            return self.snapshot()

        @app.get("/internal/metrics")
        async def history(service_id: str, metric: str, since: AwareDatetime):
            current = self.snapshot()
            entities = {self.service_id: current["node"], **current["infra"]}
            if service_id not in entities or metric not in entities[service_id]:
                raise HTTPException(400, "Unknown local metric")
            if metric == "memory_mb" and service_id == self.service_id:
                points = self.memory_series(since)
                if points is not None:
                    return {"points": points}
            cutoff = iso(since.astimezone(UTC))
            points = [{"ts": ts, "value": sample[service_id][metric]}
                      for ts, sample in self.telemetry.history if ts >= cutoff]
            points.append({"ts": iso(), "value": entities[service_id][metric]})
            return {"points": points}

        @app.get("/internal/logs")
        async def logs():
            return {"logs": list(reversed(self.telemetry.logs))}

        @app.get("/internal/deployments")
        async def deployments():
            return {"deployments": self.deployments}

        @app.post("/internal/observe")
        async def observe(fault_active: bool = Body(False, embed=True),
                          token: str | None = Header(None, alias=EPOCH_HEADER)):
            async with self.control:
                await self.advance_phase(token)
                self.incident_active = fault_active
                self.sample()
            return {"ok": True}

        @app.post("/internal/fault")
        async def fault(body: Injection, token: str | None = Header(None, alias=EPOCH_HEADER)):
            scenario = SCENARIOS.get(body.scenario_id)
            if not scenario or scenario.owner != self.service_id:
                raise HTTPException(400, "Fault is unavailable for this service")
            async with self.control:
                await self.advance_phase(token)
                await self.reset()
                await self.inject(body.scenario_id)
                self.fault_started_at = iso()
                self.sample()
            return {"ok": True}

        @app.post("/internal/reset")
        async def reset(token: str | None = Header(None, alias=EPOCH_HEADER)):
            async with self.control:
                await self.advance_phase(token)
                await self.reset()
                self.telemetry = Telemetry(EDGES[self.service_id])
                self.sample()
            return {"ok": True}

        @app.post("/internal/remediate")
        async def remediate(body: Remediation, token: str | None = Header(None, alias=EPOCH_HEADER)):
            if body.service_id != self.service_id:
                raise HTTPException(400, "Remediation target mismatch")
            try:
                params = action_parameters(body)
            except ValueError as error:
                raise HTTPException(400, str(error)) from error
            async with self.control:
                previous = self.scenario
                await self.advance_phase(token)
                message = await self.remediate(body.action_type, params)
                cleared = previous if self.scenario is None else None
                if cleared:
                    self.incident_active = False
                    self.fault_started_at = None
                self.telemetry.log("INFO", trace_id(), message)
                self.sample()
            return {"executed": True, "cleared_scenario": cleared, "message": message}

        return app


def infra_node(service_id: str, edge: dict, memory_mb: float, **gauges) -> dict:
    metrics = {
        **edge, "memory_mb": round(memory_mb, 2), "memory_limit_mb": 512,
        "cpu_percent": 0.0, "db_active_conns": 0, **gauges,
    }
    return {
        "service_id": service_id, "display_name": NAMES[service_id], "version": VERSIONS[service_id],
        "status": status_for(metrics, metrics["p99_latency_ms"] >= 1000), **metrics,
    }
