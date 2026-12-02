"""Shared security guardrails for NightWatch remediation."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from typing import Any

from .text_safety import DANGEROUS_PATTERNS, _blocked, inspect_text_safety

MAX_PARAMS_BYTES = 16 * 1024
_MISSING_PARAMS = object()

_VERSION = re.compile(
    r"v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
)

ACTION_TARGETS = {
    "rollback_deployment": frozenset({"order-service"}),
    "kill_blocking_queries_and_tune_pool": frozenset({"payment-service"}),
    "restart_service_with_mem_cap": frozenset({"api-gateway", "order-service"}),
    "enable_degrade_cache": frozenset({"inventory-service"}),
}
ACTION_DEFAULTS = {
    "rollback_deployment": {"target_version": "v2.5.0"},
    "kill_blocking_queries_and_tune_pool": {
        "max_pool_size": 100, "statement_timeout_ms": 2000, "kill_query_older_than_sec": 10,
    },
    "restart_service_with_mem_cap": {"max_cache_entries": 10000, "capture_heap_summary": True},
    "enable_degrade_cache": {"local_ttl_sec": 60, "rate_limit_qps": 400},
}
_NUMERIC_LIMITS = {
    "max_pool_size": (10, 200),
    "statement_timeout_ms": (200, 30000),
    "kill_query_older_than_sec": (1, 3600),
    "max_cache_entries": (100, 50000),
    "local_ttl_sec": (5, 600),
    "rate_limit_qps": (10, 2000),
}
ALLOWED_ACTION_TYPES = frozenset(ACTION_TARGETS)
ALLOWED_SERVICES = frozenset({
    "api-gateway", "order-service", "payment-service", "inventory-service", "mysql-db", "redis-cache",
})


def _validate_action_params(action_type: str, params: dict[str, Any]) -> str | None:
    if params.keys() - ACTION_DEFAULTS[action_type].keys():
        return "Unsupported parameter for this action."

    for key, value in params.items():
        if key in _NUMERIC_LIMITS:
            minimum, maximum = _NUMERIC_LIMITS[key]
            if type(value) is not int or not minimum <= value <= maximum:
                return f"Parameter '{key}' must be an integer between {minimum} and {maximum}."
        elif key == "capture_heap_summary" and type(value) is not bool:
            return "Parameter 'capture_heap_summary' must be a boolean."
        elif key == "target_version":
            match = _VERSION.fullmatch(value) if isinstance(value, str) else None
            if not match or any(
                re.fullmatch(r"0[0-9]+", item) for item in (match.group(1) or "").split(".")
            ):
                return "Parameter 'target_version' has invalid semver format."
    return None


def _strings(value: Any, *, keys: bool = False) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            if keys and isinstance(key, str):
                yield key
            yield from _strings(item, keys=keys)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item, keys=keys)


def inspect_action_safety(
    service_id: str,
    action_type: str,
    params: Any = _MISSING_PARAMS,
) -> dict[str, Any] | None:
    """Return a safety block if the payload violates a remediation rule."""
    if params is _MISSING_PARAMS:
        params = {}
    if not isinstance(params, dict):
        return _blocked("SEC-007", "Action params must be a JSON object.")

    payload = {"service_id": service_id, "action_type": action_type, "params": params}
    try:
        compact = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        if len(compact.encode("utf-8")) > MAX_PARAMS_BYTES:
            return _blocked("SEC-007", f"Action payload exceeds maximum size ({MAX_PARAMS_BYTES} bytes).")
        fields = [compact, " ".join(_strings(payload)), *_strings(payload, keys=True)]
    except (TypeError, ValueError, RecursionError):
        return _blocked("SEC-007", "Action payload must contain valid JSON values.")

    # Keep destructive matches ahead of prompt-injection matches regardless of field order.
    prompt_block = None
    for field in fields:
        if blocked := inspect_text_safety(field):
            if blocked["rule_id"] == "SEC-001":
                return blocked
            prompt_block = blocked
    if prompt_block:
        return prompt_block

    if not isinstance(action_type, str) or action_type not in ALLOWED_ACTION_TYPES:
        return _blocked("SEC-003", "Action is not in the approved remediation allowlist.")
    if not isinstance(service_id, str) or service_id not in ALLOWED_SERVICES:
        return _blocked("SEC-004", "Service is outside authorized NightWatch service scope.")
    if error := _validate_action_params(action_type, params):
        return _blocked("SEC-007", error)
    return None


def inspect_execution_safety(
    service_id: str,
    action_type: str,
    params: dict[str, Any],
    approval_id: str | None,
    approval_token: str | None,
) -> dict[str, Any] | None:
    blocked = inspect_action_safety(service_id, action_type, params)
    if blocked:
        return blocked
    if not (approval_id or "").strip() or not (approval_token or "").strip():
        return _blocked("SEC-005", "Missing approval_id or approval_token. Human approval is mandatory.")
    return None
