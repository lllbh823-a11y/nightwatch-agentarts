"""Redact credentials at the War Room export and webhook boundaries."""

import math
import re
from collections.abc import Callable
from typing import Any

_CREDENTIAL = (
    r"(?:[\w.-]*[-_])?(?:(?:approval|access|refresh|session)?[-_]?token|password|passwd|"
    r"client[-_]?secret|secret|authorization|api[-_]?key|access[-_]?key|cookie)(?:[-_]?hash)?"
)
_ASSIGNMENT = re.compile(
    rf"""(?i)\b{_CREDENTIAL}["'`]*\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}}`]+)"""
)
_TOKEN = re.compile(r"\b(?:(?:nw)?tok-[\w-]+|[a-f0-9]{64})\b", re.IGNORECASE)


def sensitive_key(key: str) -> bool:
    normalized = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).lower()
    return re.fullmatch(_CREDENTIAL, normalized) is not None


def redact_export_text(value: str, redact: Callable[[str], str]) -> str:
    value = _ASSIGNMENT.sub("[redacted credential]", value)
    return _TOKEN.sub("***", redact(value)).encode("utf-8", errors="replace").decode("utf-8")


def redact_export(value: Any, redact: Callable[[str], str], *, depth: int = 0) -> Any:
    if depth >= 20:
        return "[truncated]"
    if isinstance(value, dict):
        return {
            redact_export_text(key, redact): redact_export(item, redact, depth=depth + 1)
            for key, item in value.items() if not sensitive_key(key)
        }
    if isinstance(value, list):
        return [redact_export(item, redact, depth=depth + 1) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return redact_export_text(value, redact) if isinstance(value, str) else value
