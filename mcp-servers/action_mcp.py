"""NightWatch Controlled Action & Safety-Guard MCP Server (Port 8202, /mcp)."""

from __future__ import annotations

import os
import re
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from common.arena_client import ArenaClient
from common.mcp_protocol import MCPToolSpec, create_mcp_app
from common.safety import inspect_action_safety


class InMemoryApprovalStore:
    """Local approval store used in standalone tests when BFF_INTERNAL_URL is not configured."""

    def __init__(self) -> None:
        self.tickets: dict[str, dict[str, Any]] = {}

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        approval_id = f"apr-{uuid.uuid4().hex[:8]}"
        ticket = {**payload, "approval_id": approval_id, "status": "PENDING", "token": None, "consumed": False}
        self.tickets[approval_id] = ticket
        return {"approval_id": approval_id, "status": "PENDING_APPROVAL"}

    def approve_for_test(self, approval_id: str) -> str:
        token = f"tok-{uuid.uuid4().hex}"
        self.tickets[approval_id]["status"] = "APPROVED"
        self.tickets[approval_id]["token"] = token
        return token

    def verify_and_consume(self, approval_id: str, approval_token: str, service_id: str, action_type: str) -> tuple[bool, str]:
        ticket = self.tickets.get(approval_id)
        if not ticket:
            return False, "Unknown approval_id."
        if ticket["status"] != "APPROVED":
            return False, f"Approval ticket is not approved (status={ticket['status']})."
        if ticket["consumed"]:
            return False, "Approval token has already been consumed (replay blocked)."
        if ticket["token"] != approval_token:
            return False, "Invalid approval_token."
        if ticket["service_id"] != service_id or ticket["action_type"] != action_type:
            return False, "Approval token scope mismatch (service_id or action_type altered)."
        ticket["consumed"] = True
        return True, "ok"


def build_action_app(
    arena: ArenaClient | None = None,
    bearer_token: str | None = None,
    bff_url: str | None = None,
    approval_store: InMemoryApprovalStore | None = None,
    postmortem_dir: Path | None = None,
):
    client = arena or ArenaClient()
    token = bearer_token if bearer_token is not None else os.getenv("MCP_ACTION_TOKEN", "nw-action-dev-token")
    bff_base = (bff_url if bff_url is not None else os.getenv("BFF_INTERNAL_URL", "")).rstrip("/")
    local_store = approval_store or InMemoryApprovalStore()
    pm_dir = postmortem_dir or (Path(__file__).resolve().parents[1] / "knowledge-base" / "generated")

    async def dry_run_remediation(args: dict[str, Any]) -> dict[str, Any]:
        service_id = str(args.get("service_id", ""))
        action_type = str(args.get("action_type", ""))
        params = args.get("params") or {}
        blocked = inspect_action_safety(service_id, action_type, params)
        if blocked:
            return blocked
        return await client.dry_run_remediation(service_id, action_type, params)

    async def request_human_approval(args: dict[str, Any]) -> dict[str, Any]:
        service_id = str(args.get("service_id", ""))
        action_type = str(args.get("action_type", ""))
        params = args.get("params") or {}
        blocked = inspect_action_safety(service_id, action_type, params)
        if blocked:
            return blocked

        payload = {
            "incident_id": str(args.get("incident_id", "inc-manual")),
            "service_id": service_id,
            "action_type": action_type,
            "params": params,
            "risk_level": str(args.get("risk_level", "L3_HIGH_RISK")),
            "reason": str(args.get("reason", "")),
            "rollback_plan": str(args.get("rollback_plan", "")),
        }
        if bff_base:
            async with httpx.AsyncClient(timeout=10.0) as http:
                resp = await http.post(f"{bff_base}/api/v1/warroom/approvals", json=payload)
                resp.raise_for_status()
                return resp.json()
        return local_store.create(payload)

    async def execute_remediation(args: dict[str, Any]) -> dict[str, Any]:
        service_id = str(args.get("service_id", ""))
        action_type = str(args.get("action_type", ""))
        params = args.get("params") or {}
        approval_id = str(args.get("approval_id", ""))
        approval_token = str(args.get("approval_token", ""))

        blocked = inspect_action_safety(service_id, action_type, params)
        if blocked:
            return blocked

        if not approval_id or not approval_token:
            return {
                "status": "BLOCKED_BY_SAFETY_GUARD",
                "rule_id": "SEC-005",
                "reason": "Missing approval_id or approval_token. Human-in-the-loop approval is mandatory.",
            }

        if bff_base:
            async with httpx.AsyncClient(timeout=10.0) as http:
                resp = await http.post(
                    f"{bff_base}/api/v1/warroom/approvals/verify",
                    json={
                        "approval_id": approval_id,
                        "approval_token": approval_token,
                        "service_id": service_id,
                        "action_type": action_type,
                    },
                )
                ver = resp.json()
                ok, reason = bool(ver.get("valid")), str(ver.get("reason", "Verification failed"))
        else:
            ok, reason = local_store.verify_and_consume(approval_id, approval_token, service_id, action_type)

        if not ok:
            return {
                "status": "BLOCKED_BY_SAFETY_GUARD",
                "rule_id": "SEC-006",
                "reason": f"Approval verification rejected: {reason}",
            }

        return await client.execute_remediation(service_id, action_type, params)

    async def verify_service_health(args: dict[str, Any]) -> dict[str, Any]:
        return await client.check_health(service_id=str(args["service_id"]))

    async def save_postmortem_draft(args: dict[str, Any]) -> dict[str, Any]:
        pm_dir.mkdir(parents=True, exist_ok=True)
        incident_id = re.sub(r"[^a-zA-Z0-9_-]", "_", str(args.get("incident_id", "inc")))
        ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        file_path = pm_dir / f"PM-{incident_id}-{ts}.md"
        content = str(args.get("markdown_content", ""))
        file_path.write_text(content, encoding="utf-8")
        return {
            "saved": True,
            "path": str(file_path),
            "title": str(args.get("title", "")),
            "root_cause": str(args.get("root_cause", "")),
        }

    tools = [
        MCPToolSpec(
            name="dry_run_remediation",
            description="Simulate a remediation action and return risk level, impact summary, and rollback plan.",
            input_schema={
                "type": "object",
                "properties": {
                    "service_id": {"type": "string"},
                    "action_type": {"type": "string"},
                    "params": {"type": "object", "default": {}},
                },
                "required": ["service_id", "action_type"],
            },
            handler=dry_run_remediation,
        ),
        MCPToolSpec(
            name="request_human_approval",
            description="Create a human-in-the-loop approval ticket in the NightWatch SRE War Room before any mutating action.",
            input_schema={
                "type": "object",
                "properties": {
                    "incident_id": {"type": "string"},
                    "service_id": {"type": "string"},
                    "action_type": {"type": "string"},
                    "params": {"type": "object", "default": {}},
                    "risk_level": {"type": "string"},
                    "reason": {"type": "string"},
                    "rollback_plan": {"type": "string"},
                },
                "required": ["incident_id", "service_id", "action_type", "risk_level", "reason", "rollback_plan"],
            },
            handler=request_human_approval,
        ),
        MCPToolSpec(
            name="execute_remediation",
            description="Execute an allowlisted remediation action. Requires valid single-use human approval_id and approval_token.",
            input_schema={
                "type": "object",
                "properties": {
                    "service_id": {"type": "string"},
                    "action_type": {"type": "string"},
                    "params": {"type": "object", "default": {}},
                    "approval_id": {"type": "string"},
                    "approval_token": {"type": "string"},
                },
                "required": ["service_id", "action_type", "approval_id", "approval_token"],
            },
            handler=execute_remediation,
        ),
        MCPToolSpec(
            name="verify_service_health",
            description="Verify post-remediation health probes, error rate, latency, and memory recovery.",
            input_schema={
                "type": "object",
                "properties": {"service_id": {"type": "string"}},
                "required": ["service_id"],
            },
            handler=verify_service_health,
        ),
        MCPToolSpec(
            name="save_postmortem_draft",
            description="Save a structured Markdown postmortem draft for knowledge-base feedback loop.",
            input_schema={
                "type": "object",
                "properties": {
                    "incident_id": {"type": "string"},
                    "title": {"type": "string"},
                    "root_cause": {"type": "string"},
                    "markdown_content": {"type": "string"},
                },
                "required": ["incident_id", "title", "root_cause", "markdown_content"],
            },
            handler=save_postmortem_draft,
        ),
    ]

    return create_mcp_app(
        server_name="nightwatch-action-mcp",
        server_version="1.0.0",
        tools=tools,
        bearer_token=token,
    )


app = build_action_app()
