"""Probe the published AgentArts endpoint using the gateway's HTTP adapter."""

from __future__ import annotations

import argparse
import asyncio
import os
import re
import sys
import time
import uuid
from collections.abc import Iterable
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "bff-gateway"))
sys.path.insert(0, str(REPO_ROOT / "mcp-servers"))

from agentarts_client import HTTP_TIMEOUT, PAYLOAD_STYLES, AgentArtsClient, AgentArtsError, redact_text

PREVIEW_LIMIT = 500


def _redacted_preview(chunks: Iterable[str], *secrets: str) -> str:
    # Join complete chunks first so a credential split across frames can be recognized.
    text = redact_text("".join(chunks), *secrets)
    text = re.sub(
        r"""(?i)(\b(?:access[_-]?token|refresh[_-]?token|token|authorization|x-auth-token|x-api-key)["']?\s*[:=]\s*)(["']?)(?:Bearer\s+)?[^\s"',;}]+""",
        r"\1\2***", text,
    )
    return text[:PREVIEW_LIMIT]


async def probe(client: AgentArtsClient, query: str) -> int:
    started = time.perf_counter()
    first_delta_ms = None
    chunks = []
    response_chars = 0
    secrets = (
        client.api_key, client.api_url, os.getenv("AGENTARTS_API_KEY", ""),
        os.getenv("MCP_OBSERVE_TOKEN", ""), os.getenv("MCP_ACTION_TOKEN", ""),
        os.getenv("INTERNAL_TELEMETRY_TOKEN", ""), os.getenv("WARROOM_API_TOKEN", ""),
    )

    async def capture_error(response: httpx.Response) -> None:
        if not response.is_error:
            return
        # The adapter converts status exceptions, so capture the body while the stream is open.
        body = await response.aread()
        if body:
            preview = _redacted_preview([body.decode(response.encoding or "utf-8", errors="replace")], *secrets)
            print(f"HTTP {response.status_code} response body:\n{preview}", file=sys.stderr)

    def report_status(response: httpx.Response) -> None:
        print(f"HTTP {response.status_code}")
        print(f"Content-Type: {_redacted_preview([response.headers.get('content-type', '(missing)')], *secrets)}")

    if client._http is None:
        client._http = httpx.AsyncClient(timeout=HTTP_TIMEOUT, trust_env=client.trust_env)
    response_hooks = client._http.event_hooks["response"]
    response_hooks.append(capture_error)
    try:
        async for item in client.stream_invoke(
            query=query,
            session_id=f"nightwatch-probe-{uuid.uuid4().hex}",
            on_response=report_status,
        ):
            if item["type"] == "delta" and item.get("text"):
                if first_delta_ms is None:
                    first_delta_ms = (time.perf_counter() - started) * 1000
                text = item["text"]
                response_chars += len(text)
                chunks.append(text)
    except (AgentArtsError, httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        print(f"{type(exc).__name__}: {_redacted_preview([str(exc)], *secrets)}", file=sys.stderr)
        return 1
    finally:
        response_hooks.remove(capture_error)
        print(f"Total latency: {(time.perf_counter() - started) * 1000:.0f} ms")

    if first_delta_ms is None:
        print("The endpoint returned no response text.", file=sys.stderr)
        return 1
    print(f"Time to first text: {first_delta_ms:.0f} ms")
    print(f"Response preview ({response_chars} characters total):\n{_redacted_preview(chunks, *secrets)}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="Override AGENTARTS_API_URL")
    parser.add_argument("--key", help="Fallback when AGENTARTS_API_KEY is unset")
    parser.add_argument("--style", choices=PAYLOAD_STYLES, help="Override AGENTARTS_PAYLOAD_STYLE")
    parser.add_argument("--query", default="Reply with a short connection confirmation. Do not call tools.")
    parser.add_argument("--trust-env", action=argparse.BooleanOptionalAction, help="Override AGENTARTS_TRUST_ENV")
    args = parser.parse_args()

    load_dotenv(REPO_ROOT / ".env", override=False, interpolate=False)
    if args.key:
        print("Tip: prefer AGENTARTS_API_KEY in the environment or .env over --key.", file=sys.stderr)
    try:
        client = AgentArtsClient(
            api_url=args.url, api_key=os.getenv("AGENTARTS_API_KEY", "").strip() or args.key,
            payload_style=args.style, trust_env=args.trust_env,
        )
        endpoint = urlsplit(client.api_url)
        if not client.is_configured:
            parser.error("Set AGENTARTS_API_URL and AGENTARTS_API_KEY in .env or supply --url and --key.")
        if endpoint.scheme not in {"http", "https"} or not endpoint.hostname:
            parser.error("AgentArts requires an http:// or https:// endpoint.")
        port = f":{endpoint.port}" if endpoint.port else ""
    except ValueError as exc:
        parser.error(str(exc))

    print(f"AgentArts endpoint: {endpoint.scheme}://{endpoint.hostname}{port}")
    print(f"Payload: {client.payload_style} (stream={client.stream}, trust_env={client.trust_env}, timeout={client.timeout_sec:g}s)")
    async def run() -> int:
        try:
            return await probe(client, args.query)
        finally:
            await client.aclose()

    return asyncio.run(run())


if __name__ == "__main__":
    raise SystemExit(main())
