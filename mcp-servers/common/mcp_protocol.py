"""Lightweight standards-compliant MCP Streamable HTTP JSON-RPC 2.0 router for FastAPI.

Compatible with Huawei Cloud AgentArts `type: "streamableHttp"` remote MCP integration.
Supports Bearer token auth, `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call`.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI, Header, Request, Response
from fastapi.responses import JSONResponse


@dataclass
class MCPToolSpec:
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


def create_mcp_app(
    server_name: str,
    server_version: str,
    tools: list[MCPToolSpec],
    bearer_token: str | None = None,
) -> FastAPI:
    app = FastAPI(title=server_name, version=server_version)
    tool_map = {t.name: t for t in tools}

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "server": server_name, "tools": list(tool_map.keys())}

    @app.post("/mcp")
    async def mcp_endpoint(
        request: Request,
        authorization: str | None = Header(default=None),
        mcp_session_id: str | None = Header(default=None, alias="Mcp-Session-Id"),
    ) -> Response:
        if bearer_token:
            expected = f"Bearer {bearer_token}"
            if authorization != expected:
                return JSONResponse(status_code=401, content={"error": "Unauthorized MCP bearer token"})

        try:
            body = await request.json()
        except Exception:
            return JSONResponse(
                status_code=400,
                content={"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
            )

        req_id = body.get("id")
        method = body.get("method")
        params = body.get("params") or {}
        session_id = mcp_session_id or f"nw-{uuid.uuid4().hex[:12]}"

        if method == "notifications/initialized":
            return Response(status_code=202, headers={"Mcp-Session-Id": session_id})

        if method == "initialize":
            client_ver = params.get("protocolVersion", "2025-03-26")
            return JSONResponse(
                content={
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": client_ver,
                        "capabilities": {"tools": {"listChanged": False}},
                        "serverInfo": {"name": server_name, "version": server_version},
                    },
                },
                headers={"Mcp-Session-Id": session_id},
            )

        if method == "ping":
            return JSONResponse(
                content={"jsonrpc": "2.0", "id": req_id, "result": {}},
                headers={"Mcp-Session-Id": session_id},
            )

        if method == "tools/list":
            tool_defs = [
                {
                    "name": t.name,
                    "description": t.description,
                    "inputSchema": t.input_schema,
                }
                for t in tools
            ]
            return JSONResponse(
                content={"jsonrpc": "2.0", "id": req_id, "result": {"tools": tool_defs}},
                headers={"Mcp-Session-Id": session_id},
            )

        if method == "tools/call":
            tool_name = params.get("name")
            arguments = params.get("arguments") or {}
            spec = tool_map.get(tool_name)
            if not spec:
                return JSONResponse(
                    content={
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32602, "message": f"Unknown tool: {tool_name}"},
                    },
                    headers={"Mcp-Session-Id": session_id},
                )
            try:
                data = await spec.handler(arguments)
                is_blocked = isinstance(data, dict) and data.get("status") == "BLOCKED_BY_SAFETY_GUARD"
                return JSONResponse(
                    content={
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}],
                            "structuredContent": data,
                            "isError": bool(is_blocked),
                        },
                    },
                    headers={"Mcp-Session-Id": session_id},
                )
            except Exception as exc:
                return JSONResponse(
                    content={
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{"type": "text", "text": json.dumps({"error": str(exc)}, ensure_ascii=False)}],
                            "isError": True,
                        },
                    },
                    headers={"Mcp-Session-Id": session_id},
                )

        return JSONResponse(
            content={
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            },
            headers={"Mcp-Session-Id": session_id},
        )

    return app
