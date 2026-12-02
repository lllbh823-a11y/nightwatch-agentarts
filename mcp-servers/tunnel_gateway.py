"""Expose only the Observe and Action MCP and health endpoints through one tunnel."""

from __future__ import annotations

import os
from contextlib import AsyncExitStack, asynccontextmanager
from http.cookiejar import CookieJar, DefaultCookiePolicy
from typing import Any

import anyio
import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.requests import ClientDisconnect

from common.http_policy import RequestBodyTooLarge, install_origin_policy, read_bounded_body

OBSERVE_UPSTREAM = os.getenv("OBSERVE_UPSTREAM_URL", "http://127.0.0.1:8201").rstrip("/")
ACTION_UPSTREAM = os.getenv("ACTION_UPSTREAM_URL", "http://127.0.0.1:8202").rstrip("/")
MAX_REQUEST_BYTES = 128 * 1024
HOP_BY_HOP = frozenset({
    b"host", b"connection", b"keep-alive", b"proxy-connection", b"proxy-authenticate",
    b"proxy-authorization", b"te", b"trailer", b"trailers", b"transfer-encoding",
    b"upgrade", b"content-length", b"content-encoding",
})


def _end_to_end_headers(headers: list[tuple[bytes, bytes]]) -> list[tuple[bytes, bytes]]:
    nominated = {
        field.strip().lower()
        for name, value in headers if name.lower() == b"connection"
        for field in value.split(b",")
    }
    return [(name.lower(), value) for name, value in headers if name.lower() not in HOP_BY_HOP | nominated]


class UpstreamResponse(StreamingResponse):
    def __init__(self, response: httpx.Response, stack: AsyncExitStack) -> None:
        super().__init__(response.aiter_bytes(), status_code=response.status_code)
        self.raw_headers = _end_to_end_headers(response.headers.raw)
        self.stack = stack

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                await self.stack.aclose()


def build_tunnel_app(observe_upstream: str = OBSERVE_UPSTREAM, action_upstream: str = ACTION_UPSTREAM) -> FastAPI:
    upstreams = {"observe": observe_upstream.rstrip("/"), "action": action_upstream.rstrip("/")}
    paths = {f"/{name}/{path}": f"{base}/{path}" for name, base in upstreams.items() for path in ("mcp", "health")}

    @asynccontextmanager
    async def resources(app: FastAPI):
        # Forward browser cookies as headers without saving them in the shared client.
        cookies = CookieJar(policy=DefaultCookiePolicy(allowed_domains=()))
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(15.0, connect=5.0), cookies=cookies, trust_env=False,
        ) as client:
            app.state.http = client
            yield

    app = FastAPI(
        title="NightWatch Single-Tunnel MCP Gateway", version="1.0.0", lifespan=resources,
        docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False,
    )
    install_origin_policy(app)

    @app.get("/health")
    async def health(request: Request, probe: bool = False) -> dict[str, Any]:
        result = {"status": "ok", "service": "nightwatch-tunnel-gateway", "routes": ["/observe/mcp", "/action/mcp"]}
        if probe:
            checks = {}
            for name, base in upstreams.items():
                try:
                    async with request.app.state.http.stream("GET", f"{base}/health") as response:
                        checks[name] = "ok" if response.is_success else "unavailable"
                except httpx.RequestError:
                    checks[name] = "unavailable"
            result["upstreams"] = checks
        return result

    async def proxy(request: Request, target: str) -> Response:
        try:
            body = await read_bounded_body(request, MAX_REQUEST_BYTES)
        except RequestBodyTooLarge:
            return JSONResponse({"error": "Request body too large"}, status_code=413)
        except ClientDisconnect:
            return JSONResponse({"error": "Incomplete request body"}, status_code=400)
        if any(value.strip().lower() not in {"", "identity"} for value in request.headers.getlist("content-encoding")):
            return JSONResponse({"error": "Unsupported request content encoding"}, status_code=415)

        if request.url.query:
            target = f"{target}?{request.url.query}"
        headers = _end_to_end_headers(request.headers.raw)
        forwarded_for = [value for name, value in headers if name == b"x-forwarded-for"]
        headers = [(name, value) for name, value in headers if name not in {b"x-forwarded-for", b"x-forwarded-proto"}]
        if request.client:
            forwarded_for.append(request.client.host.encode("ascii"))
        if forwarded_for:
            headers.append((b"x-forwarded-for", b", ".join(forwarded_for)))
        headers.append((b"x-forwarded-proto", request.url.scheme.encode("ascii")))

        stack = AsyncExitStack()
        try:
            upstream = await stack.enter_async_context(request.app.state.http.stream(
                request.method, target, headers=headers, content=body,
            ))
            return UpstreamResponse(upstream, stack)
        except httpx.TimeoutException:
            await stack.aclose()
            return JSONResponse({"error": "Gateway Timeout"}, status_code=504)
        except httpx.RequestError:
            await stack.aclose()
            return JSONResponse({"error": "Bad Gateway"}, status_code=502)
        except BaseException:
            with anyio.CancelScope(shield=True):
                await stack.aclose()
            raise

    def route_for(target: str):
        async def route(request: Request) -> Response:
            return await proxy(request, target)

        return route

    for path, target in paths.items():
        methods = ["GET", "POST", "DELETE", "OPTIONS"] if path.endswith("/mcp") else ["GET", "OPTIONS"]
        app.add_api_route(path, route_for(target), methods=methods)
    return app


app = build_tunnel_app()
