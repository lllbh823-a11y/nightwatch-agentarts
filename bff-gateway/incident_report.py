"""Project the incident timeline into a credential-free audit dossier."""

import json
import re
from collections.abc import Callable
from typing import Any

from production_redaction import redact_export

INCIDENT_FIELDS = (
    "incident_id", "mode", "status", "domain", "root_cause_service",
    "started_at", "resolved_at", "mttr_sec", "before", "after",
)
APPROVAL_FIELDS = (
    "approval_id", "status", "service_id", "action_type", "risk_level", "reason", "rollback_plan",
    "params", "created_at", "expires_at", "operator", "comment", "consumed",
)
_MCP_FIELDS = ("call_id", "server", "tool", "status", "latency_ms", "summary")
_RAG_FIELDS = ("doc_id", "title", "source", "domain", "score", "matched_section", "snippet", "service_scope")


def _fields(data: dict[str, Any], fields: tuple[str, ...]) -> dict[str, Any]:
    return {key: data[key] for key in fields if key in data}


def approval_summary(ticket: dict[str, Any] | None) -> dict[str, Any] | None:
    return _fields(ticket, APPROVAL_FIELDS) if ticket else None


def build_incident_report(
    incident: dict[str, Any], ticket: dict[str, Any] | None, redact: Callable[[str], str],
) -> dict[str, Any]:
    calls: dict[str, dict[str, Any]] = {}
    skills: dict[str, dict[str, Any]] = {}
    rag_hits = []
    security_blocks = []
    historical_approval = None
    postmortem = ""
    for entry in incident["events"]:
        event, data = entry["event"], entry["data"]
        if event in {"mcp_call", "mcp_result"} and isinstance(data.get("call_id"), str):
            calls.setdefault(data["call_id"], {}).update(_fields(data, _MCP_FIELDS))
        elif event == "skill_loaded" and isinstance(data.get("skill_name"), str):
            skills[data["skill_name"]] = _fields(data, ("skill_name", "reason", "ts"))
        elif event == "rag_hit":
            rag_hits.append(_fields(data, _RAG_FIELDS))
        elif event == "safety_blocked":
            security_blocks.append({**_fields(data, ("rule_id", "source", "reason")), "ts": data.get("ts", entry["ts"])})
        elif event == "approval_required":
            historical_approval = approval_summary(data)
        elif event == "incident_resolved" and incident["status"] == "RESOLVED":
            if isinstance(data.get("postmortem_md"), str):
                postmortem = data["postmortem_md"]

    approval = approval_summary(ticket) or incident.get("audit_approval") or historical_approval
    if approval and "status" not in approval:
        status = incident["status"]
        approval = {
            **approval,
            "status": {"RESOLVED": "APPROVED", "PENDING_APPROVAL": "PENDING"}.get(status, status),
        }
    report = redact_export({
        **{key: incident.get(key) for key in INCIDENT_FIELDS},
        "mcp_calls": [{**dict.fromkeys(_MCP_FIELDS), **call} for call in calls.values()],
        "skills_used": list(skills.values()),
        "rag_hits": rag_hits,
        "security_blocks": security_blocks,
        "approval": approval,
    }, redact)
    report["markdown"] = _incident_markdown(report, redact_export(postmortem, redact))
    return report


def _inline(value: Any) -> str:
    if value is None or value == "":
        return "—"
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    text = " ".join(text.split())
    text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return re.sub(r"([\\`*_\[\]|~])", r"\\\1", text)


def _incident_markdown(report: dict[str, Any], postmortem: str) -> str:
    def fields(data: dict[str, Any], headings: tuple[tuple[str, str], ...]) -> list[str]:
        return [f"- {label}：{_inline(data.get(key))}" for key, label in headings]

    def table(key: str, columns: tuple[tuple[str, str], ...]) -> list[str]:
        rows = report[key]
        if not rows:
            return ["无记录。"]

        def row(values: list[str]) -> str:
            return "| " + " | ".join(values) + " |"

        return [
            row([label for _, label in columns]),
            row(["---" for _ in columns]),
            *(row([_inline(item.get(field)) for field, _ in columns]) for item in rows),
        ]

    lines = [
        f"# NightWatch 事件审计报告 · {_inline(report['incident_id'])}",
        "", "## 事件概况", "",
        *fields(report, (
            ("mode", "运行模式"), ("status", "状态"), ("domain", "故障域"), ("root_cause_service", "根因服务"),
            ("started_at", "开始时间"), ("resolved_at", "恢复时间"), ("mttr_sec", "恢复耗时（秒）"),
        )),
        "", "## 修复前后指标", "",
        *fields(report, (("before", "修复前"), ("after", "修复后"))),
        "", "## MCP 调用与结果", "",
        *table("mcp_calls", (
            ("call_id", "调用编号"), ("server", "服务端"), ("tool", "工具"),
            ("status", "结果"), ("latency_ms", "耗时（毫秒）"), ("summary", "摘要"),
        )),
        "", "## 加载的技能", "",
        *table("skills_used", (("skill_name", "技能"), ("reason", "用途"), ("ts", "时间"))),
        "", "## 知识库与复盘引用", "",
        *table("rag_hits", (
            ("doc_id", "文档"), ("title", "标题"), ("source", "来源"), ("domain", "故障域"),
            ("service_scope", "服务范围"), ("score", "相关性"), ("matched_section", "章节"), ("snippet", "摘要"),
        )),
        "", "## 安全拦截", "",
        *table("security_blocks", (("rule_id", "规则"), ("source", "来源"), ("reason", "原因"), ("ts", "时间"))),
        "", "## 人工审批", "",
    ]
    if report["approval"]:
        lines.extend(fields(report["approval"], (
            ("approval_id", "审批编号"), ("status", "状态"), ("service_id", "服务"), ("action_type", "动作"),
            ("risk_level", "风险等级"), ("reason", "变更原因"), ("rollback_plan", "回退计划"), ("params", "参数"),
            ("operator", "审批人"), ("comment", "审批意见"), ("created_at", "申请时间"), ("expires_at", "到期时间"),
            ("consumed", "审批凭据已核销"),
        )))
    else:
        lines.append("无审批记录。")
    if postmortem:
        lines.extend(("", "## 事件复盘", "", postmortem.replace("<", "&lt;").replace(">", "&gt;").strip()))
    return "\n".join(lines) + "\n"
