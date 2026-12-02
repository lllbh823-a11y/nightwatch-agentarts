"""NightWatch MCP Streamable HTTP transport."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import time
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.requests import ClientDisconnect

from .http_policy import (
    RequestBodyTooLarge, bearer_authorized, docs_options, install_origin_policy, read_bounded_body, unauthorized,
)

MAX_REQUEST_BYTES = 64 * 1024
MAX_BATCH_LENGTH = 20
MAX_SESSIONS = 1000
SESSION_IDLE_TTL = 3600
TELEMETRY_QUEUE_SIZE = 256
_SENSITIVE_KEYS = ("token", "secret", "password", "api_key", "apikey", "authorization", "cookie")
_SURROGATE = re.compile(r"[\ud800-\udfff]")
_LOG = logging.getLogger(__name__)


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _summarize_tool_result(tool_name: str, data: Any) -> str:
    if not isinstance(data, dict):
        return f"{tool_name} 执行完成"
    if data.get("status") == "BLOCKED_BY_SAFETY_GUARD":
        return f"[{data.get('rule_id', 'SEC')}] {data.get('reason', 'Blocked by safety guard')}"
    for key, label in (("alerts", "条活跃告警"), ("logs", "条日志"), ("deployments", "条近期发布记录")):
        if isinstance(data.get(key), list):
            return f"返回 {len(data[key])} {label}"
    nodes, edges = data.get("nodes"), data.get("edges")
    if isinstance(nodes, list) and isinstance(edges, list):
        return f"返回拓扑 {len(nodes)} 节点 / {len(edges)} 边 (scenario={data.get('active_scenario')})"
    points = data.get("points")
    if isinstance(points, list) and data.get("metric"):
        latest = points[-1].get("value", "N/A") if points and isinstance(points[-1], dict) else "N/A"
        return f"{data.get('service_id')} {data['metric']}={latest}{data.get('unit', '')} ({len(points)} 点)"
    if isinstance(data.get("files"), list) and data.get("commit_sha"):
        return f"commit {data['commit_sha']} 变更 {len(data['files'])} 个文件"
    if isinstance(data.get("impact_summary"), str):
        return data["impact_summary"]
    if data.get("approval_id") and data.get("status") == "PENDING_APPROVAL":
        return f"已创建审批工单 {data['approval_id']}，等待人工审批"
    if "executed" in data:
        return str(data.get("result_message", "Remediation executed"))
    if "healthy" in data:
        return f"{data.get('service_id')} healthy={data['healthy']} (err={data.get('error_rate')}, p99={data.get('p99_latency_ms')}ms)"
    if data.get("saved"):
        return f"已保存复盘草稿 {data.get('path', '')}"
    return f"{tool_name} 执行完成"


def _redact(value: Any, depth: int = 0) -> Any:
    if depth >= 20:
        return "[truncated]"
    if isinstance(value, str):
        return value[:1024]
    if isinstance(value, dict):
        return {
            str(key)[:1024]: "***" if any(part in str(key).lower().replace("-", "_") for part in _SENSITIVE_KEYS)
            else _redact(item, depth + 1)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_redact(item, depth + 1) for item in value]
    return value


async def _emit_telemetry(http: httpx.AsyncClient, url: str, headers: dict[str, str], payload: dict[str, Any]) -> None:
    await http.post(url, headers=headers, json=payload)


@dataclass
class MCPToolSpec:
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


ToolSpec = MCPToolSpec


_SCHEMA_TYPES = {
    "object": lambda value: isinstance(value, dict),
    "array": lambda value: isinstance(value, list),
    "string": lambda value: isinstance(value, str),
    "integer": lambda value: type(value) is int,
    "number": lambda value: type(value) is int or (type(value) is float and math.isfinite(value)),
    "boolean": lambda value: type(value) is bool,
    "null": lambda value: value is None,
}


def _schema_error(value: Any, schema: dict[str, Any], name: str) -> str | None:
    expected = schema.get("type")
    types = expected if isinstance(expected, list) else [expected]
    if all(kind in _SCHEMA_TYPES for kind in types) and not any(_SCHEMA_TYPES[kind](value) for kind in types):
        return f"{name} has the wrong type."
    if "enum" in schema and value not in schema["enum"]:
        return f"{name} is not an allowed value."
    if isinstance(value, dict):
        required = schema.get("required", [])
        for key in required:
            if key not in value:
                return f"Missing required argument: {key}"
            if isinstance(value[key], str) and not value[key].strip():
                return f"{key} must not be empty."
        properties = schema.get("properties", {})
        for key, item in value.items():
            if key in properties:
                if error := _schema_error(item, properties[key], key):
                    return error
            elif schema.get("additionalProperties") is False:
                return f"{name} contains an unsupported argument."
    elif isinstance(value, list) and isinstance(schema.get("items"), dict):
        for item in value:
            if error := _schema_error(item, schema["items"], name):
                return error
    elif isinstance(value, str):
        if not schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", math.inf):
            return f"{name} has an invalid length."
    elif type(value) in (int, float):
        if not schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf):
            return f"{name} is outside the allowed bounds."
    return None


def _rpc_error(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def _valid_message(body: Any) -> bool:
    if not isinstance(body, dict) or body.get("jsonrpc") != "2.0":
        return False
    method, req_id = body.get("method"), body.get("id")
    if not isinstance(method, str) or not method.strip():
        return False
    if "id" not in body:
        return True
    if req_id is None:
        return method.startswith("notifications/")
    if isinstance(req_id, str):
        return _SURROGATE.search(req_id) is None
    return type(req_id) is int or (type(req_id) is float and math.isfinite(req_id))


def _reject_constant(constant: str) -> None:
    raise ValueError(f"Invalid JSON constant: {constant}")


def create_mcp_app(
    server_name: str,
    server_version: str,
    tools: list[MCPToolSpec],
    bearer_token: str | None = None,
    telemetry_url: str | None = None,
    *,
    max_request_bytes: int = MAX_REQUEST_BYTES,
    lifespan: Callable | None = None,
) -> FastAPI:
    resolved_url = telemetry_url if telemetry_url is not None else os.getenv("BFF_TELEMETRY_URL", "").strip()
    if telemetry_url is None and not resolved_url:
        bff_base = os.getenv("BFF_INTERNAL_URL", "").strip().rstrip("/")
        if bff_base:
            resolved_url = f"{bff_base}/api/v1/warroom/internal/telemetry"
    token = os.getenv("INTERNAL_TELEMETRY_TOKEN", "").strip()
    telemetry_headers = {"X-Internal-Token": token} if token else {}
    sessions: OrderedDict[str, float] = OrderedDict()
    queue: asyncio.Queue | None = None

    async def worker(http: httpx.AsyncClient, pending: asyncio.Queue) -> None:
        while True:
            payload = await pending.get()
            try:
                await asyncio.wait_for(_emit_telemetry(http, resolved_url, telemetry_headers, payload), timeout=2.5)
            except Exception:
                _LOG.debug("MCP telemetry delivery failed")
            finally:
                pending.task_done()

    @asynccontextmanager
    async def app_lifespan(app: FastAPI):
        nonlocal queue
        async with AsyncExitStack() as stack:
            if lifespan is not None:
                await stack.enter_async_context(lifespan(app))
            if resolved_url:
                http = await stack.enter_async_context(httpx.AsyncClient(
                    timeout=httpx.Timeout(1.5, connect=1.0), trust_env=False,
                ))
                queue = asyncio.Queue(maxsize=TELEMETRY_QUEUE_SIZE)
                task = asyncio.create_task(worker(http, queue))
                app.state.flush_telemetry = queue.join
            try:
                yield
            finally:
                if queue is not None:
                    pending, queue = queue, None
                    try:
                        await asyncio.wait_for(pending.join(), timeout=5.0)
                    except TimeoutError:
                        _LOG.debug("MCP telemetry shutdown drain timed out")
                    finally:
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                sessions.clear()

    app = FastAPI(title=server_name, version=server_version, lifespan=app_lifespan, **docs_options())
    install_origin_policy(app)
    tool_map = {tool.name: tool for tool in tools}

    def emit(event: str, incident_id: str, data: dict[str, Any]) -> None:
        if queue is None:
            return
        if queue.full():
            queue.get_nowait()
            queue.task_done()
        queue.put_nowait(_redact({"event": event, "incident_id": incident_id, "data": data}))

    def touch_session(session_id: str, *, create: bool = False) -> bool:
        now = time.monotonic()
        while sessions and now - next(iter(sessions.values())) >= SESSION_IDLE_TTL:
            sessions.popitem(last=False)
        if not create and session_id not in sessions:
            return False
        sessions[session_id] = now
        sessions.move_to_end(session_id)
        if len(sessions) > MAX_SESSIONS:
            sessions.popitem(last=False)
        return True

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "server": server_name, "version": server_version,
                "protocol": "streamable-http", "tool_count": len(tools), "tools": list(tool_map)}

    def unknown_session() -> JSONResponse:
        return JSONResponse({"error": "Unknown MCP session"}, status_code=404)

    @app.get("/mcp")
    async def mcp_get(request: Request) -> Response:
        if not bearer_authorized(request.headers.get("authorization"), bearer_token):
            return unauthorized()
        session_id = request.headers.get("Mcp-Session-Id")
        if session_id is not None and not touch_session(session_id):
            return unknown_session()
        return JSONResponse(
            {"error": "Standalone SSE GET stream not enabled. Use POST /mcp."}, status_code=405,
            headers={"Allow": "POST, DELETE, OPTIONS"},
        )

    @app.delete("/mcp")
    async def mcp_delete(request: Request) -> Response:
        if not bearer_authorized(request.headers.get("authorization"), bearer_token):
            return unauthorized()
        session_id = request.headers.get("Mcp-Session-Id")
        if not session_id:
            return JSONResponse({"error": "Missing Mcp-Session-Id"}, status_code=400)
        if not touch_session(session_id):
            return unknown_session()
        del sessions[session_id]
        return Response(status_code=204)

    async def call_tool(req_id: Any, params: dict[str, Any]) -> dict[str, Any]:
        tool_name = params.get("name")
        spec = tool_map.get(tool_name) if isinstance(tool_name, str) else None
        if spec is None:
            return _rpc_error(req_id, -32602, "Unknown tool.")
        arguments = params.get("arguments", {})
        if not isinstance(arguments, dict):
            return _rpc_error(req_id, -32602, "Tool arguments must be a JSON object")
        if error := _schema_error(arguments, spec.input_schema, "Tool arguments"):
            return _rpc_error(req_id, -32602, error)

        incident_id = arguments.get("incident_id", "")
        if not isinstance(incident_id, str):
            incident_id = ""
        tags = {"call_id": f"mcp-{uuid.uuid4().hex[:8]}", "server": server_name, "tool": tool_name}
        started = time.monotonic()
        emit("mcp_call", incident_id, {**tags, "args": arguments, "ts": _utc_now()})

        try:
            data = await spec.handler(arguments)
            serialized = json.dumps(data, ensure_ascii=False, allow_nan=False)
            serialized.encode("utf-8")
        except Exception as exc:
            _LOG.warning("MCP tool %s failed (%s)", tool_name, type(exc).__name__)
            data = {"error": "Tool execution failed."}
            result = {"content": [{"type": "text", "text": json.dumps(data)}], "isError": True}
            emit("mcp_result", incident_id, {
                **tags, "status": "blocked", "error": data["error"], "raw": data,
                "latency_ms": int((time.monotonic() - started) * 1000), "summary": data["error"], "ts": _utc_now(),
            })
            return {"jsonrpc": "2.0", "id": req_id, "result": result}

        blocked = isinstance(data, dict) and data.get("status") == "BLOCKED_BY_SAFETY_GUARD"
        try:
            summary = _summarize_tool_result(tool_name, data)
        except Exception:
            summary = f"{tool_name} 执行完成"
        emit("mcp_result", incident_id, {
            **tags, "status": "blocked" if blocked else "ok", "raw": data, "summary": summary,
            "latency_ms": int((time.monotonic() - started) * 1000), "ts": _utc_now(),
        })
        if blocked:
            emit("safety_blocked", incident_id, {
                "rule_id": data.get("rule_id", "SEC-001"), "source": f"{server_name}:{tool_name}",
                "reason": data.get("reason", "Blocked by safety guard"), "ts": _utc_now(),
            })
        return {"jsonrpc": "2.0", "id": req_id, "result": {
            "content": [{"type": "text", "text": serialized}], "structuredContent": data, "isError": blocked,
        }}

    async def handle(body: Any, session_id: str) -> dict[str, Any] | None:
        if not _valid_message(body):
            return _rpc_error(None, -32600, "Invalid Request")
        req_id, method = body.get("id"), body["method"]
        if method.startswith("notifications/") or "id" not in body:
            return None
        params = body.get("params", {})
        if not isinstance(params, dict):
            return _rpc_error(req_id, -32602, "Params must be a JSON object")
        if method == "initialize":
            client_ver = params.get("protocolVersion")
            touch_session(session_id, create=True)
            result = {
                "protocolVersion": client_ver if client_ver in ("2025-03-26", "2024-11-05") else "2025-03-26",
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": server_name, "version": server_version},
            }
        elif method == "tools/call":
            return await call_tool(req_id, params)
        elif method == "tools/list":
            result = {"tools": [
                {"name": tool.name, "description": tool.description, "inputSchema": tool.input_schema} for tool in tools
            ]}
        elif method in {"prompts/list", "resources/list"}:
            result = {method.split("/")[0]: []}
        elif method == "ping":
            result = {}
        else:
            return _rpc_error(req_id, -32601, "Method not found")
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    @app.post("/mcp")
    async def mcp_endpoint(request: Request) -> Response:
        if not bearer_authorized(request.headers.get("authorization"), bearer_token):
            return unauthorized()
        session_id = request.headers.get("Mcp-Session-Id")
        if session_id is not None and not touch_session(session_id):
            return unknown_session()
        try:
            body = json.loads(await read_bounded_body(request, max_request_bytes), parse_constant=_reject_constant)
        except RequestBodyTooLarge:
            return JSONResponse({"error": "Request body too large"}, status_code=413)
        except (ValueError, UnicodeError, RecursionError, ClientDisconnect):
            return JSONResponse(_rpc_error(None, -32700, "Parse error"), status_code=400)

        session_id = session_id or f"nw-{uuid.uuid4().hex}"
        if isinstance(body, list):
            if not 1 <= len(body) <= MAX_BATCH_LENGTH:
                return JSONResponse(_rpc_error(None, -32600, "Invalid batch size"), status_code=400)
            result = []
            for item in body:
                response = await handle(item, session_id)
                if response is not None:
                    result.append(response)
        else:
            if not _valid_message(body):
                return JSONResponse(_rpc_error(None, -32600, "Invalid Request"), status_code=400)
            result = await handle(body, session_id)
        if result is None or result == []:
            return Response(status_code=202)
        headers = {"Mcp-Session-Id": session_id} if session_id in sessions else None
        return JSONResponse(result, headers=headers)

    return app
