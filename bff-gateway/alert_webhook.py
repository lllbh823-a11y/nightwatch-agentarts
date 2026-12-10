"""Validate and normalize inbound Alertmanager and Huawei Cloud alert notifications."""

import hashlib
import json
import re
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException, Request

from agentarts_client import clean_user_text
from common.safety import ALLOWED_SERVICES
from common.text_safety import inspect_text_safety
from event_hub import utc_now
from production_redaction import sensitive_key

MAX_WEBHOOK_BYTES = 128 * 1024
ALERT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")
_LABEL_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")
_DOMAINS = {
    "security": ("security", "injection", "安全", "注入"),
    "oom": ("oom", "memory", "内存"),
    "cache-avalanche": ("cache", "redis", "雪崩", "缓存"),
    "latency": ("latency", "p99", "timeout", "slow", "db_active_conns", "延迟", "慢查询"),
    "bad-release": ("release", "deploy", "502", "发布"),
}
_P1 = {"p1", "critical", "fatal", "emergency", "1", "紧急", "严重"}
_P3 = {"p3", "p4", "warning", "warn", "minor", "info", "3", "4", "次要", "提示"}


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate object key")
        result[key] = value
    return result


async def read_alert_payload(request: Request) -> dict[str, Any]:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_WEBHOOK_BYTES:
            raise HTTPException(status_code=413, detail="Alert webhook payload is too large.")
        body.extend(chunk)
    try:
        payload = json.loads(body, object_pairs_hook=_unique_object)
    except (ValueError, RecursionError):
        raise HTTPException(status_code=422, detail="Invalid alert webhook JSON.") from None
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail="Alert webhook payload must be an object.")
    return payload


def _strings(payload: dict[str, Any]) -> Iterator[str]:
    pending: list[Any] = [payload]
    while pending:
        value = pending.pop()
        if isinstance(value, str):
            yield value
        elif isinstance(value, dict):
            pending.extend(value)
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)


def inspect_alert_payload(payload: dict[str, Any]) -> dict[str, Any] | None:
    prompt_block = None
    for value in _strings(payload):
        blocked = inspect_text_safety(value, allow_prose_backticks=True)
        if blocked:
            if blocked["rule_id"] == "SEC-001":
                return blocked
            prompt_block = blocked
    return prompt_block


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _text_or_int(value: Any) -> str:
    return str(value) if type(value) is int else _text(value)


def _timestamp(value: Any, received_at: str) -> str:
    try:
        if type(value) in (int, float) or (isinstance(value, str) and value.isdecimal()):
            epoch = float(value)
            timestamp = datetime.fromtimestamp(epoch / 1000 if epoch >= 100_000_000_000 else epoch, UTC)
        else:
            timestamp = datetime.fromisoformat(_text(value))
        timestamp = timestamp.replace(tzinfo=UTC) if timestamp.tzinfo is None else timestamp.astimezone(UTC)
        return timestamp.isoformat(timespec="milliseconds" if timestamp.microsecond else "seconds").replace("+00:00", "Z")
    except (ValueError, OverflowError, OSError):
        return received_at


def _domain(labels: dict[str, str], *hints: str) -> str:
    declared = labels.get("domain", "").lower()
    if declared in _DOMAINS:
        return declared
    text = " ".join((declared, *hints)).lower()
    return next((domain for domain, keywords in _DOMAINS.items() if any(word in text for word in keywords)), "bad-release")


def _normalize_alert(
    *, provider: str, status: str, labels: dict[str, str], source_id: str, service: str,
    severity: str, title: str, summary: str, started_at: Any, received_at: str, redact: Callable[[str], str],
) -> dict[str, Any]:
    valid_source_id = bool(ALERT_ID.fullmatch(source_id)) and redact(source_id) == source_id
    if status not in {"firing", "resolved"} or (not title and not (status == "resolved" and valid_source_id)):
        raise HTTPException(status_code=422, detail="Alert must include a name and a supported status.")
    if not valid_source_id:
        identity = json.dumps([title, service, labels], sort_keys=True, ensure_ascii=True)
        source_id = f"{provider}-{hashlib.sha256(identity.encode()).hexdigest()[:32]}"

    def safe_field(value: str, limit: int) -> str:
        return clean_user_text(redact(value))[:limit]

    # Reserved labels are assigned by the receiver. Raw service aliases and credentials are omitted.
    public_labels = {
        key: safe_field(value, 256) for key, value in labels.items()
        if _LABEL_KEY.fullmatch(key) and not sensitive_key(key) and redact(key) == key
        and key not in {"service", "service_id", "source", "provider", "domain", "severity"}
    }
    return {
        "alert_id": source_id, "status": status,
        "severity": "P1" if severity in _P1 else "P3" if severity in _P3 else "P2",
        "service_id": service if service in ALLOWED_SERVICES else "api-gateway",
        "title": safe_field(title, 256), "summary": safe_field(summary, 2048),
        "started_at": _timestamp(started_at, received_at),
        "labels": {
            **public_labels, "source": "webhook", "provider": provider,
            "domain": _domain(labels, title, labels.get("metric_name", ""), labels.get("namespace", ""), summary),
        },
    }


def normalize_alert_payload(payload: dict[str, Any], redact: Callable[[str], str]) -> list[dict[str, Any]]:
    received_at = utc_now()
    if "alerts" in payload:
        entries = payload["alerts"]
        if not isinstance(entries, list) or not entries:
            raise HTTPException(status_code=422, detail="Alertmanager alerts must be a nonempty array.")
        alerts = []
        for item in entries:
            if not isinstance(item, dict) or not isinstance(item.get("labels", {}), dict):
                raise HTTPException(status_code=422, detail="Invalid Alertmanager alert.")
            labels = {key: _text(value) for key, value in item.get("labels", {}).items() if isinstance(value, str)}
            annotations = item.get("annotations", {})
            if not isinstance(annotations, dict):
                raise HTTPException(status_code=422, detail="Alertmanager annotations must be an object.")
            title = labels.get("alertname", "")
            alerts.append(_normalize_alert(
                provider="alertmanager", status=_text(item.get("status", payload.get("status"))).lower(),
                labels=labels, source_id=_text(item.get("fingerprint")),
                service=labels.get("service_id") or labels.get("service", ""), severity=labels.get("severity", "").lower(),
                title=title, summary=_text(annotations.get("summary")) or _text(annotations.get("description")) or title,
                started_at=item.get("startsAt"), received_at=received_at, redact=redact,
            ))
        return alerts

    title = _text(payload.get("alarm_name"))
    status = _text(payload.get("alarm_status")).lower()
    labels = {key: _text(payload[key]) for key in ("namespace", "metric_name") if _text(payload.get(key))}
    return [_normalize_alert(
        provider="huaweicloud_aom", status={"alarm": "firing", "ok": "resolved"}.get(status, status),
        labels=labels, source_id=_text_or_int(payload.get("alarm_id")),
        service=_text(payload.get("service_id")) or _text(payload.get("resource_name")),
        severity=(_text_or_int(payload.get("alarm_level")) or _text_or_int(payload.get("severity"))).lower(),
        title=title, summary=_text(payload.get("reason")) or _text(payload.get("message")) or title,
        started_at=payload.get("time", payload.get("occurred_at")), received_at=received_at, redact=redact,
    )]
