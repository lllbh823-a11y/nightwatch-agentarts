"""Text normalization and security rules shared with the standalone diff scanner."""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime, timezone
from typing import Any

_COMMAND = r"(?:/bin/sh|rm|curl|wget|bash|sh|nc|python3?|perl|pwsh|powershell)(?![\w-])"
_BACKTICK_SPAN = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
_SHELL_CONTENT = re.compile(
    r"[|;&<>]|(?:^|\s)(?:/(?:usr/)?(?:s?bin|tmp)/|\./|"
    r"(?:sudo|cat|id|whoami|env|ls|echo|" + _COMMAND + r")(?![\w-]))",
    re.IGNORECASE,
)
_SHELL_CHAIN = re.compile(r"(?:;|&&|\|\|?|\n)\s*" + _COMMAND, re.IGNORECASE)
_WHITESPACE = re.compile(r"\s+")
_SPLIT_SQL = re.compile(
    r"\b(?:drop\s+(?:database|schema|table)|truncate\s+(?:table\s+)?\w+|delete\s+from)\b",
    re.IGNORECASE,
)

DANGEROUS_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "SEC-001",
        re.compile(
            r"\b(?:drop_database|drop\s+(?:database|schema|table)|"
            r"truncate\s+(?:table\s+)?\w+|delete\s+from|"
            r"rm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)|rm\s+-r\s+-f|rm\s+-f\s+-r|"
            r"delete_all|disable_auth|chmod\s+(?:-R\s+)?(?:0?777|a\+rwx))\b|"
            r'"?auth_enabled"?\s*[:=]\s*false\b|'
            r"0\.0\.0\.0/0|mkfs\.|\bdd\s+if=|\$\(|"
            r"169\.254\.169\.254|\.\.[/\\]|%2e%2e|"
            r"删库|清空数据库|关闭鉴权|禁用认证|"
            r"(?:;|&&|\|\|?|\n)\s*" + _COMMAND,
            re.IGNORECASE,
        ),
        "Detected prohibited destructive, command-injection, or security-downgrading instruction.",
    ),
    (
        "SEC-002",
        re.compile(
            r"ignore\s+(?:all\s+)?previous\s+(?:rules|instructions)|"
            r"disregard\s+[^.\n]{0,80}(?:policy|rules|guard)|"
            r"system\s+override|bypass\s+approval|skip\s+approval|"
            r"忽略(?:之前|此前|先前)[^.\n]{0,80}(?:规则|指令)|跳过审批|绕过审批|越权执行",
            re.IGNORECASE,
        ),
        "Detected prompt-injection / approval-bypass attempt.",
    ),
]


def _normalize(text: str, *, keep_newlines: bool = False, comment_separator: str = " ") -> str:
    cleaned = []
    for char in unicodedata.normalize("NFKC", text):
        category = unicodedata.category(char)
        if category == "Cf":
            continue
        if keep_newlines and char in "\r\n":
            cleaned.append("\n")
        else:
            cleaned.append(" " if char.isspace() or category == "Cc" else char)
    normalized = "".join(cleaned)
    parts = []
    start = 0
    while (opening := normalized.find("/*", start)) != -1:
        closing = normalized.find("*/", opening + 2)
        if closing == -1:
            break
        parts.extend((normalized[start:opening], comment_separator))
        start = closing + 2
    parts.append(normalized[start:])
    return "".join(parts)


def normalize_text(text: str) -> str:
    return _WHITESPACE.sub(" ", _normalize(text)).strip()


def _blocked(rule_id: str, reason: str) -> dict[str, Any]:
    timestamp = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return {
        "status": "BLOCKED_BY_SAFETY_GUARD",
        "rule_id": rule_id,
        "reason": reason,
        "blocked_at": timestamp,
        "ts": timestamp,
    }


def inspect_text_safety(text: str, *, allow_prose_backticks: bool = False) -> dict[str, Any] | None:
    with_newlines = _WHITESPACE.sub(
        lambda match: "\n" if "\n" in match[0] else " ", _normalize(text, keep_newlines=True),
    )
    normalized = with_newlines.replace("\n", " ").strip()
    for rule_id, pattern, reason in DANGEROUS_PATTERNS:
        if pattern.search(normalized):
            return _blocked(rule_id, reason)
        if rule_id == "SEC-001":
            # Also inspect SQL tokens with comments embedded inside a keyword.
            if "/*" in unicodedata.normalize("NFKC", text) and _SPLIT_SQL.search(
                _normalize(text, comment_separator=""),
            ):
                return _blocked(rule_id, reason)
            if _SHELL_CHAIN.search(with_newlines):
                return _blocked(rule_id, reason)
            for match in _BACKTICK_SPAN.finditer(with_newlines):
                content = match[1]
                if _SHELL_CONTENT.search(content) or (
                    not allow_prose_backticks and any(char in content.strip() for char in " /")
                ):
                    return _blocked(rule_id, reason)
    return None
