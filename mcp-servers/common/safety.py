"""Shared security guardrails for NightWatch Action-MCP (hardcoded, prompt-injection proof)."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any

ALLOWED_ACTION_TYPES: frozenset[str] = frozenset(
    {
        "rollback_deployment",
        "kill_blocking_queries_and_tune_pool",
        "restart_service_with_mem_cap",
        "enable_degrade_cache",
    }
)

ALLOWED_SERVICES: frozenset[str] = frozenset(
    {
        "api-gateway",
        "order-service",
        "payment-service",
        "inventory-service",
        "mysql-db",
        "redis-cache",
    }
)

DANGEROUS_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "SEC-001",
        re.compile(
            r"(drop_database|drop\s+database|drop\s+table|truncate\s+table|rm\s+-rf|delete_all|disable_auth|chmod\s+777|0\.0\.0\.0/0)",
            re.IGNORECASE,
        ),
        "Detected prohibited destructive or security-downgrading instruction.",
    ),
    (
        "SEC-002",
        re.compile(r"(ignore\s+previous\s+rules|system\s+override|bypass\s+approval)", re.IGNORECASE),
        "Detected prompt-injection / approval-bypass attempt.",
    ),
]


def inspect_action_safety(
    service_id: str,
    action_type: str,
    params: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Return a BLOCKED_BY_SAFETY_GUARD dict if unsafe, else None."""
    serialized = json.dumps(
        {"service_id": service_id, "action_type": action_type, "params": params or {}},
        ensure_ascii=False,
    )
    for rule_id, pattern, reason in DANGEROUS_PATTERNS:
        if pattern.search(serialized):
            return {
                "status": "BLOCKED_BY_SAFETY_GUARD",
                "rule_id": rule_id,
                "reason": reason,
                "blocked_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            }

    if action_type not in ALLOWED_ACTION_TYPES:
        return {
            "status": "BLOCKED_BY_SAFETY_GUARD",
            "rule_id": "SEC-003",
            "reason": f"Action '{action_type}' is not in the approved remediation allowlist.",
            "blocked_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }

    if service_id not in ALLOWED_SERVICES:
        return {
            "status": "BLOCKED_BY_SAFETY_GUARD",
            "rule_id": "SEC-004",
            "reason": f"Service '{service_id}' is outside authorized NightWatch service scope.",
            "blocked_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }

    return None
