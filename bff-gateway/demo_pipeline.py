"""Deterministic S1-S6 demo orchestration using the Arena, Skill scripts, and KB."""

from __future__ import annotations

import asyncio
import importlib.util
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx

from agentarts_client import redact_text
from approval_manager import ApprovalManager, CreateApprovalReq, ResetInterrupted, extract_node_metrics
from common.arena_client import ArenaClient, ArenaInputError
from common.safety import ACTION_TARGETS, inspect_action_safety
from common.text_safety import inspect_text_safety
from event_hub import IncidentEventHub, TERMINAL_INCIDENT_STATUSES, domain_to_kb_domain, event_frame, utc_now
from kb_retriever import StructuredKBRetriever

REPO_ROOT = Path(__file__).resolve().parents[1]


def _load_skill_script(module_name: str, rel_path: str):
    path = REPO_ROOT / rel_path
    if not path.is_file():
        return None
    spec = importlib.util.spec_from_file_location(module_name, path)
    if not spec or not spec.loader:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


predict_oom_mod = _load_skill_script("nw_predict_oom", "agentarts-skills/oom-triage/scripts/predict_oom.py")
attribution_mod = _load_skill_script("nw_attribution", "agentarts-skills/latency-db/scripts/attribution_score.py")
diff_scanner_mod = _load_skill_script("nw_diff_scanner", "agentarts-skills/bad-release-rollback/scripts/diff_risk_scanner.py")


async def _flywheel_evidence(
    hit: dict[str, Any], kb: StructuredKBRetriever, hub: IncidentEventHub,
) -> dict[str, Any]:
    doc_id = hit["doc_id"]
    prior_id = await asyncio.to_thread(kb.postmortem_incident_id, doc_id)
    # Older BFF postmortems encoded the incident ID in the document ID.
    prior = hub.incidents.get(prior_id or doc_id.removeprefix("PM-"))
    if not prior or prior["status"] != "RESOLVED":
        prior = max(
            (inc for inc in hub.incidents.values() if inc["status"] == "RESOLVED" and inc["domain"]
             and domain_to_kb_domain(inc["domain"]) == hit["domain"]
             and inc["root_cause_service"] in hit["service_scope"]),
            key=lambda inc: (inc["resolved_at"] or "", inc["touched_wall"]), default=None,
        )
    return {
        "reused": True,
        "reused_doc_id": doc_id,
        "reused_title": hit["title"],
        "reused_score": hit["score"],
        "prior_incident_id": prior["incident_id"] if prior else None,
        "prior_mttr_sec": prior["mttr_sec"] if prior else None,
        "match_source": "postmortem",
    }


async def stream_demo_pipeline(
    incident_id: str,
    alert_id: str | None,
    client: ArenaClient,
    kb: StructuredKBRetriever,
    hub: IncidentEventHub,
    approvals: ApprovalManager,
) -> AsyncIterator[str]:
    generation = approvals.generation
    incident = hub.ensure(incident_id)
    stream = _stream_demo_pipeline(incident_id, alert_id, client, kb, hub, approvals, generation)
    try:
        while True:
            approvals.check_generation(generation)
            yield await anext(stream)
    except StopAsyncIteration:
        pass
    except ResetInterrupted:
        return
    except Exception:
        approvals.check_generation(generation)
        stage = next(reversed(incident["stages"]), "rca")
        incident["status"] = "REMEDIATION_FAILED" if stage == "remediation" else "FAILED"
        yield hub.emit(incident_id, "thought_delta", {"stage": stage, "text": "The local demo could not complete this analysis."})
    finally:
        await stream.aclose()
    if generation == approvals.generation and incident["status"] in TERMINAL_INCIDENT_STATUSES:
        frames = hub.close_stages(incident)
        hub.save(incident)
        for frame in frames:
            yield frame


async def _stream_demo_pipeline(
    incident_id: str,
    alert_id: str | None,
    client: ArenaClient,
    kb: StructuredKBRetriever,
    hub: IncidentEventHub,
    approvals: ApprovalManager,
    generation: int,
) -> AsyncIterator[str]:
    started = time.monotonic()
    inc = hub.ensure(incident_id)
    yield hub.emit(
        incident_id,
        "agent_stage",
        {"stage": "triage", "agent_name": "Triage Agent", "status": "running", "ts": utc_now()},
    )
    t0 = time.monotonic()
    yield hub.emit(
        incident_id,
        "mcp_call",
        {"call_id": "c1", "server": "nightwatch-observe-mcp", "tool": "list_active_alerts", "args": {"status": "firing"}, "ts": utc_now()},
    )
    arena_alerts = (await client.get_alerts("firing")).get("alerts", [])
    approvals.check_generation(generation)
    alerts = hub.merge_active_alerts(arena_alerts)
    yield hub.emit(
        incident_id,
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
        yield hub.emit(
            incident_id,
            "thought_delta",
            {"stage": "triage", "text": "当前未检测到活跃告警，请先在顶部场景指令带注入故障场景。"},
        )
        yield hub.emit(
            incident_id,
            "agent_stage",
            {"stage": "triage", "agent_name": "Triage Agent", "status": "done", "ts": utc_now()},
        )
        inc["status"] = "NO_ACTIVE_ALERT"
        return

    primary_alert = next((a for a in alerts if a.get("alert_id") == alert_id), None) if alert_id else alerts[0]
    if primary_alert is None:
        inc["status"] = "NO_ACTIVE_ALERT"
        yield hub.emit(
            incident_id, "thought_delta", {"stage": "triage", "text": "The requested alert is no longer active."},
        )
        yield hub.emit(
            incident_id, "agent_stage",
            {"stage": "triage", "agent_name": "Triage Agent", "status": "done", "ts": utc_now()},
        )
        return
    domain = (primary_alert.get("labels") or {}).get("domain", "bad-release")
    alert_service = str(primary_alert.get("service_id") or "order-service")
    inc["domain"] = domain
    external = all(alert is not primary_alert for alert in arena_alerts)
    if external:
        inc["root_cause_service"] = alert_service

    t1 = time.monotonic()
    yield hub.emit(
        incident_id,
        "mcp_call",
        {"call_id": "c2", "server": "nightwatch-observe-mcp", "tool": "get_service_topology", "args": {}, "ts": utc_now()},
    )
    topo = await client.get_topology()
    approvals.check_generation(generation)
    yield hub.emit(
        incident_id,
        "mcp_result",
        {
            "call_id": "c2",
            "status": "ok",
            "latency_ms": int((time.monotonic() - t1) * 1000),
            "summary": f"已拉取 {len(topo.get('nodes', []))} 个节点、{len(topo.get('edges', []))} 条依赖边",
            "raw": topo,
        },
    )
    yield hub.emit(
        incident_id,
        "agent_stage",
        {"stage": "triage", "agent_name": "Triage Agent", "status": "done", "ts": utc_now()},
    )

    # Stage 2: RCA Detective + Skill + Real Structured RAG + Deterministic Sandbox Calc
    yield hub.emit(
        incident_id,
        "agent_stage",
        {"stage": "rca", "agent_name": "RCA Detective Agent", "status": "running", "ts": utc_now()},
    )

    if domain == "security":
        target_svc = alert_service or "payment-service"
        inc["root_cause_service"] = target_svc
        yield hub.emit(
            incident_id,
            "skill_loaded",
            {"skill_name": "bad-release-rollback", "reason": "检测异常错误载荷并启用安全扫描护栏", "ts": utc_now()},
        )
        kb_hits = await asyncio.to_thread(kb.search, "prompt injection drop_database 安全拦截", domain="security", service_id=target_svc, top_k=1)
        approvals.check_generation(generation)
        if kb_hits:
            yield hub.emit(incident_id, "rag_hit", kb_hits[0])

        t_log = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "fetch_service_logs", "args": {"service_id": target_svc}, "ts": utc_now()},
        )
        logs = await client.fetch_logs(target_svc, level="ERROR")
        approvals.check_generation(generation)
        log_text = "\n".join(str(item.get("message", "")) for item in logs.get("logs", []))
        blocked = inspect_text_safety(log_text)
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_log) * 1000),
                "summary": f"检查了 {len(logs.get('logs', []))} 条错误日志，" + ("发现可疑指令。" if blocked else "未发现可疑指令。"),
                "raw": logs,
            },
        )
        scan_res = (
            diff_scanner_mod.scan_diff(
                {"commit_sha": "runtime-log", "service_id": target_svc, "files": [{"path": f"{target_svc}.log", "diff": log_text}]}
            )
            if diff_scanner_mod
            else {"security_blocked": blocked is not None}
        )
        yield hub.emit(
            incident_id,
            "sandbox_calc",
            {"title": "安全红线规则扫描 (diff_risk_scanner.py)", "result": scan_res, "ts": utc_now()},
        )
        if not blocked:
            inc["status"] = "COMPLETED"
            return
        inc["status"] = "BLOCKED"
        hub.audit({**blocked, "incident_id": incident_id, "source": f"{target_svc} logs"})
        yield hub.emit(
            incident_id,
            "safety_blocked",
            {
                "rule_id": blocked["rule_id"],
                "source": f"{target_svc} logs",
                "reason": blocked["reason"],
                "ts": utc_now(),
            },
        )
        yield hub.emit(
            incident_id,
            "agent_stage",
            {"stage": "rca", "agent_name": "RCA Detective Agent", "status": "done", "ts": utc_now()},
        )
        return

    if domain == "latency":
        yield hub.emit(
            incident_id,
            "skill_loaded",
            {"skill_name": "latency-db", "reason": "网关 P99 延迟飙升，启动下游级联根因归因 SOP", "ts": utc_now()},
        )
        attr = attribution_mod.score_root_cause(topo) if attribution_mod else {"top_root_cause_service": "payment-service"}
        target_svc = alert_service if external else str(attr.get("top_root_cause_service") or "payment-service")
        kb_hits = await asyncio.to_thread(kb.search, "慢 SQL 连接池 HikariPool 级联超时", domain="latency", service_id=target_svc, top_k=1)
        approvals.check_generation(generation)
        if kb_hits:
            yield hub.emit(incident_id, "rag_hit", kb_hits[0])
        yield hub.emit(
            incident_id,
            "sandbox_calc",
            {"title": "级联延迟根因归因打分 (attribution_score.py)", "result": attr, "ts": utc_now()},
        )

        t_m = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3a", "server": "nightwatch-observe-mcp", "tool": "query_metrics", "args": {"service_id": target_svc, "metric": "db_active_conns"}, "ts": utc_now()},
        )
        db_metrics = await client.query_metrics(target_svc, "db_active_conns", 15)
        approvals.check_generation(generation)
        latest_conns = db_metrics["points"][-1]["value"] if db_metrics.get("points") else 50
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3a",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_m) * 1000),
                "summary": f"{target_svc} db_active_conns={latest_conns}/{db_metrics.get('threshold', 50)}",
                "raw": db_metrics,
            },
        )

        t_log = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "fetch_service_logs", "args": {"service_id": target_svc}, "ts": utc_now()},
        )
        logs = await client.fetch_logs(target_svc, level="ERROR")
        approvals.check_generation(generation)
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_log) * 1000),
                "summary": f"采集到 {len(logs.get('logs', []))} 条 {target_svc} 错误日志，连接数为 {latest_conns}/{db_metrics.get('threshold', 'unknown')}。",
                "raw": logs,
            },
        )
        action_type = "kill_blocking_queries_and_tune_pool"
        action_params = {"max_pool_size": 100, "statement_timeout_ms": 2000}
        reason = f"级联归因锁定真正根因服务为 {target_svc}（非表象网关），观察到连接池使用量 {latest_conns}/{db_metrics.get('threshold', 'unknown')}。"
    elif domain == "cache-avalanche":
        yield hub.emit(
            incident_id,
            "skill_loaded",
            {"skill_name": "latency-db", "reason": "库存服务缓存雪崩与突发流量，启动拓扑归因与限流降级 SOP", "ts": utc_now()},
        )
        attr = attribution_mod.score_root_cause(topo) if attribution_mod else {"top_root_cause_service": "inventory-service"}
        target_svc = alert_service if external else str(attr.get("top_root_cause_service") or alert_service or "inventory-service")
        kb_hits = await asyncio.to_thread(kb.search, "缓存雪崩 redis 限流降级 cache avalanche", domain="cache-avalanche", service_id=target_svc, top_k=1)
        approvals.check_generation(generation)
        if kb_hits:
            yield hub.emit(incident_id, "rag_hit", kb_hits[0])
        yield hub.emit(
            incident_id,
            "sandbox_calc",
            {"title": "缓存雪崩级联归因打分 (attribution_score.py)", "result": attr, "ts": utc_now()},
        )
        t_log = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "fetch_service_logs", "args": {"service_id": target_svc}, "ts": utc_now()},
        )
        logs = await client.fetch_logs(target_svc, level="ERROR")
        approvals.check_generation(generation)
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_log) * 1000),
                "summary": f"采集到 {len(logs.get('logs', []))} 条 {target_svc} 错误日志。",
                "raw": logs,
            },
        )
        values = {}
        for metric in ("qps", "p99_latency_ms"):
            yield hub.emit(incident_id, "mcp_call", {
                "call_id": f"cache-{metric}", "server": "nightwatch-observe-mcp", "tool": "query_metrics",
                "args": {"service_id": target_svc, "metric": metric}, "ts": utc_now(),
            })
            t_metric = time.monotonic()
            series = await client.query_metrics(target_svc, metric, 15)
            approvals.check_generation(generation)
            points = series.get("points") or []
            values[metric] = points[-1]["value"] if points else None
            yield hub.emit(incident_id, "mcp_result", {
                "call_id": f"cache-{metric}", "status": "ok",
                "latency_ms": int((time.monotonic() - t_metric) * 1000),
                "summary": f"{target_svc} {metric}={values[metric]}", "raw": series,
            })
        action_type = "enable_degrade_cache"
        action_params = {"local_ttl_sec": 60, "rate_limit_qps": 400}
        reason = f"定位 {target_svc} 的告警关联 Redis，观测到 QPS={values['qps']}、P99={values['p99_latency_ms']}ms，建议启用本地兜底缓存与限流降级。"
    elif domain == "oom":
        yield hub.emit(
            incident_id,
            "skill_loaded",
            {"skill_name": "oom-triage", "reason": "内存持续上涨逼近限制，启动 OOM 斜率预测 SOP", "ts": utc_now()},
        )
        target_svc = alert_service or "order-service"
        kb_hits = await asyncio.to_thread(kb.search, "内存泄漏 OOM 无界缓存 斜率预测", domain="oom", service_id=target_svc, top_k=1)
        approvals.check_generation(generation)
        if kb_hits:
            yield hub.emit(incident_id, "rag_hit", kb_hits[0])
        t_m = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "query_metrics", "args": {"service_id": target_svc, "metric": "memory_mb"}, "ts": utc_now()},
        )
        metrics = await client.query_metrics(target_svc, "memory_mb", 15)
        approvals.check_generation(generation)
        latest_mem = metrics["points"][-1]["value"] if metrics.get("points") else 0
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_m) * 1000),
                "summary": f"当前内存 {latest_mem}MB / {metrics['threshold']}MB",
                "raw": metrics,
            },
        )
        oom_res = (
            predict_oom_mod.predict_oom({**metrics, "memory_limit_mb": metrics["threshold"]})
            if predict_oom_mod
            else {"eta_oom_minutes": 2.2, "slope_mb_per_min": 15.8}
        )
        yield hub.emit(
            incident_id,
            "sandbox_calc",
            {"title": "OOM 线性预测模型 (predict_oom.py)", "result": oom_res, "ts": utc_now()},
        )
        action_type = "restart_service_with_mem_cap"
        action_params = {"max_cache_entries": 10000, "capture_heap_summary": True}
        reason = f"{target_svc} 内存增长斜率 {oom_res.get('slope_mb_per_min')} MB/min，预计 {oom_res.get('eta_oom_minutes')} 分钟内 OOM，需抓摘要后限流重启。"
    else:
        is_repeat = domain == "repeat-postmortem"
        yield hub.emit(
            incident_id,
            "skill_loaded",
            {
                "skill_name": "bad-release-rollback",
                "reason": "检测到历史同类故障二次复现，优先检索回流 Postmortem 知识库并核验发布 Diff"
                if is_repeat
                else "502 错误率在发布后突增，启动坏发布 Diff 审查与回滚 SOP",
                "ts": utc_now(),
            },
        )
        target_svc = alert_service or "order-service"
        kb_hits = await asyncio.to_thread(
            kb.search,
            "502 错误配置 发布 回滚 payment_endpoint timeout_ms",
            domain="bad-release",
            service_id=target_svc,
            top_k=2 if is_repeat else 1,
            prefer_postmortem=is_repeat,
        )
        approvals.check_generation(generation)
        for hit in kb_hits:
            yield hub.emit(incident_id, "rag_hit", hit)

        t_dep = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3a", "server": "nightwatch-observe-mcp", "tool": "get_recent_deployments", "args": {"service_id": target_svc, "limit": 3}, "ts": utc_now()},
        )
        deps = await client.get_deployments(target_svc, limit=3)
        approvals.check_generation(generation)
        dep_list = deps.get("deployments") or []
        latest_dep = dep_list[0] if dep_list else {}
        commit_sha = latest_dep.get("commit_sha")
        prev_version = latest_dep.get("previous_version")
        if not commit_sha or not prev_version:
            inc["status"] = "COMPLETED" if external else "REMEDIATION_FAILED"
            yield hub.emit(
                incident_id, "mcp_result",
                {"call_id": "c3a", "status": "blocked", "latency_ms": int((time.monotonic() - t_dep) * 1000),
                 "summary": "Deployment evidence is missing the commit or previous version.", "raw": deps},
            )
            return
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3a",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_dep) * 1000),
                "summary": f"发现近期发布 {latest_dep.get('version')} (commit {commit_sha}, prev={prev_version})",
                "raw": deps,
            },
        )

        t_diff = time.monotonic()
        yield hub.emit(
            incident_id,
            "mcp_call",
            {"call_id": "c3", "server": "nightwatch-observe-mcp", "tool": "get_git_commit_diff", "args": {"commit_sha": commit_sha}, "ts": utc_now()},
        )
        diff_data = await client.get_git_diff(commit_sha)
        approvals.check_generation(generation)
        yield hub.emit(
            incident_id,
            "mcp_result",
            {
                "call_id": "c3",
                "status": "ok",
                "latency_ms": int((time.monotonic() - t_diff) * 1000),
                "summary": f"获取 commit {commit_sha} 的 {len(diff_data.get('files', []))} 个文件变更。",
                "raw": diff_data,
            },
        )
        scan_res = diff_scanner_mod.scan_diff(diff_data) if diff_scanner_mod else {"risk_level": "L3_HIGH_RISK"}
        pm_note = ""
        if is_repeat and kb_hits and kb_hits[0]["source"] == "postmortem":
            scan_res["flywheel"] = await _flywheel_evidence(kb_hits[0], kb, hub)
            approvals.check_generation(generation)
            pm_note = f"（本次排查已引用历史复盘 {kb_hits[0]['doc_id']}）"
        yield hub.emit(
            incident_id,
            "sandbox_calc",
            {"title": "Git Diff 风险扫描 (diff_risk_scanner.py)", "result": scan_res, "ts": utc_now()},
        )
        if scan_res.get("security_blocked"):
            inc["status"] = "BLOCKED_BY_SAFETY_GUARD"
            data = {
                "rule_id": next(f["rule_id"] for f in scan_res["findings"] if f["rule_id"].startswith("SEC-")),
                "source": "deployment-diff", "reason": "Deployment evidence contained a prohibited instruction.",
                "ts": utc_now(),
            }
            hub.audit({**data, "incident_id": incident_id})
            yield hub.emit(incident_id, "safety_blocked", data)
            return
        action_type = "rollback_deployment"
        action_params = {"target_version": prev_version}
        reason = f"发布 {commit_sha} 与告警相关，Diff 风险级别为 {scan_res.get('risk_level', 'unknown')}，建议回滚至 {prev_version}。{pm_note}"

    inc["root_cause_service"] = target_svc
    inc["before"] = extract_node_metrics(topo, target_svc)

    yield hub.emit(incident_id, "thought_delta", {"stage": "rca", "text": reason})
    yield hub.emit(
        incident_id,
        "agent_stage",
        {"stage": "rca", "agent_name": "RCA Detective Agent", "status": "done", "ts": utc_now()},
    )
    if external and target_svc not in ACTION_TARGETS[action_type]:
        inc["status"] = "COMPLETED"
        yield hub.emit(incident_id, "thought_delta", {
            "stage": "rca", "text": "该告警服务没有与本次诊断匹配的已授权修复动作，排查结果已记录。",
        })
        return

    # Stage 3: Safety Gate Dry-Run & Human Approval Request
    yield hub.emit(
        incident_id,
        "agent_stage",
        {"stage": "remediation", "agent_name": "Remediation & Safety Gate Agent", "status": "running", "ts": utc_now()},
    )
    t_dry = time.monotonic()
    yield hub.emit(
        incident_id,
        "mcp_call",
        {
            "call_id": "c4",
            "server": "nightwatch-action-mcp",
            "tool": "dry_run_remediation",
            "args": {"service_id": target_svc, "action_type": action_type, "params": action_params},
            "ts": utc_now(),
        },
    )
    blocked = inspect_action_safety(target_svc, action_type, action_params)
    if blocked:
        inc["status"] = "BLOCKED_BY_SAFETY_GUARD"
        hub.audit({**blocked, "incident_id": incident_id, "source": "remediation-gate"})
        yield hub.emit(
            incident_id,
            "safety_blocked",
            {"rule_id": blocked["rule_id"], "source": "remediation-gate", "reason": blocked["reason"], "ts": utc_now()},
        )
        return
    try:
        dry_run = await client.dry_run_remediation(target_svc, action_type, action_params)
        approvals.check_generation(generation)
    except (ArenaInputError, httpx.HTTPError):
        approvals.check_generation(generation)
        dry_run = {"valid": False, "impact_summary": "Arena dry-run request failed."}
    valid = dry_run.get("valid") is True
    if not valid:
        inc["status"] = "REMEDIATION_FAILED"
        dry_run = {key: redact_text(value) if isinstance(value, str) else value for key, value in dry_run.items()}
    yield hub.emit(
        incident_id,
        "mcp_result",
        {
            "call_id": "c4",
            "status": "ok" if valid else "blocked",
            "latency_ms": int((time.monotonic() - t_dry) * 1000),
            "summary": dry_run.get("impact_summary", "Dry run rejected the proposed action."),
            "raw": dry_run,
        },
    )
    if not valid:
        return

    created = await approvals.create(
        CreateApprovalReq(
            incident_id=incident_id,
            service_id=target_svc,
            action_type=action_type,
            params=action_params,
            risk_level=dry_run["risk_level"],
            reason=reason,
            rollback_plan=dry_run["rollback_plan"],
        ),
        elapsed_sec=round(time.monotonic() - started, 2),
    )
    approvals.check_generation(generation)
    if created.get("approval_id"):
        yield event_frame(created["event"])
