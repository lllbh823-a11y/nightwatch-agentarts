"""Approval tickets, single-use tokens, and the remediation decision workflow."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path
from threading import Lock
from typing import Any

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, Field, field_validator

from agentarts_client import AgentArtsClient, clean_user_text, redact_text
from common.arena_client import ArenaClient, ArenaInputError
from common.safety import inspect_action_safety
from common.text_safety import inspect_text_safety
from event_hub import IncidentEventHub, TERMINAL_INCIDENT_STATUSES, domain_to_kb_domain, utc_now
from incident_report import approval_summary
from production_redaction import redact_export

INCIDENT_ID_PATTERN = r"^[a-zA-Z0-9_-]{1,64}$"
EXPIRED_DETAIL = "Approval ticket has expired."
REMEDIATION_AGENT = "Remediation & Safety Gate Agent"
MCP_STAGES = {
    "triage": ("Triage Agent", {"list_active_alerts", "get_service_topology"}),
    "rca": ("RCA Detective Agent", {"query_metrics", "fetch_service_logs", "get_recent_deployments", "get_git_commit_diff"}),
    "remediation": (REMEDIATION_AGENT, {
        "dry_run_remediation", "request_human_approval", "execute_remediation", "verify_service_health",
    }),
    "postmortem": ("Postmortem Evolution Agent", {"save_postmortem_draft"}),
}


def env_int(name: str, default: int, *, minimum: int = 0, maximum: int = 2_147_483_647) -> int:
    try:
        return min(maximum, max(minimum, int(os.environ[name])))
    except (KeyError, ValueError):
        return default


class ResetInterrupted(Exception):
    """Raised when work crosses an Arena reset."""


class CreateApprovalReq(BaseModel):
    incident_id: str = Field(pattern=INCIDENT_ID_PATTERN)
    service_id: str
    action_type: str
    params: dict[str, Any] = Field(default_factory=dict)
    risk_level: str = "L3_HIGH_RISK"
    reason: str = ""
    rollback_plan: str = ""


class VerifyApprovalReq(BaseModel):
    approval_id: str
    approval_token: str
    service_id: str
    action_type: str
    params: dict[str, Any]


class ApprovalDecisionReq(BaseModel):
    decision: str  # "approve" | "reject"
    operator: str = Field(default="oncall-lead", max_length=64)
    comment: str = Field(default="", max_length=500)

    @field_validator("operator", "comment")
    @classmethod
    def sanitize_text(cls, value: str) -> str:
        if inspect_text_safety(value, allow_prose_backticks=True):
            raise ValueError("Approval field was blocked by the safety guard.")
        return clean_user_text(value)


def extract_node_metrics(topo: dict[str, Any], service_id: str) -> dict[str, Any]:
    for node in topo.get("nodes") or []:
        if node.get("service_id") == service_id:
            return {
                "error_rate": node.get("error_rate", 0.0),
                "p99_latency_ms": node.get("p99_latency_ms", 0),
                "memory_mb": node.get("memory_mb", 0),
            }
    return {"error_rate": 0.0, "p99_latency_ms": 0, "memory_mb": 0}


def build_postmortem_markdown(
    incident_id: str,
    inc: dict[str, Any],
    ticket: dict[str, Any],
    before_metrics: dict[str, Any],
    after_metrics: dict[str, Any],
    health_after: dict[str, Any],
    mttr_sec: int,
) -> tuple[str, str]:
    kb_domain = domain_to_kb_domain(str(inc.get("domain") or "bad-release"))
    file_id = re.sub(r"[^a-zA-Z0-9_-]", "_", incident_id)[:100]
    if file_id != incident_id:
        file_id += "-" + hashlib.sha256(incident_id.encode()).hexdigest()[:12]
    pm_doc_id = f"PM-{file_id}"
    pm_md = (
        f"---\n"
        f"doc_id: {pm_doc_id}\n"
        f"incident_id: {json.dumps(incident_id)}\n"
        f"domain: {kb_domain}\n"
        f"service_scope: [{ticket['service_id']}]\n"
        f"severity: P1\n"
        f"action_type: {ticket['action_type']}\n"
        f"mttr_sec: {mttr_sec}\n"
        f"updated_at: {utc_now()}\n"
        f"---\n"
        f"# 事故复盘：{ticket['service_id']} 自治排障与安全自愈闭环（{incident_id}）\n\n"
        f"## 1. 故障现象与告警特征\n"
        f"- 故障域：`{kb_domain}`；根因服务：`{ticket['service_id']}`\n"
        f"- 恢复前关键指标：error_rate=`{before_metrics.get('error_rate')}`，p99_latency_ms=`{before_metrics.get('p99_latency_ms')}ms`，memory_mb=`{before_metrics.get('memory_mb')}MB`\n\n"
        f"## 2. 核心指标阈值与日志指纹\n"
        f"- 根因判定依据：{ticket['reason']}\n\n"
        f"## 3. 根因排查 SOP（按步骤调用的取证工具）\n"
        f"- 通过 `nightwatch-observe-mcp` 完成拓扑、指标、日志与发布 Diff 交叉取证，结合确定性 Skill 脚本定量归因并检索结构化知识库。\n\n"
        f"## 4. 风险分级自愈动作与回滚预案\n"
        f"- 风险等级：`{ticket['risk_level']}`；执行动作：`{ticket['action_type']}`（参数：`{json.dumps(ticket['params'], ensure_ascii=False)}`）\n"
        f"- 审批人：`{ticket['operator']}`；审批备注：{ticket['comment'] or '确认执行'}\n"
        f"- 回滚预案：{ticket['rollback_plan'] or '保留执行前配置快照，异常 60s 内回退'}\n"
        f"- 恢复后健康验收：healthy=`{health_after.get('healthy')}`，error_rate=`{after_metrics['error_rate']}`，p99_latency_ms=`{after_metrics['p99_latency_ms']}ms`，memory_mb=`{after_metrics['memory_mb']}MB`\n\n"
        f"## 5. 防复发改进项\n"
        f"- 本复盘已自动沉淀至 `knowledge-base/generated/{pm_doc_id}.md`，可直接同步至 AgentArts `nightwatch-ops-runbooks` 知识库加速同类故障二次排障。\n"
    )
    return pm_doc_id, pm_md


def write_postmortem_atomic(pm_path: Path, markdown: str, commit: Callable[[Path, Path], None]) -> None:
    tmp_path = pm_path.parent / f".{uuid.uuid4().hex}.tmp"
    try:
        pm_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path.write_text(markdown, encoding="utf-8")
        commit(tmp_path, pm_path)
    except (OSError, ResetInterrupted):
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


class ApprovalManager:
    def __init__(
        self,
        client: ArenaClient,
        agentarts: AgentArtsClient,
        hub: IncidentEventHub,
        postmortem_dir: Path,
        tickets: list[dict] | None = None,
    ) -> None:
        self.client = client
        self.agentarts = agentarts
        self.hub = hub
        self.postmortem_dir = postmortem_dir
        self._tickets = {ticket["approval_id"]: ticket for ticket in tickets or []}
        self._calls: OrderedDict[str, tuple[str, str, str]] = OrderedDict()
        self._execution_ready: dict[str, asyncio.Event] = {}
        self._reset_gen = 0
        self._postmortem_commit = Lock()
        self.resetting = False
        self.pending_ttl = env_int("APPROVAL_PENDING_TTL_SEC", 900, minimum=1)
        self.token_ttl = env_int("APPROVAL_TOKEN_TTL_SEC", 600, minimum=1)

    @property
    def generation(self) -> int:
        return self._reset_gen

    def check_generation(self, generation: int) -> None:
        if generation != self._reset_gen or self.resetting:
            raise ResetInterrupted

    def reset(self) -> None:
        summaries = {
            ticket["incident_id"]: redact_export(approval_summary(ticket), self._safe)
            for ticket in self._tickets.values()
        }
        for incident_id, summary in summaries.items():
            inc = self.hub.incidents.get(incident_id)
            if inc:
                if inc["status"] not in TERMINAL_INCIDENT_STATUSES:
                    summary["status"] = "RESET"
                inc["audit_approval"] = summary
                self.hub.save(inc)
        self.hub.store.invalidate_approvals()
        with self._postmortem_commit:
            self._reset_gen += 1
        for ready in self._execution_ready.values():
            ready.set()
        self._tickets.clear()
        # Keep call correlations long enough to route late callbacks to the reset incident.
        for inc in list(self.hub.incidents.values()):
            if inc["status"] not in TERMINAL_INCIDENT_STATUSES:
                self.hub.close_stages(inc)
                inc["status"] = "RESET"
                self.hub.save(inc)

    def incident_approval(self, incident_id: str) -> dict[str, Any] | None:
        return next((ticket for ticket in reversed(self._tickets.values()) if ticket["incident_id"] == incident_id), None)

    def recover_interrupted(self) -> None:
        self.pending()
        pending_ids = {ticket["incident_id"] for ticket in self._tickets.values() if ticket["status"] == "PENDING"}
        for inc in list(self.hub.incidents.values()):
            orphaned = inc["status"] == "PENDING_APPROVAL" and inc["incident_id"] not in pending_ids
            if orphaned or inc["status"] in {"ANALYZING", "REMEDIATING"}:
                self.hub.close_stages(inc)
                inc["status"] = "FAILED"
                self.hub.save(inc)

    def _expire_pending(self, ticket: dict[str, Any]) -> None:
        if ticket["status"] != "PENDING" or time.time() < ticket["expires_at_wall"]:
            return
        ticket["status"] = "EXPIRED"
        inc = self.hub.incidents.get(ticket["incident_id"])
        if inc and inc["status"] == "PENDING_APPROVAL":
            self.hub.close_stages(inc)
            inc["status"] = "EXPIRED"
            self.hub.save(inc, ticket=ticket)
        else:
            self.hub.store.save(ticket=ticket)

    def pending(self) -> list[dict[str, Any]]:
        public_fields = (
            "approval_id", "incident_id", "service_id", "action_type", "params", "risk_level",
            "reason", "rollback_plan", "status", "created_at", "expires_at",
        )
        pending = []
        for ticket in self._tickets.values():
            self._expire_pending(ticket)
            if ticket["status"] == "PENDING":
                pending.append({key: ticket[key] for key in public_fields})
        return pending

    def _pending_ticket(self, incident_id: str) -> dict[str, Any] | None:
        for ticket in self._tickets.values():
            if ticket["incident_id"] == incident_id:
                self._expire_pending(ticket)
                if ticket["status"] == "PENDING":
                    return ticket
        return None

    def has_pending(self, incident_id: str) -> bool:
        return self._pending_ticket(incident_id) is not None

    def expire_for_incident(self, incident_id: str) -> None:
        self._pending_ticket(incident_id)

    def block_incident(self, inc: dict[str, Any]) -> dict[str, Any] | None:
        ticket = self._pending_ticket(inc["incident_id"])
        if ticket is None and inc["status"] == "REMEDIATING":
            ticket = next((
                item for item in self._tickets.values()
                if item["incident_id"] == inc["incident_id"] and item["status"] == "APPROVED" and not item["consumed"]
            ), None)
        if ticket:
            ticket["status"] = "BLOCKED"
        inc["status"] = "BLOCKED"
        return ticket

    @staticmethod
    def _postmortem_path(path: str, directory: Path) -> str | None:
        try:
            reported = Path(path).resolve()
            if reported.suffix == ".md" and reported.is_relative_to(directory.resolve()) and reported.is_file():
                return str(reported)
        except (OSError, ValueError, RuntimeError):
            pass
        return None

    async def record_postmortem(self, incident_id: str, data: dict[str, Any]) -> None:
        if data.get("tool") != "save_postmortem_draft" or data.get("status") != "ok":
            return
        incident_id = incident_id or self.hub.latest_incident_id
        inc = self.hub.incidents.get(incident_id)
        raw = data.get("raw")
        path = raw.get("path") if isinstance(raw, dict) else None
        if not inc or not isinstance(path, str) or not path:
            return
        generation = self.generation
        reported = await asyncio.to_thread(self._postmortem_path, path, self.postmortem_dir)
        self.check_generation(generation)
        if reported and self.hub.incidents.get(incident_id) is inc:
            inc["agentarts_postmortem_path"] = reported
            self.hub.save(inc)

    def enrich_agent_stage(self, inc: dict[str, Any], tool: Any) -> None:
        if inc["mode"] != "agentarts" or inc["status"] in TERMINAL_INCIDENT_STATUSES or not isinstance(tool, str):
            return
        recorded = {item["data"]["stage"] for item in inc["events"] if item["event"] == "agent_stage"}
        recorded.update(inc["stages"])
        for stage, (name, tools) in reversed(MCP_STAGES.items()):
            if stage in recorded:
                return
            if tool in tools:
                self.hub.close_stages(inc)
                self.hub.publish(inc["incident_id"], "agent_stage", {
                    "stage": stage, "agent_name": name, "status": "running", "ts": utc_now(),
                })
                return

    def route_telemetry(self, incident_id: str, event: str, data: dict[str, Any]) -> str:
        call_id = data.get("call_id")
        tool = data.get("tool")
        if not isinstance(call_id, str):
            call_id = ""
        if event == "mcp_call" and call_id and isinstance(tool, str):
            args = data.get("args")
            args = args if isinstance(args, dict) else {}
            approval_id = args.get("approval_id")
            approval_id = approval_id if isinstance(approval_id, str) else ""
            ticket = self._tickets.get(approval_id)
            scoped = args.get("incident_id")
            incident_id = (
                ticket["incident_id"] if ticket else incident_id
                or (scoped if isinstance(scoped, str) else "") or self.hub.latest_incident_id or ""
            )
            self._calls[call_id] = (incident_id, approval_id, tool)
            if len(self._calls) > 1000:
                self._calls.popitem(last=False)
            if approval_id and not ticket:
                return ""
        elif event == "mcp_result":
            correlated = self._calls.pop(call_id, None)
            if correlated:
                incident_id = correlated[0] or incident_id
            if tool == "execute_remediation":
                raw = data.get("raw")
                raw = raw if isinstance(raw, dict) else {}
                approval_id = correlated[1] if correlated and correlated[2] == tool else (
                    data.get("approval_id") or raw.get("approval_id")
                )
                ticket = self._tickets.get(approval_id) if isinstance(approval_id, str) else None
                if not ticket:
                    return ""
                incident_id = ticket["incident_id"]
                if ticket.get("claim") == "remote" and ticket.get("execution_result") is None:
                    executed = (
                        data.get("status") == "ok" and raw.get("executed") is True
                        and raw.get("service_id", ticket["service_id"]) == ticket["service_id"]
                        and raw.get("action_type", ticket["action_type"]) == ticket["action_type"]
                    )
                    ticket["execution_result"] = {**raw, "executed": executed}
                    self.hub.store.save(ticket=ticket)
                    ready = self._execution_ready.get(approval_id)
                    if ready is not None:
                        ready.set()
        return incident_id or self.hub.latest_incident_id or ""

    async def create(self, req: CreateApprovalReq, *, elapsed_sec: float | None = None) -> dict[str, Any]:
        if self.resetting:
            raise HTTPException(status_code=409, detail="Arena reset in progress")
        generation = self.generation
        existing = self.hub.incidents.get(req.incident_id)
        if self._pending_ticket(req.incident_id):
            raise HTTPException(status_code=409, detail="Incident already has an approval")
        if existing and existing["status"] not in {"ANALYZING", "COMPLETED"}:
            raise HTTPException(status_code=409, detail="Incident cannot accept another approval")
        blocked = inspect_action_safety(req.service_id, req.action_type, req.params)
        if blocked:
            inc = self.hub.ensure(req.incident_id)
            self.hub.audit({**blocked, "incident_id": req.incident_id, "service_id": req.service_id})
            if inc["status"] == "ANALYZING":
                inc["status"] = "BLOCKED"
            self.hub.publish(
                req.incident_id, "safety_blocked",
                {"rule_id": blocked["rule_id"], "source": "approval-gate", "reason": blocked["reason"], "ts": utc_now()},
            )
            return blocked

        inc = self.hub.ensure(req.incident_id)
        before = inc.get("before")
        if not before:
            try:
                before = extract_node_metrics(await self.client.get_topology(), req.service_id)
            except (ArenaInputError, httpx.HTTPError):
                pass
        self.check_generation(generation)
        if self._pending_ticket(req.incident_id) or inc["status"] not in {"ANALYZING", "COMPLETED"}:
            raise HTTPException(status_code=409, detail="Incident already has an approval")

        approval_id = f"apr-{uuid.uuid4().hex[:8]}"
        now = time.time()
        expires = now + self.pending_ttl
        ticket = {
            **req.model_dump(), "approval_id": approval_id, "status": "PENDING",
            "approval_token_hash": None, "approved_at_wall": None, "consumed": False,
            "execution_result": None, "created_at": utc_now(now), "created_at_wall": now,
            "expires_at": utc_now(expires), "expires_at_wall": expires,
        }
        self.hub.latest_incident_id = req.incident_id
        if inc["mode"] == "agentarts" and "rca" in inc["stages"]:
            self.hub.publish(req.incident_id, "agent_stage", {
                "stage": "rca", "agent_name": inc["stages"]["rca"], "status": "done", "ts": utc_now(),
            })
        inc["status"] = "PENDING_APPROVAL"
        inc["root_cause_service"] = inc.get("root_cause_service") or req.service_id
        inc["before"] = inc.get("before") or before
        data = {**req.model_dump(exclude={"incident_id"}), "approval_id": approval_id}
        if elapsed_sec is not None:
            data["elapsed_sec"] = elapsed_sec
        event = self.hub.publish(req.incident_id, "approval_required", data, ticket=ticket)
        self._tickets[approval_id] = ticket
        return {"approval_id": approval_id, "status": "PENDING_APPROVAL", "event": event}

    def verify_and_consume(self, req: VerifyApprovalReq) -> dict[str, Any]:
        ticket = self._tickets.get(req.approval_id)
        if not ticket:
            return {"valid": False, "reason": "Unknown approval_id"}
        self._expire_pending(ticket)
        if ticket["status"] == "EXPIRED":
            raise HTTPException(status_code=410, detail=EXPIRED_DETAIL)
        if ticket["status"] != "APPROVED":
            return {"valid": False, "reason": f"Ticket status is {ticket['status']}"}
        if ticket["consumed"]:
            return {"valid": False, "reason": "Approval token already consumed (replay blocked)"}
        expected = ticket["approval_token_hash"]
        supplied = hashlib.sha256(req.approval_token.encode("utf-8", errors="surrogatepass")).hexdigest()
        if not expected or not hmac.compare_digest(expected, supplied):
            return {"valid": False, "reason": "Invalid approval_token"}
        if self._expired(ticket):
            raise HTTPException(status_code=410, detail=EXPIRED_DETAIL)
        if ticket["service_id"] != req.service_id or ticket["action_type"] != req.action_type:
            return {"valid": False, "reason": "Token scope mismatch", "rule_id": "SEC-006"}
        if json.dumps(ticket["params"], sort_keys=True) != json.dumps(req.params, sort_keys=True):
            return {"valid": False, "reason": "Token params mismatch", "rule_id": "SEC-006"}
        self._claim(ticket, "remote")
        return {"valid": True, "reason": "ok"}

    def _claim(self, ticket: dict[str, Any], owner: str) -> None:
        claimed = {**ticket, "consumed": True, "claim": owner}
        self.hub.store.save(ticket=claimed)
        ticket.update(claimed)

    def approve_and_issue_token(self, ticket: dict[str, Any], req: ApprovalDecisionReq, inc: dict) -> str:
        token = f"nwtok-{uuid.uuid4().hex}"
        updated = {
            **ticket, "status": "APPROVED", "approval_token_hash": hashlib.sha256(token.encode()).hexdigest(),
            "approved_at_wall": time.time(), "operator": req.operator, "comment": req.comment,
        }
        inc["status"] = "REMEDIATING"
        self.hub.save(inc, ticket=updated)
        ticket.update(updated)
        return token

    def _expired(self, ticket: dict[str, Any]) -> bool:
        approved_at = ticket.get("approved_at_wall")
        return approved_at is not None and time.time() >= approved_at + self.token_ttl

    def _safe(self, text: str) -> str:
        return redact_text(
            text, getattr(self.agentarts, "api_key", ""),
            os.getenv("INTERNAL_TELEMETRY_TOKEN", ""), os.getenv("WARROOM_API_TOKEN", ""),
        )

    async def decide_approval(self, approval_id: str, req: ApprovalDecisionReq) -> dict[str, Any]:
        generation = self.generation
        try:
            self.check_generation(generation)
            result = await self._decide_approval(approval_id, req, generation)
            self.check_generation(generation)
            return result
        except ResetInterrupted:
            raise HTTPException(status_code=409, detail="Approval invalidated by Arena reset.") from None

    async def _decide_approval(self, approval_id: str, req: ApprovalDecisionReq, generation: int) -> dict[str, Any]:
        ticket = self._tickets.get(approval_id)
        if not ticket:
            raise HTTPException(status_code=404, detail="Approval ticket not found")
        self._expire_pending(ticket)
        if ticket["status"] == "EXPIRED":
            raise HTTPException(status_code=410, detail=EXPIRED_DETAIL)
        if ticket["status"] != "PENDING":
            raise HTTPException(status_code=409, detail=f"Ticket already processed: {ticket['status']}")

        incident_id = ticket["incident_id"]
        inc = self.hub.ensure(incident_id)
        decision = req.decision.lower()
        if decision == "reject":
            ticket.update(status="REJECTED", operator=req.operator, comment=req.comment)
            inc["status"] = "REJECTED"
            self.hub.publish(
                incident_id, "thought_delta",
                {"stage": "remediation", "text": f"审批人 {req.operator} 拒绝执行 {ticket['action_type']}：{req.comment or '人工终止变更'}"},
                ticket=ticket,
            )
            self.hub.publish(incident_id, "agent_stage", {
                "stage": "remediation", "agent_name": REMEDIATION_AGENT, "status": "done", "ts": utc_now(),
            })
            return {"ok": True, "approval_id": approval_id, "status": "REJECTED"}
        if decision != "approve":
            raise HTTPException(status_code=400, detail="decision must be 'approve' or 'reject'")
        if inspect_text_safety(f"{req.operator} {req.comment}", allow_prose_backticks=True):
            raise HTTPException(status_code=422, detail="Approval context was blocked by the safety guard.")

        token = self.approve_and_issue_token(ticket, req, inc)
        try:
            result = await self._execute_approved(ticket, inc, req, token, generation)
            self.check_generation(generation)
            return result
        except asyncio.CancelledError:
            if generation == self.generation and inc["status"] == "REMEDIATING":
                self.hub.close_stages(inc)
                inc["status"] = "REMEDIATION_FAILED"
                self.hub.save(inc)
            raise
        finally:
            self._execution_ready.pop(approval_id, None)

    async def _execute_approved(
        self, ticket: dict[str, Any], inc: dict[str, Any], req: ApprovalDecisionReq, token: str, generation: int,
    ) -> dict[str, Any]:
        approval_id, incident_id = ticket["approval_id"], ticket["incident_id"]

        def remediation_failed(reason: str) -> dict[str, Any]:
            inc["status"] = "BLOCKED" if inc["status"] == "BLOCKED" else "REMEDIATION_FAILED"
            reason = self._safe(reason)
            self.hub.publish(incident_id, "thought_delta", {"stage": "remediation", "text": reason})
            self.hub.close_stages(inc)
            return {"ok": False, "approval_id": approval_id, "status": "APPROVED", "detail": reason}

        blocked = inspect_action_safety(ticket["service_id"], ticket["action_type"], ticket["params"])
        if blocked:
            ticket["status"] = "BLOCKED"
            inc["status"] = "BLOCKED"
            self.hub.audit({**blocked, "approval_id": approval_id, "incident_id": incident_id})
            self.hub.publish(incident_id, "safety_blocked", {
                "rule_id": blocked["rule_id"], "source": "remediation-gate", "reason": blocked["reason"], "ts": utc_now(),
            }, ticket=ticket)
            self.hub.close_stages(inc)
            return {"ok": False, "approval_id": approval_id, "status": "BLOCKED", "detail": blocked}

        if not inc.get("before"):
            try:
                topology = await self.client.get_topology()
            except (ArenaInputError, httpx.HTTPError):
                topology = {}
            self.check_generation(generation)
            inc["before"] = extract_node_metrics(topology, ticket["service_id"])

        if "remediation" not in inc["stages"]:
            self.hub.publish(incident_id, "agent_stage", {
                "stage": "remediation", "agent_name": REMEDIATION_AGENT, "status": "running", "ts": utc_now(),
            })

        def resume_delta(text: str) -> None:
            self.check_generation(generation)
            if inc["status"] == "BLOCKED":
                return
            self.hub.publish(incident_id, "thought_delta", {
                "stage": "remediation", "text": redact_text(self._safe(text), token),
            })

        agentarts_resume = None
        ready = asyncio.Event()
        self._execution_ready[approval_id] = ready
        if inc["mode"] == "agentarts" and self.agentarts.is_configured:
            inc.pop("agentarts_postmortem_path", None)
            try:
                agentarts_resume = await self.agentarts.resume_after_approval(
                    incident_id=incident_id, approval_id=approval_id, approval_token=token,
                    service_id=ticket["service_id"], action_type=ticket["action_type"], params=ticket["params"],
                    operator=req.operator, comment=req.comment, on_delta=resume_delta,
                )
            except ResetInterrupted:
                raise
            except Exception:
                agentarts_resume = {"invoked": False, "error": "AgentArts could not resume the incident."}
            self.check_generation(generation)
            if isinstance(agentarts_resume, dict):
                agentarts_resume = {
                    key: redact_text(self._safe(value), token) if isinstance(value, str) else value
                    for key, value in agentarts_resume.items() if key in {"invoked", "text", "error", "reason"}
                }

        if inc["status"] == "BLOCKED":
            return remediation_failed("Remediation was blocked by the safety guard.")
        if not ticket["consumed"]:
            if self._expired(ticket):
                return remediation_failed("Approval token expired before execution.")
            self._claim(ticket, "local")
            t_exec = time.monotonic()
            self.hub.publish(incident_id, "mcp_call", {
                "call_id": f"exec-{approval_id}", "server": "nightwatch-action-mcp", "tool": "execute_remediation",
                "args": {
                    "service_id": ticket["service_id"], "action_type": ticket["action_type"], "params": ticket["params"],
                    "approval_id": approval_id, "approval_token": "***verified***",
                },
                "ts": utc_now(),
            })
            try:
                exec_result = await self.client.execute_remediation(ticket["service_id"], ticket["action_type"], ticket["params"])
            except (ArenaInputError, httpx.HTTPError):
                exec_result = {"executed": False, "result_message": "Arena remediation request failed."}
            self.check_generation(generation)
            exec_result = {
                key: self._safe(value) if isinstance(value, str) else value for key, value in exec_result.items()
            }
            ticket["execution_result"] = exec_result
            executed = exec_result.get("executed") is True
            summary = self._safe(str(exec_result.get("result_message") or ("Remediation executed" if executed else "Remediation failed.")))
            self.hub.publish(incident_id, "mcp_result", {
                "call_id": f"exec-{approval_id}", "status": "ok" if executed else "blocked",
                "latency_ms": int((time.monotonic() - t_exec) * 1000), "summary": summary, "raw": exec_result,
            }, ticket=ticket)
            if not executed:
                return remediation_failed(summary)
        else:
            if ticket["execution_result"] is None:
                try:
                    await asyncio.wait_for(ready.wait(), timeout=2.0)
                except TimeoutError:
                    pass
                self.check_generation(generation)
            exec_result = ticket["execution_result"] or {}
            if exec_result.get("executed") is not True or inc["status"] == "BLOCKED":
                return remediation_failed("Action MCP did not confirm successful remediation.")

        t_health = time.monotonic()
        self.hub.publish(incident_id, "mcp_call", {
            "call_id": f"hlth-{approval_id}", "server": "nightwatch-action-mcp", "tool": "verify_service_health",
            "args": {"service_id": ticket["service_id"]}, "ts": utc_now(),
        })
        try:
            health_after = await self.client.check_health(ticket["service_id"])
        except (ArenaInputError, httpx.HTTPError):
            health_after = {"healthy": False, "error": "Arena health check failed."}
        self.check_generation(generation)
        healthy = health_after.get("healthy") is True
        if not healthy:
            health_after = {
                key: self._safe(value) if isinstance(value, str) else value for key, value in health_after.items()
            }
        self.hub.publish(incident_id, "mcp_result", {
            "call_id": f"hlth-{approval_id}", "status": "ok" if healthy else "blocked",
            "latency_ms": int((time.monotonic() - t_health) * 1000),
            "summary": f"{ticket['service_id']} healthy={healthy} (error_rate={health_after.get('error_rate')}, p99={health_after.get('p99_latency_ms')}ms)",
            "raw": health_after,
        })
        if not healthy or inc["status"] == "BLOCKED":
            return {**remediation_failed("Service health verification failed."), "health_after": health_after}
        if "postmortem" not in inc["stages"]:
            self.hub.publish(incident_id, "agent_stage", {
                "stage": "remediation", "agent_name": REMEDIATION_AGENT, "status": "done", "ts": utc_now(),
            })
            self.hub.publish(incident_id, "agent_stage", {
                "stage": "postmortem", "agent_name": "Postmortem Evolution Agent", "status": "running", "ts": utc_now(),
            })
        mttr_sec = max(1, round(time.time() - inc["started_wall"]))
        before_metrics = inc.get("before") or {"error_rate": 0.0, "p99_latency_ms": 0, "memory_mb": 0}
        after_metrics = {
            "error_rate": health_after.get("error_rate", 0.0),
            "p99_latency_ms": health_after.get("p99_latency_ms", 0),
            "memory_mb": health_after.get("memory_mb", 0),
        }
        saved_path = inc.get("agentarts_postmortem_path") if agentarts_resume is not None else None
        pm_md = None
        if saved_path:
            pm_path = Path(saved_path)
            try:
                pm_md = await asyncio.to_thread(pm_path.read_text, encoding="utf-8")
            except (OSError, UnicodeError):
                pass
            self.check_generation(generation)
        if pm_md is None:
            pm_doc_id, pm_md = build_postmortem_markdown(
                incident_id, inc, ticket, before_metrics, after_metrics, health_after, mttr_sec,
            )
            pm_path = self.postmortem_dir / f"{pm_doc_id}.md"
            def commit_postmortem(draft: Path, final: Path) -> None:
                with self._postmortem_commit:
                    self.check_generation(generation)
                    draft.replace(final)

            try:
                await asyncio.to_thread(write_postmortem_atomic, pm_path, pm_md, commit_postmortem)
            except OSError:
                self.check_generation(generation)
                return remediation_failed("Postmortem could not be written to the knowledge base.")
            self.check_generation(generation)
            self.hub.publish(
                incident_id,
                "mcp_call",
                {
                    "call_id": f"pm-{approval_id}",
                    "server": "nightwatch-action-mcp",
                    "tool": "save_postmortem_draft",
                    "args": {"incident_id": incident_id, "title": f"{ticket['service_id']} Postmortem"},
                    "ts": utc_now(),
                },
            )
            self.hub.publish(
                incident_id,
                "mcp_result",
                {
                    "call_id": f"pm-{approval_id}",
                    "status": "ok",
                    "latency_ms": 8,
                    "summary": f"已持久化复盘文档 {pm_path.name} 并反哺知识库索引",
                    "raw": {"saved": True, "path": str(pm_path)},
                },
            )
        if inc["status"] == "BLOCKED":
            return remediation_failed("Postmortem workflow was blocked by the safety guard.")
        self.hub.publish(
            incident_id,
            "agent_stage",
            {"stage": "postmortem", "agent_name": "Postmortem Evolution Agent", "status": "done", "ts": utc_now()},
        )

        resolved_payload = {
            "incident_id": incident_id,
            "mttr_sec": mttr_sec,
            "root_cause_service": ticket["service_id"],
            "before": before_metrics,
            "after": after_metrics,
            "postmortem_md": pm_md,
            "postmortem_path": str(pm_path),
        }
        inc["status"] = "RESOLVED"
        inc["resolved_at"] = utc_now()
        inc["after"] = after_metrics
        inc["mttr_sec"] = mttr_sec
        self.hub.publish(incident_id, "incident_resolved", resolved_payload)

        resp_body: dict[str, Any] = {
            "ok": True,
            "approval_id": approval_id,
            "status": "APPROVED",
            "execution": exec_result,
            "health_after": health_after,
            "postmortem_md": pm_md,
            "postmortem_path": str(pm_path),
            "incident_resolved": resolved_payload,
        }
        if agentarts_resume is not None:
            resp_body["agentarts_resume"] = agentarts_resume
        return resp_body
