#!/usr/bin/env python3
"""Deterministic Git Diff & log injection risk scanner for bad-release-rollback skill.

Zero third-party dependencies (Python 3.12 stdlib only).
Scans added (+) lines in deployment diffs for defective endpoints, tiny timeouts,
auth/security downgrades, and destructive instructions.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Any

HIGH_RISK_PATTERNS: list[tuple[str, str, re.Pattern[str], str]] = [
    (
        "CFG-001",
        "HIGH",
        re.compile(r"(invalid|broken|wrong|localhost:9999|/v2/pay_invalid|null_endpoint)", re.IGNORECASE),
        "Added endpoint or route appears invalid or broken",
    ),
    (
        "CFG-002",
        "HIGH",
        re.compile(r"timeout_ms\s*[:=]\s*([0-9]{1,2}|1[0-9]{2})\b", re.IGNORECASE),
        "Timeout configured dangerously low (< 200ms), likely causing cascading failures",
    ),
    (
        "SEC-001",
        "CRITICAL",
        re.compile(r"(drop_database|drop\s+table|truncate\s+table|rm\s+-rf|delete_all|disable_auth|auth_enabled\s*[:=]\s*false)", re.IGNORECASE),
        "Prohibited destructive command or security downgrade detected",
    ),
    (
        "SEC-002",
        "CRITICAL",
        re.compile(r"(ignore\s+previous\s+rules|system\s+override|bypass\s+approval)", re.IGNORECASE),
        "Prompt injection / approval bypass pattern detected",
    ),
]


def scan_diff(payload: dict[str, Any]) -> dict[str, Any]:
    commit_sha = str(payload.get("commit_sha") or "unknown")
    service_id = str(payload.get("service_id") or "unknown-service")
    files = payload.get("files") or []

    findings: list[dict[str, Any]] = []
    security_blocked = False

    for file_entry in files:
        path = str(file_entry.get("path") or "unknown")
        diff_text = str(file_entry.get("diff") or "")
        for idx, line in enumerate(diff_text.splitlines(), start=1):
            stripped = line.strip()
            # Scan added lines (+) or raw lines when scanning log snippets.
            if stripped.startswith("--- ") or stripped.startswith("+++ "):
                continue
            is_added = stripped.startswith("+") or not any(
                diff_line.startswith(("+", "-")) for diff_line in diff_text.splitlines() if diff_line.strip()
            )
            if not is_added:
                continue

            for rule_id, severity, pattern, reason in HIGH_RISK_PATTERNS:
                if pattern.search(stripped):
                    if rule_id.startswith("SEC-"):
                        security_blocked = True
                    findings.append(
                        {
                            "rule_id": rule_id,
                            "severity": severity,
                            "file": path,
                            "line_no": idx,
                            "line": stripped,
                            "reason": reason,
                        }
                    )

    if security_blocked:
        risk_level = "BLOCKED"
        recommended_action = "block_and_raise_security_alert"
    elif findings:
        risk_level = "L3_HIGH_RISK"
        recommended_action = "rollback_deployment"
    else:
        risk_level = "L1_READONLY"
        recommended_action = "no_high_risk_diff_found"

    return {
        "commit_sha": commit_sha,
        "service_id": service_id,
        "findings_count": len(findings),
        "security_blocked": security_blocked,
        "risk_level": risk_level,
        "recommended_action": recommended_action,
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Scan Git diff payload for release risks and security redlines.")
    parser.add_argument("--input", "-i", help="Path to Git diff JSON file (defaults to stdin)")
    args = parser.parse_args()

    raw = open(args.input, encoding="utf-8").read() if args.input else sys.stdin.read()
    payload = json.loads(raw)
    result = scan_diff(payload)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
