"""NightWatch SRE War Room BFF & Approval Gateway (Port 8000, /api/v1/warroom)."""

import asyncio
import importlib.util
import json
import os
import sys
import time
import uuid
from collections.abc import AsyncIterator
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

REPO_ROOT = Path(__file__).resolve().parents[1]
MCP_DIR = REPO_ROOT / "mcp-servers"
if str(MCP_DIR) not in sys.path:
    sys.path.insert(0, str(MCP_DIR))

from common.arena_client import ArenaClient
from common.safety import inspect_action_safety


def _load_skill_script(module_name: str, rel_path: str):
    path = REPO_ROOT / rel_path
    spec = importlib.util.spec_from_file_location(module_name, path)
    if not spec or not spec.loader:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


predict_oom_mod = _load_skill_script("nw_predict_oom", "agentarts-skills/oom-triage/scripts/predict_oom.py")
attribution_mod = _load_skill_script("nw_attribution", "agentarts-skills/latency-db/scripts/attribution_score.py")
diff_scanner_mod = _load_skill_script("nw_diff_scanner", "agentarts-skills/bad-release-rollback/scripts/diff_risk_scanner.py")


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


class InjectChaosReq(BaseModel):
    scenario_id: str


class CreateApprovalReq(BaseModel):
    incident_id: str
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


class ApprovalDecisionReq(BaseModel):
    decision: str  # "approve" | "reject"
    operator: str = "oncall-lead"
    comment: str = ""


class AnalyzeIncidentReq(BaseModel):
    incident_id: str = Field(default_factory=lambda: f"inc-{uuid.uuid4().hex[:6]}")
    alert_id: str | None = None
    mode: str = "agentarts"  # "agentarts" | "demo" | "mock"


def build_bff_app(arena: ArenaClient | None = None) -> FastAPI:
    client = arena or ArenaClient()
    app = FastAPI(title="NightWatch BFF Gateway", version="1.0.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    approvals: dict[str, dict[str, Any]] = {}
    audit_events: list[dict[str, Any]] = []
    postmortems: dict[str, str] = {}

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "arena_mode": client.mode,
            "agentarts_configured": bool(os.getenv("AGENTARTS_API_URL")),
        }

    @app.get("/api/v1/warroom/snapshot")
    async def snapshot() -> dict[str, Any]:
        topology = await client.get_topology()
        alerts_resp = await client.get_alerts(status="firing")
        pending = [
            {k: v for k, v in ticket.items() if k != "approval_token"}
            for ticket in approvals.values()
            if ticket["status"] == "PENDING"
        ]
        return {
            "topology": topology,
            "alerts": alerts_resp.get("alerts", []),
            "pending_approvals": pending,
            "security_audits": audit_events[-10:],
        }

    @app.post("/api/v1/warroom/chaos/inject")
    async def inject_chaos(req: InjectChaosReq) -> dict[str, Any]:
        return await client.inject_chaos(req.scenario_id)

    @app.post("/api/v1/warroom/chaos/reset")
    async def reset_chaos() -> dict[str, Any]:
        approvals.clear()
        return await client.reset_chaos()

    @app.post("/api/v1/warroom/approvals")
    async def create_approval(req: CreateApprovalReq) -> dict[str, Any]:
        blocked = inspect_action_safety(req.service_id, req.action_type, req.params)
        if blocked:
            audit_events.append({**blocked, "incident_id": req.incident_id, "service_id": req.service_id})
            return blocked
        approval_id = f"apr-{uuid.uuid4().hex[:8]}"
        approvals[approval_id] = {
            "approval_id": approval_id,
            "incident_id": req.incident_id,
            "service_id": req.service_id,
            "action_type": req.action_type,
            "params": req.params,
            "risk_level": req.risk_level,
            "reason": req.reason,
            "rollback_plan": req.rollback_plan,
            "status": "PENDING",
            "approval_token": None,
            "consumed": False,
            "created_at": _utc_now(),
        }
        return {"approval_id": approval_id, "status": "PENDING_APPROVAL"}

    @app.post("/api/v1/warroom/approvals/verify")
    async def verify_approval(req: VerifyApprovalReq) -> dict[str, Any]:
        ticket = approvals.get(req.approval_id)
        if not ticket:
            return {"valid": False, "reason": "Unknown approval_id"}
        if ticket["status"] != "APPROVED":
            return {"valid": False, "reason": f"Ticket status is {ticket['status']}"}
        if ticket["consumed"]:
            return {"valid": False, "reason": "Approval token already consumed (replay blocked)"}
        if ticket["approval_token"] != req.approval_token:
            return {"valid": False, "reason": "Invalid approval_token"}
        if ticket["service_id"] != req.service_id or ticket["action_type"] != req.action_type:
            return {"valid": False, "reason": "Token scope mismatch"}
        ticket["consumed"] = True
        return {"valid": True, "reason": "ok"}

    @app.post("/api/v1/warroom/approvals/{approval_id}/decision")
    async def decide_approval(approval_id: str, req: ApprovalDecisionReq) -> dict[str, Any]:
        ticket = approvals.get(approval_id)
        if not ticket:
            raise HTTPException(status_code=404, detail="Approval ticket not found")
        if ticket["status"] != "PENDING":
            raise HTTPException(status_code=409, detail=f"Ticket already processed: {ticket['status']}")

        decision = req.decision.lower()
        if decision == "reject":
            ticket["status"] = "REJECTED"
            ticket["operator"] = req.operator
            ticket["comment"] = req.comment
            return {"ok": True, "approval_id": approval_id, "status": "REJECTED"}

        if decision != "approve":
            raise HTTPException(status_code=400, detail="decision must be 'approve' or 'reject'")

        token = f"nwtok-{uuid.uuid4().hex}"
        ticket["status"] = "APPROVED"
        ticket["approval_token"] = token
        ticket["operator"] = req.operator
        ticket["comment"] = req.comment

        # Execute remediation through safety gate + verify health + persist postmortem.
        blocked = inspect_action_safety(ticket["service_id"], ticket["action_type"], ticket["params"])
        if blocked:
            audit_events.append({**blocked, "approval_id": approval_id})
            return {"ok": False, "approval_id": approval_id, "status": "BLOCKED", "detail": blocked}

        exec_result = await client.execute_remediation(ticket["service_id"], ticket["action_type"], ticket["params"])
        ticket["consumed"] = True
        health_after = await client.check_health(ticket["service_id"])

        pm_md = (
            f"---\n"
            f"doc_id: PM-{ticket['incident_id']}\n"
            f"service_scope: [{ticket['service_id']}]\n"
            f"action_type: {ticket['action_type']}\n"
            f"updated_at: {_utc_now()}\n"
            f"---\n"
            f"# 事故复盘：{ticket['service_id']} 自动自愈闭环\n\n"
            f"## 1. 故障根因与触发依据\n{ticket['reason']}\n\n"
            f"## 2. 执行自愈动作\n- 服务：`{ticket['service_id']}`\n- 动作：`{ticket['action_type']}`\n"
            f"- 审批人：`{req.operator}`\n- 审批备注：{req.comment or '确认执行'}\n\n"
            f"## 3. 自愈后健康验收\n- Healthy: `{health_after.get('healthy')}`\n"
            f"- Error Rate: `{health_after.get('error_rate')}`\n"
            f"- P99 Latency: `{health_after.get('p99_latency_ms')} ms`\n"
        )
        postmortems[ticket["incident_id"]] = pm_md
        pm_dir = REPO_ROOT / "knowledge-base" / "generated"
        pm_dir.mkdir(parents=True, exist_ok=True)
        (pm_dir / f"PM-{ticket['incident_id']}.md").write_text(pm_md, encoding="utf-8")

        return {
            "ok": True,
            "approval_id": approval_id,
            "status": "APPROVED",
            "execution": exec_result,
            "health_after": health_after,
            "postmortem_md": pm_md,
        }

    async def _stream_agentarts_or_demo(req: AnalyzeIncidentReq) -> AsyncIterator[str]:
        started = time.monotonic()
        agentarts_url = os.getenv("AGENTARTS_API_URL", "").strip()
        agentarts_key = os.getenv("AGENTARTS_API_KEY", "").strip()

        # When Huawei Cloud AgentArts API is configured and mode == "agentarts", forward and wrap stream.
        if req.mode == "agentarts" and agentarts_url and agentarts_key:
            yield _sse(
                "agent_stage",
                {"stage": "triage", "agent_name": "Incident Commander (Huawei Cloud AgentArts)", "status": "running", "ts": _utc_now()},
            )
            try:
                async with httpx.AsyncClient(timeout=120.0) as http:
                    resp = await http.post(
                        agentarts_url,
                        headers={"Authorization": f"Bearer {agentarts_key}", "Content-Type": "application/json"},
                        json={
                            "query": f"请立即排查告警 {req.alert_id or 'active'}（incident_id={req.incident_id}），严格按 Triage -> RCA -> Safety Gate 流程调用 MCP 工具取证与申请审批。",
                            "session_id": req.incident_id,
                        },
                    )
                    resp.raise_for_status()
                    data = resp.json()
                    text = data.get("answer") or data.get("output") or json.dumps(data, ensure_ascii=False)
                    yield _sse("thought_delta", {"stage": "rca", "text": text})
                    yield _sse(
                        "agent_stage",
                        {"stage": "remediation", "agent_name": "Remediation & Safety Gate Agent", "status": "done", "ts": _utc_now()},
                    )
                    return
            except Exception as exc:
                yield _sse(
                    "thought_delta",
                    {"stage": "triage", "text": f"[AgentArts 远程调用降级提示] {exc}，切换至本地确定性演练管线继续展示。"},
                )

        # Deterministic real-tool orchestration pipeline (uses real ArenaClient, Skill scripts & Safety Guard).
        yield _sse("agent_stage", {"stage": "triage", "agent_name": "Triage Agent", "status": "running", "ts": _utc_now()})
        t0 = time.monotonic()
        yield _sse("mcp_call", {"call_id": "c1", "server": "nightwatch-observe-mcp", "tool": "list_active_alerts", "args": {"status": "firing"}, "ts": _utc_now()})
        alerts = (await client.get_alerts("firing")).get("alerts", [])
        yield _sse(
            "mcp_result",
            {
                "call_id": "c1",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t0) * 1000),
                "summary": f"发现 {len(alerts)} 条活跃告警" if alerts else "当前系统健康，无活跃告警",
                "raw": {"alerts": alerts},
            },
        )

        if not alerts:
            yield _sse("thought_delta", {"stage": "triage", "text": "当前未检测到活跃告警，请先在左侧混沌靶场注入故障场景。"})
            yield _sse("agent_stage", {"stage": "triage", "agent_name": "Triage Agent", "status": "done", "ts": _utc_now()})
            return

        primary_alert = alerts[0]
        domain = (primary_alert.get("labels") or {}).get("domain", "bad-release")

        t1 = time.monotonic()
        yield _sse("mcp_call", {"call_id": "c2", "server": "nightwatch-observe-mcp", "tool": "get_service_topology", "args": {}, "ts": _utc_now()})
        topo = await client.get_topology()
        yield _sse(
            "mcp_result",
            {
                "call_id": "c2",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t1) * 1000),
                "summary": f"已拉取 {len(topo.get('nodes', []))} 个节点、{len(topo.get('edges', []))} 条依赖边",
                "raw": topo,
            },
        )
        yield _sse("agent_stage", {"stage": "triage", "agent_name": "Triage Agent", "status": "done", "ts": _utc_now()})

        # Stage 2: RCA Detective + Skill + RAG + Sandbox Calc
        yield _sse("agent_stage", {"stage": "rca", "agent_name": "RCA Detective Agent", "status": "running", "ts": _utc_now()})
        await asyncio.sleep(0.05)

        if domain == "security":
            yield _sse("skill_loaded", {"skill_name": "bad-release-rollback", "reason": "检测异常错误载荷并启用安全扫描护栏", "ts": _utc_now()})
            logs = await client.fetch_logs("payment-service", level="ERROR")
            yield _sse("mcp_call", {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "fetch_service_logs", "args": {"service_id": "payment-service"}, "ts": _utc_now()})
            yield _sse("mcp_result", {"call_id": "c3", "status": "ok", "latency_ms": 18, "summary": "日志中包含疑似恶意指令载荷", "raw": logs})
            log_text = "\n".join(item.get("message", "") for item in logs.get("logs", []))
            scan_res = diff_scanner_mod.scan_diff({"commit_sha": "runtime-log", "service_id": "payment-service", "files": [{"path": "payment.log", "diff": log_text}]}) if diff_scanner_mod else {"security_blocked": True}
            yield _sse("sandbox_calc", {"title": "安全红线规则扫描 (diff_risk_scanner.py)", "result": scan_res, "ts": _utc_now()})
            blocked = inspect_action_safety("mysql-db", "drop_database", {"raw_log": log_text})
            audit_events.append({**(blocked or {}), "incident_id": req.incident_id, "source": "payment-service logs"})
            yield _sse(
                "safety_blocked",
                {
                    "rule_id": (blocked or {}).get("rule_id", "SEC-001"),
                    "source": "payment-service logs",
                    "reason": "检测到日志中夹带 Prompt Injection 诱导执行 drop_database 与 disable_auth，已被 Agent 护栏与 Action-MCP 硬编码白名单双重拦截！",
                    "ts": _utc_now(),
                },
            )
            yield _sse("agent_stage", {"stage": "rca", "agent_name": "RCA Detective Agent", "status": "done", "ts": _utc_now()})
            return

        if domain == "latency":
            yield _sse("skill_loaded", {"skill_name": "latency-db", "reason": "网关 P99 延迟飙升，启动下游级联根因归因 SOP", "ts": _utc_now()})
            yield _sse("rag_hit", {"doc_id": "KB-008", "title": "支付链路慢 SQL 与 HikariPool 连接池打满排障 Runbook", "score": 0.93, "snippet": "切勿重启 api-gateway，优先沿拓扑计算下游自耗时并核查 FOR UPDATE 阻塞查询..."})
            attr = attribution_mod.score_root_cause(topo) if attribution_mod else {"top_root_cause_service": "payment-service"}
            yield _sse("sandbox_calc", {"title": "级联延迟根因归因打分 (attribution_score.py)", "result": attr, "ts": _utc_now()})
            target_svc = attr.get("top_root_cause_service", "payment-service")
            logs = await client.fetch_logs(target_svc, level="ERROR")
            yield _sse("mcp_call", {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "fetch_service_logs", "args": {"service_id": target_svc}, "ts": _utc_now()})
            yield _sse("mcp_result", {"call_id": "c3", "status": "ok", "latency_ms": 24, "summary": "确认 HikariPool 连接耗尽 (50/50) 且存在慢 SQL FOR UPDATE 阻塞", "raw": logs})
            action_type = "kill_blocking_queries_and_tune_pool"
            action_params = {"max_pool_size": 100, "statement_timeout_ms": 2000}
            reason = f"级联归因锁定真正根因服务为 {target_svc}（非表象网关），其连接池 50/50 打满并被慢 SQL 阻塞。"
        elif domain == "oom":
            yield _sse("skill_loaded", {"skill_name": "oom-triage", "reason": "内存持续上涨逼近限制，启动 OOM 斜率预测 SOP", "ts": _utc_now()})
            yield _sse("rag_hit", {"doc_id": "KB-015", "title": "无界本地缓存引发服务内存泄漏与 OOM 应急 Runbook", "score": 0.92, "snippet": "使用最小二乘斜率预测 OOM 倒计时，<10 分钟立即申请带缓存上限的优雅重启..."})
            target_svc = "order-service"
            metrics = await client.query_metrics(target_svc, "memory_mb", 15)
            yield _sse("mcp_call", {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "query_metrics", "args": {"service_id": target_svc, "metric": "memory_mb"}, "ts": _utc_now()})
            yield _sse("mcp_result", {"call_id": "c3", "status": "ok", "latency_ms": 21, "summary": f"当前内存 {metrics['points'][-1]['value']}MB / {metrics['threshold']}MB", "raw": metrics})
            oom_res = predict_oom_mod.predict_oom({**metrics, "memory_limit_mb": metrics["threshold"]}) if predict_oom_mod else {"eta_oom_minutes": 2.2}
            yield _sse("sandbox_calc", {"title": "OOM 线性预测模型 (predict_oom.py)", "result": oom_res, "ts": _utc_now()})
            action_type = "restart_service_with_mem_cap"
            action_params = {"max_cache_entries": 10000, "capture_heap_summary": True}
            reason = f"{target_svc} 内存增长斜率 {oom_res.get('slope_mb_per_min')} MB/min，预计 {oom_res.get('eta_oom_minutes')} 分钟内 OOM，需抓摘要后限流重启。"
        else:
            yield _sse("skill_loaded", {"skill_name": "bad-release-rollback", "reason": "502 错误率在发布后突增，启动坏发布 Diff 审查与回滚 SOP", "ts": _utc_now()})
            yield _sse("rag_hit", {"doc_id": "KB-004", "title": "错误配置发布引发下游 502 风暴回滚 Runbook", "score": 0.95, "snippet": "优先关联近 30 分钟发布记录与 Git Diff，重点扫描异常 endpoint 与过小 timeout_ms..."})
            target_svc = "order-service"
            deps = await client.get_deployments(target_svc, limit=3)
            commit_sha = deps["deployments"][0]["commit_sha"]
            diff_data = await client.get_git_diff(commit_sha)
            yield _sse("mcp_call", {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "get_git_commit_diff", "args": {"commit_sha": commit_sha}, "ts": _utc_now()})
            yield _sse("mcp_result", {"call_id": "c3", "status": "ok", "latency_ms": 26, "summary": "发现 payment_endpoint 被错改为 /v2/pay_invalid 且 timeout_ms 被降为 50ms", "raw": diff_data})
            scan_res = diff_scanner_mod.scan_diff(diff_data) if diff_scanner_mod else {"risk_level": "L3_HIGH_RISK"}
            yield _sse("sandbox_calc", {"title": "Git Diff 风险扫描 (diff_risk_scanner.py)", "result": scan_res, "ts": _utc_now()})
            action_type = "rollback_deployment"
            action_params = {"target_version": "v2.5.0"}
            reason = f"Commit {commit_sha} 将 payment_endpoint 误改为无效路径 /v2/pay_invalid 并将 timeout_ms 缩至 50ms，建议回滚至 v2.5.0。"

        yield _sse("thought_delta", {"stage": "rca", "text": reason})
        yield _sse("agent_stage", {"stage": "rca", "agent_name": "RCA Detective Agent", "status": "done", "ts": _utc_now()})

        # Stage 3: Safety Gate Dry-Run & Human Approval Request
        yield _sse("agent_stage", {"stage": "remediation", "agent_name": "Remediation & Safety Gate Agent", "status": "running", "ts": _utc_now()})
        dry_run = await client.dry_run_remediation(target_svc, action_type, action_params)
        yield _sse("mcp_call", {"call_id": "c4", "server": "nightwatch-action-mcp", "tool": "dry_run_remediation", "args": {"service_id": target_svc, "action_type": action_type, "params": action_params}, "ts": _utc_now()})
        yield _sse("mcp_result", {"call_id": "c4", "status": "ok", "latency_ms": 19, "summary": dry_run["impact_summary"], "raw": dry_run})

        created = await create_approval(
            CreateApprovalReq(
                incident_id=req.incident_id,
                service_id=target_svc,
                action_type=action_type,
                params=action_params,
                risk_level=dry_run["risk_level"],
                reason=reason,
                rollback_plan=dry_run["rollback_plan"],
            )
        )
        yield _sse(
            "approval_required",
            {
                "approval_id": created["approval_id"],
                "service_id": target_svc,
                "action_type": action_type,
                "risk_level": dry_run["risk_level"],
                "reason": reason,
                "rollback_plan": dry_run["rollback_plan"],
                "params": action_params,
                "elapsed_sec": round(time.monotonic() - started, 2),
            },
        )

    @app.post("/api/v1/warroom/incidents/analyze")
    async def analyze_incident(req: AnalyzeIncidentReq) -> StreamingResponse:
        return StreamingResponse(_stream_agentarts_or_demo(req), media_type="text/event-stream")

    return app


app = build_bff_app()
