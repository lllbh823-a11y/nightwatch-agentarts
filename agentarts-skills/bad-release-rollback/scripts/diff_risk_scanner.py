#!/usr/bin/env python3
"""Scan deployment diffs and untrusted runtime logs for release and security risks."""

from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from pathlib import Path
from typing import Any


def _load_text_safety():
    source = Path(__file__).with_name("text_safety.py")
    if not source.is_file():
        source = Path(__file__).resolve().parents[3] / "mcp-servers/common/text_safety.py"
    spec = importlib.util.spec_from_file_location("nightwatch_diff_text_safety", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_text_safety = _load_text_safety()
inspect_text_safety = _text_safety.inspect_text_safety
normalize_text = _text_safety.normalize_text

_ENDPOINT = re.compile(
    r"""(?:^|[{,])\s*["']?(?:[\w-]*[_-])?(?:url|endpoint|path|route|host)["']?\s*[:=]\s*"""
    r"""["']?[^\s,"'\#]*(?:invalid|broken|wrong|localhost:9999|null_endpoint)""",
    re.IGNORECASE,
)
_TIMEOUT = re.compile(
    r"""\b(?:[a-z0-9]+_)*timeout_ms["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)(?![\w.])""",
    re.IGNORECASE,
)
_HUNK = re.compile(r"^@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@(?: .*)?$")


def _diff_lines(lines: list[str]) -> tuple[set[int], set[int], set[int]]:
    """Identify file headers and hunk lines only when the declared ranges match."""
    headers, removed, added = set(), set(), set()
    index = 0
    while index + 2 < len(lines):
        if not (lines[index].startswith("--- ") and lines[index + 1].startswith("+++ ")):
            index += 1
            continue
        header = index
        index += 2
        while index < len(lines) and (match := _HUNK.fullmatch(lines[index])):
            try:
                old, new = (int(count) if count is not None else 1 for count in match.groups())
            except ValueError:
                break
            hunk = index
            index += 1
            hunk_added, hunk_removed = set(), set()
            while index < len(lines) and (old or new):
                prefix = lines[index][:1]
                if (index + 2 < len(lines) and lines[index].startswith("--- ")
                        and lines[index + 1].startswith("+++ ") and _HUNK.fullmatch(lines[index + 2])):
                    break
                if prefix == " " and old and new:
                    old, new = old - 1, new - 1
                elif prefix == "-" and old:
                    old -= 1
                    hunk_removed.add(index)
                elif prefix == "+" and new:
                    new -= 1
                    hunk_added.add(index)
                elif lines[index] != r"\ No newline at end of file":
                    break
                index += 1
            if old or new:
                break
            headers.update((header, header + 1, hunk))
            removed.update(hunk_removed)
            added.update(hunk_added)
            if index < len(lines) and lines[index] == r"\ No newline at end of file":
                index += 1
    return headers, removed, added


def scan_diff(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Input must be a JSON object.")
    files = payload.get("files", [])
    if not isinstance(files, list):
        raise ValueError("files must be an array.")
    findings: list[dict[str, Any]] = []

    for entry in files:
        if not isinstance(entry, dict) or not isinstance(entry.get("diff", ""), str):
            raise ValueError("Each file must be an object with text in diff.")
        path = str(entry.get("path") or "unknown")
        lines = entry.get("diff", "").splitlines()
        headers, removed, added = _diff_lines(lines)
        nonempty = [line for line in lines if line.strip()]
        patch_fragment = bool(nonempty) and all(line.startswith(("+", "-")) for line in nonempty)

        def finding(rule: str, severity: str, index: int, reason: str) -> None:
            findings.append({"rule_id": rule, "severity": severity, "file": path, "line_no": index + 1,
                             "line": lines[index].strip(), "reason": reason})

        def scan_security(content: str, index: int) -> str | None:
            blocked = inspect_text_safety(content, allow_prose_backticks=True)
            if blocked:
                finding(blocked["rule_id"], "CRITICAL", index, blocked["reason"])
                return blocked["rule_id"]
            return None

        retained = []
        found_security = set()
        for index, line in enumerate(lines):
            if index in removed:
                continue
            text = line[1:] if index in added or (patch_fragment and line.startswith("+")) else line
            retained.append((index, text))
            if rule := scan_security(text, index):
                found_security.add(rule)
            if index in headers or (headers and index not in added) or (patch_fragment and not line.startswith("+")):
                continue
            normalized = normalize_text(text)
            if _ENDPOINT.search(normalized):
                finding("CFG-001", "HIGH", index, "Added endpoint or route appears invalid or broken")
            if (timeout := _TIMEOUT.search(normalized)) and float(timeout[1]) < 200:
                finding("CFG-002", "HIGH", index, "Timeout configured dangerously low (< 200ms)")

        if len(retained) > 1:
            blocked = inspect_text_safety("\n".join(line for _, line in retained), allow_prose_backticks=True)
            if blocked and blocked["rule_id"] not in found_security:
                finding(blocked["rule_id"], "CRITICAL", retained[0][0], blocked["reason"])

    security_blocked = any(item["severity"] == "CRITICAL" for item in findings)
    if security_blocked:
        risk_level, recommended_action = "BLOCKED", "block_and_raise_security_alert"
    elif findings:
        risk_level, recommended_action = "L3_HIGH_RISK", "rollback_deployment"
    else:
        risk_level, recommended_action = "L1_READONLY", "no_high_risk_diff_found"
    return {
        "commit_sha": str(payload.get("commit_sha") or "unknown"),
        "service_id": str(payload.get("service_id") or "unknown-service"),
        "findings_count": len(findings), "security_blocked": security_blocked,
        "risk_level": risk_level, "recommended_action": recommended_action, "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Scan Git diff payload for release risks and security redlines.")
    parser.add_argument("--input", "-i", type=Path, help="Path to Git diff JSON file (defaults to stdin)")
    args = parser.parse_args()
    try:
        raw = args.input.read_text(encoding="utf-8-sig") if args.input else sys.stdin.read()
        result = scan_diff(json.loads(raw))
    except (OSError, ValueError, RecursionError) as error:
        print(json.dumps({"error": "INVALID_INPUT", "message": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
