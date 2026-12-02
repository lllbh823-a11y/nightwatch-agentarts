"""HTTP policies shared by the MCP apps and their tunnel gateway."""

from __future__ import annotations

import hmac
import os
import sys

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

DEFAULT_ORIGINS = tuple(
    f"http://{host}:{port}" for port in (5173, 8000, 3000) for host in ("localhost", "127.0.0.1")
)


def production_mode() -> bool:
    return os.getenv("NIGHTWATCH_ENV", "").strip().lower() == "production"


def resolve_bearer_token(env_var: str, default_dev_token: str) -> str:
    token = os.getenv(env_var)
    allow_dev = os.getenv("ALLOW_INSECURE_DEV_AUTH", "").strip().lower()
    if token is None and not production_mode() and allow_dev != "false":
        environment = os.getenv("NIGHTWATCH_ENV", "").strip().lower()
        if allow_dev == "true" or environment in {"dev", "development", "local", "test"} or "pytest" in sys.modules:
            return default_dev_token
    if token is None or not token.strip():
        raise ValueError(f"{env_var} must be configured with a non-empty bearer token.")
    token = token.strip()
    placeholder = token.lower().startswith("replace-with-") or token.lower().endswith("-dev-token")
    if placeholder and allow_dev != "true" and (production_mode() or allow_dev == "false"):
        raise ValueError(f"{env_var} must be configured with a non-placeholder bearer token.")
    return token


def bearer_authorized(authorization: str | None, token: str | None) -> bool:
    if token is None:
        return True
    if not token.strip() or authorization is None:
        return False
    return hmac.compare_digest(authorization.encode(), f"Bearer {token}".encode())


def unauthorized() -> JSONResponse:
    return JSONResponse(
        {"error": "Unauthorized MCP bearer token"}, status_code=401,
        headers={"WWW-Authenticate": "Bearer"},
    )


def docs_options() -> dict[str, None]:
    return {"docs_url": None, "redoc_url": None, "openapi_url": None} if production_mode() else {}


def install_origin_policy(app: FastAPI) -> None:
    raw_origins = os.getenv("MCP_ALLOWED_ORIGINS", "")
    origins = ["*"] if raw_origins.strip() == "*" else list(dict.fromkeys([
        *DEFAULT_ORIGINS, *(origin.strip() for origin in raw_origins.split(",") if origin.strip() not in {"", "*"}),
    ]))
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["*"],
        expose_headers=["Mcp-Session-Id", "WWW-Authenticate"],
    )

    # A raw ASGI middleware preserves streaming and duplicate headers.
    app.add_middleware(OriginPolicy, origins=origins)


class OriginPolicy:
    def __init__(self, app, origins: list[str]) -> None:
        self.app = app
        self.origins = frozenset(origin.encode("latin-1") for origin in origins)

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http" and b"*" not in self.origins:
            if any(name == b"origin" and value not in self.origins for name, value in scope["headers"]):
                response = JSONResponse({"error": "Origin is not allowed"}, status_code=403)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class RequestBodyTooLarge(ValueError):
    pass


async def read_bounded_body(request: Request, maximum: int) -> bytes:
    for length in request.headers.getlist("content-length"):
        if length.isascii() and length.isdecimal():
            # Compare without converting arbitrarily long decimal headers to int.
            digits = length.lstrip("0") or "0"
            cap = str(maximum)
            if (len(digits), digits) > (len(cap), cap):
                raise RequestBodyTooLarge
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > maximum:
            raise RequestBodyTooLarge
        body.extend(chunk)
    return bytes(body)
