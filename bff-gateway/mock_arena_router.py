"""Built-in Chaos Arena API_CONTRACT v1.0 router mounted by BFF in ARENA_MODE=mock.

Solves cross-container/cross-process state sync when observe-mcp (8201), action-mcp (8202),
and bff-gateway (8000) run independently before Teammate B's real chaos-arena (8100) is deployed.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from common.arena_client import MockArenaState


class ArenaInjectReq(BaseModel):
    scenario_id: str


class ArenaRemediateReq(BaseModel):
    service_id: str
    action_type: str
    params: dict[str, Any] = Field(default_factory=dict)


def build_mock_arena_router(mock_state: MockArenaState) -> APIRouter:
    router = APIRouter(prefix="/api/v1/arena", tags=["mock-arena-bridge"])

    @router.get("/topology")
    async def get_topology() -> dict[str, Any]:
        return mock_state.get_topology()

    @router.get("/alerts")
    async def get_alerts(status: str = Query(default="firing")) -> dict[str, Any]:
        return mock_state.get_alerts(status=status)

    @router.get("/metrics")
    async def get_metrics(
        service_id: str = Query(...),
        metric: str = Query(...),
        window_minutes: int = Query(default=15, ge=1, le=1440),
    ) -> dict[str, Any]:
        return mock_state.query_metrics(service_id=service_id, metric=metric, window_minutes=window_minutes)

    @router.get("/logs")
    async def get_logs(
        service_id: str = Query(...),
        level: str = Query(default="ERROR"),
        limit: int = Query(default=30, ge=1, le=200),
    ) -> dict[str, Any]:
        return mock_state.fetch_logs(service_id=service_id, level=level, limit=limit)

    @router.get("/deployments")
    async def get_deployments(
        service_id: str = Query(...),
        limit: int = Query(default=5, ge=1, le=50),
    ) -> dict[str, Any]:
        return mock_state.get_deployments(service_id=service_id, limit=limit)

    @router.get("/git/diff")
    async def get_git_diff(commit_sha: str = Query(...)) -> dict[str, Any]:
        return mock_state.get_git_diff(commit_sha=commit_sha)

    @router.post("/chaos/inject")
    async def inject_chaos(req: ArenaInjectReq) -> dict[str, Any]:
        return mock_state.inject(req.scenario_id)

    @router.post("/chaos/reset")
    async def reset_chaos() -> dict[str, Any]:
        return mock_state.reset()

    @router.post("/remediate/dry-run")
    async def dry_run(req: ArenaRemediateReq) -> dict[str, Any]:
        return mock_state.dry_run_remediation(req.service_id, req.action_type, req.params)

    @router.post("/remediate/execute")
    async def execute(req: ArenaRemediateReq) -> dict[str, Any]:
        return mock_state.execute_remediation(req.service_id, req.action_type, req.params)

    @router.get("/health/{service_id}")
    async def health(service_id: str) -> dict[str, Any]:
        return mock_state.check_health(service_id)

    return router
