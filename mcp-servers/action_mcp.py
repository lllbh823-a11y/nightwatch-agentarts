"""NightWatch Controlled Action & Safety-Guard MCP Server (Port 8202, /mcp)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import time
import unicodedata
import uuid
from collections import OrderedDict, deque
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

import httpx
from fastapi import Request

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from common.approval_store import DEFAULT_APPROVAL_TTL_SEC, MAX_APPROVAL_TICKETS
from common.approval_store import InMemoryApprovalStore as _ApprovalStore
from common.arena_client import ArenaClient
from common.http_policy import bearer_authorized, resolve_bearer_token, unauthorized
from common.mcp_protocol import MCPToolSpec, create_mcp_app
from common.safety import (
    ALLOWED_SERVICES, _blocked, inspect_action_safety, inspect_execution_safety, inspect_text_safety,
)

MAX_MARKDOWN_BYTES = 64 * 1024
_INCIDENT_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_RISK_LEVELS = {"L1_READONLY", "L2_LOW_RISK", "L3_HIGH_RISK", "BLOCKED"}
_ACTION_DOMAINS = {
    "rollback_deployment": "bad-release",
    "kill_blocking_queries_and_tune_pool": "latency-db",
    "restart_service_with_mem_cap": "oom-triage",
    "enable_degrade_cache": "cache-avalanche",
}
_DOMAIN_SIGNALS = {
    "bad-release": (
        r"bad[- ]release|坏发布|配置回归|发布回归|pay_invalid",
        r"\b(?:502|rollback|deploy(?:ment|ed)?|release|hotfix)\b|回滚|发布|灰度",
    ),
    "latency-db": (
        r"slow[- ](?:sql|quer(?:y|ies))|deadlock|for update|慢\s*(?:sql|查询)|死锁|行锁",
        r"hikaripool|connection[- ]pool|statement_timeout|锁等待|连接池|mysql|latency[- ]db",
    ),
    "oom-triage": (
        r"\boom\b|out[ -]?of[ -]?memory|memory leak|内存泄漏|内存溢出",
        r"\bheap\b|heap dump|gc overhead|full gc|内存增长|堆摘要|内存上限|memory cap",
    ),
    "cache-avalanche": (
        r"cache[- ](?:avalanche|stampede|penetration|breakdown)|缓存(?:雪崩|击穿|穿透)",
        r"redis|cache miss|cache hit rate|缓存未命中|缓存降级|命中率",
    ),
    "security-guard": (
        r"prompt[- ]injection|security[- ]guard|提示词?注入|提示注入|安全拦截",
        r"unauthori[sz]ed|guardrail|security policy|access control|越权|未授权|安全策略|访问控制",
    ),
}
_DOMAIN_PATTERNS = {
    domain: tuple(re.compile(pattern, re.IGNORECASE) for pattern in signals)
    for domain, signals in _DOMAIN_SIGNALS.items()
}
_FRONTMATTER_DOMAIN = re.compile(
    r"""domain:[ \t]*(?:"([a-z-]+)"|'([a-z-]+)'|([a-z-]+))(?:[ \t]+#.*)?[ \t]*"""
)


class InMemoryApprovalStore(_ApprovalStore):
    """Retain the standalone server's approval store and clock injection point."""

    def _now(self) -> float:
        return time.monotonic()
_AUDIT = logging.getLogger("uvicorn.error.nightwatch.action.audit")
_AUDIT.setLevel(logging.INFO)


def _audit_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return "".join(char for char in value[:limit] if unicodedata.category(char) not in {"Cc", "Cf", "Cs"})


def _strip_frontmatter(markdown: str) -> str:
    body = markdown.lstrip("\ufeff \t\r\n")
    while re.match(r"^---[ \t]*(?:\r?\n|$)", body):
        lines = body.splitlines(keepends=True)
        end = next((idx for idx, line in enumerate(lines[1:], 1) if line.strip() in {"---", "..."}), None)
        if end is None:
            return ""
        body = "".join(lines[end + 1:]).lstrip("\ufeff \t\r\n")
    return body


def _incoming_domain(markdown: str) -> str | None:
    lines = markdown.lstrip("\ufeff \t\r\n").splitlines()
    if not lines or lines[0].rstrip() != "---":
        return None
    declared = []
    for line in lines[1:]:
        if line.strip() in {"---", "..."}:
            return declared[0] if len(declared) == 1 and declared[0] in _DOMAIN_PATTERNS else None
        if line.startswith("domain:"):
            match = _FRONTMATTER_DOMAIN.fullmatch(line)
            declared.append(next(filter(None, match.groups())) if match else None)
    return None


def _infer_postmortem_domain(title: str, root_cause: str, body: str) -> str:
    prose = ((root_cause, 3), (title, 2), (body, 1))
    scores = {
        domain: sum(weight * (3 * bool(primary.search(text)) + bool(secondary.search(text)))
                    for text, weight in prose)
        for domain, (primary, secondary) in _DOMAIN_PATTERNS.items()
    }
    best = max(scores, key=scores.__getitem__)
    return best if scores[best] else "postmortem"


def _write_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=".postmortem-", delete=False) as file:
            temp = Path(file.name)
            file.write(content.encode("utf-8"))
        os.replace(temp, path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def build_action_app(
    arena: ArenaClient | None = None,
    bearer_token: str | None = None,
    bff_url: str | None = None,
    approval_store: InMemoryApprovalStore | None = None,
    postmortem_dir: Path | None = None,
    telemetry_url: str | None = None,
):
    client = arena or ArenaClient()
    token = bearer_token if bearer_token is not None else resolve_bearer_token("MCP_ACTION_TOKEN", "nw-action-dev-token")
    bff_base = (bff_url if bff_url is not None else os.getenv("BFF_INTERNAL_URL", "")).rstrip("/")
    internal_token = os.getenv("INTERNAL_TELEMETRY_TOKEN", "").strip()
    internal_headers = {"X-Internal-Token": internal_token} if internal_token else {}
    local_store = approval_store or InMemoryApprovalStore()
    kb_root = Path(os.getenv("NIGHTWATCH_KB_ROOT") or Path(__file__).resolve().parents[1] / "knowledge-base")
    pm_dir = postmortem_dir or (kb_root / "generated")
    audit_records: deque[dict[str, Any]] = deque(maxlen=200)
    incident_scopes: OrderedDict[str, tuple[str, str]] = OrderedDict()
    audit_path = os.getenv("ACTION_AUDIT_LOG_PATH", "").strip()
    audit_file: RotatingFileHandler | None = None
    http: httpx.AsyncClient | None = None

    @asynccontextmanager
    async def resources(_app):
        nonlocal http, audit_file
        async with AsyncExitStack() as stack:
            if arena is None:
                stack.push_async_callback(client.aclose)
            if bff_base:
                http = await stack.enter_async_context(httpx.AsyncClient(
                    timeout=httpx.Timeout(15.0, connect=5.0), trust_env=False,
                ))
            if audit_path:
                path = Path(audit_path)
                await asyncio.to_thread(path.parent.mkdir, parents=True, exist_ok=True)
                audit_file = RotatingFileHandler(path, maxBytes=1024 * 1024, backupCount=3, encoding="utf-8", delay=True)
                stack.callback(audit_file.close)
            try:
                yield
            finally:
                http = None
                audit_file = None

    async def _record_audit(tool: str, service_id: str, action_type: str, result: dict[str, Any], incident_id: str = "") -> None:
        fields = {"tool": tool, "service_id": service_id, "action_type": action_type, "incident_id": incident_id,
                  "status": result.get("status", "OK"), "rule_id": result.get("rule_id")}
        record = {key: _audit_text(value, 128) if value is not None else None for key, value in fields.items()}
        record["reason"] = _audit_text(result.get("reason"), 256)
        record["ts"] = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        audit_records.append(record)
        entry = json.dumps(record, ensure_ascii=False)
        _AUDIT.info("%s", entry)
        if audit_file is not None:
            log_record = _AUDIT.makeRecord(_AUDIT.name, logging.INFO, __file__, 0, entry, (), None)
            await asyncio.to_thread(audit_file.handle, log_record)

    async def _bff_post(path: str, payload: dict[str, Any]) -> dict[str, Any]:
        if http is None:
            raise RuntimeError("Action MCP HTTP resources are unavailable.")
        response = await http.post(f"{bff_base}/api/v1/warroom/approvals{path}", json=payload, headers=internal_headers)
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict):
            raise ValueError("Unexpected approval response.")
        return result

    async def dry_run_remediation(args: dict[str, Any]) -> dict[str, Any]:
        service_id, action_type, params = args["service_id"], args["action_type"], args.get("params", {})
        result = inspect_action_safety(service_id, action_type, params)
        if result is None:
            result = await client.dry_run_remediation(service_id, action_type, params)
        await _record_audit("dry_run_remediation", service_id, action_type, result)
        return result

    async def request_human_approval(args: dict[str, Any]) -> dict[str, Any]:
        service_id, action_type, params = args["service_id"], args["action_type"], args.get("params", {})
        incident_id = args["incident_id"]
        blocked = inspect_action_safety(service_id, action_type, params)
        if not blocked and (not _INCIDENT_ID.fullmatch(incident_id) or args["risk_level"] not in _RISK_LEVELS):
            blocked = _blocked("SEC-007", "Invalid incident_id or risk_level.")
        if not blocked:
            for key in ("reason", "rollback_plan"):
                if len(args[key]) > 2048:
                    blocked = _blocked("SEC-007", f"{key} exceeds 2048 characters.")
                else:
                    blocked = inspect_text_safety(args[key], allow_prose_backticks=True)
                if blocked:
                    break
        if not blocked:
            blocked = inspect_text_safety(f"{args['reason']} {args['rollback_plan']}", allow_prose_backticks=True)
        result = blocked
        if result is None:
            payload = {key: args[key] for key in ("incident_id", "risk_level", "reason", "rollback_plan")}
            payload.update(service_id=service_id, action_type=action_type, params=params)
            result = await _bff_post("", payload) if bff_base else local_store.create(payload)
            if result.get("status") == "PENDING_APPROVAL":
                incident_scopes[incident_id] = (service_id, _ACTION_DOMAINS[action_type])
                incident_scopes.move_to_end(incident_id)
                if len(incident_scopes) > MAX_APPROVAL_TICKETS:
                    incident_scopes.popitem(last=False)
        await _record_audit("request_human_approval", service_id, action_type, result, incident_id)
        return result

    async def execute_remediation(args: dict[str, Any]) -> dict[str, Any]:
        service_id, action_type, params = args["service_id"], args["action_type"], args.get("params", {})
        approval_id, approval_token = args.get("approval_id"), args.get("approval_token")
        result = inspect_execution_safety(service_id, action_type, params, approval_id, approval_token)
        if result is None:
            if bff_base:
                try:
                    verified = await _bff_post("/verify", {
                        "approval_id": approval_id, "approval_token": approval_token,
                        "service_id": service_id, "action_type": action_type, "params": params,
                    })
                    ok, reason = verified.get("valid") is True, "Approval verification rejected."
                except (httpx.HTTPError, ValueError, RuntimeError):
                    ok, reason = False, "Approval verifier unavailable."
            else:
                ok, reason = local_store.verify_and_consume(approval_id, approval_token, service_id, action_type, params)
            if not ok:
                result = _blocked("SEC-006", reason)

        if result is None:
            result = await client.execute_remediation(service_id, action_type, params)
        await _record_audit("execute_remediation", service_id, action_type, result)
        return result

    async def verify_service_health(args: dict[str, Any]) -> dict[str, Any]:
        return await client.check_health(service_id=args["service_id"])

    async def save_postmortem_draft(args: dict[str, Any]) -> dict[str, Any]:
        incident_id, title, root_cause, markdown = (args[key] for key in (
            "incident_id", "title", "root_cause", "markdown_content",
        ))
        blocked = None
        if not _INCIDENT_ID.fullmatch(incident_id) or len(markdown.encode("utf-8")) > MAX_MARKDOWN_BYTES:
            blocked = _blocked("SEC-007", "Invalid incident_id or Markdown exceeds 64 KiB.")
        if not blocked:
            for value in (title, root_cause, markdown, f"{title} {root_cause} {markdown}"):
                blocked = inspect_text_safety(value, allow_prose_backticks=True)
                if blocked:
                    break

        declared_domain = _incoming_domain(markdown) if not blocked and incident_id not in incident_scopes else None
        body = _strip_frontmatter(markdown)
        if not blocked and not body.strip():
            blocked = _blocked("SEC-007", "Markdown body must not be empty.")
        if blocked:
            await _record_audit("save_postmortem_draft", "", "", blocked, incident_id)
            return blocked

        now = datetime.now(timezone.utc)
        file_path = pm_dir / f"PM-{incident_id}-{uuid.uuid4().hex}.md"
        # Prefer validated approval metadata and fall back to known service mentions.
        prose = f"{title} {root_cause} {body}"
        if incident_id in incident_scopes:
            service, domain = incident_scopes[incident_id]
            scope = [service]
        else:
            scope = sorted(service for service in ALLOWED_SERVICES if re.search(
                rf"(?<![\w-]){re.escape(service)}(?![\w-])", prose, re.IGNORECASE,
            ))
            domain = declared_domain or _infer_postmortem_domain(title, root_cause, body)
            if domain == "bad-release" and not scope:
                scope = ["order-service"]
        meta = {
            "doc_id": file_path.stem,
            "title": _audit_text(title.strip(), 256),
            "domain": domain,
            "service_scope": scope,
            "incident_id": incident_id,
            "updated_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
        }
        frontmatter = "\n".join(f"{key}: {json.dumps(value, ensure_ascii=False)}" for key, value in meta.items())
        await asyncio.to_thread(_write_atomic, file_path, f"---\n{frontmatter}\n---\n{body}")
        await _record_audit("save_postmortem_draft", "", "", {"status": "SAVED"}, incident_id)
        return {"saved": True, "path": str(file_path), "filename": file_path.name, "title": title, "root_cause": root_cause}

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
                "required": ["service_id", "action_type"],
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

    app = create_mcp_app(
        server_name="nightwatch-action-mcp",
        server_version="1.1.0",
        tools=tools,
        bearer_token=token,
        telemetry_url=telemetry_url if telemetry_url is not None else (
            f"{bff_base}/api/v1/warroom/internal/telemetry" if bff_base else None
        ),
        max_request_bytes=128 * 1024,
        lifespan=resources,
    )

    @app.get("/audit")
    async def get_audit_summary(request: Request):
        if not bearer_authorized(request.headers.get("authorization"), token):
            return unauthorized()
        return {"server": "nightwatch-action-mcp", "count": len(audit_records), "records": list(audit_records)[-30:]}

    return app


app = build_action_app()
