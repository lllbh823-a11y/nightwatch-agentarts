"""War Room incident events, replay, and SSE encoding."""

from __future__ import annotations

import asyncio
import json
import time
from collections import OrderedDict, deque
from datetime import datetime, timezone
from typing import Any

from state_store import StateStore

TERMINAL_INCIDENT_STATUSES = {
    "RESOLVED", "REJECTED", "BLOCKED", "BLOCKED_BY_SAFETY_GUARD", "NO_ACTIVE_ALERT",
    "REMEDIATION_FAILED", "FAILED", "COMPLETED", "EXPIRED", "RESET",
}
STRUCTURAL_EVENTS = {
    "agent_stage", "mcp_call", "mcp_result", "skill_loaded", "rag_hit", "sandbox_calc",
    "safety_blocked", "approval_required", "incident_resolved",
}
CRITICAL_EVENTS = {"approval_required", "incident_resolved", "safety_blocked", "agent_stage"}
SSE_HEADERS = {"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"}
KEEPALIVE = ": keepalive\n\n"
KEEPALIVE_SEC = 15.0
MAX_WEBHOOK_ALERTS = 50


def utc_now(epoch: float | None = None) -> str:
    return datetime.fromtimestamp(time.time() if epoch is None else epoch, timezone.utc).isoformat(
        timespec="seconds",
    ).replace("+00:00", "Z")


def format_sse(event: str, data: dict[str, Any], seq: int) -> str:
    return f"id: {seq}\nevent: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def event_frame(item: dict[str, Any]) -> str:
    return format_sse(item["event"], item["data"], item["seq"])


def domain_to_kb_domain(domain: str) -> str:
    mapping = {
        "bad-release": "bad-release",
        "latency": "latency-db",
        "oom": "oom-triage",
        "cache-avalanche": "cache-avalanche",
        "security": "security-guard",
        "repeat-postmortem": "bad-release",
    }
    return mapping.get(domain, domain or "bad-release")


class EventSubscription:
    """Bound live deltas and retain structural events under backpressure."""

    def __init__(self, maxsize: int) -> None:
        self.maxsize = maxsize
        self._items: deque[dict[str, Any]] = deque()
        self._ready = asyncio.Event()

    def empty(self) -> bool:
        return not self._items

    def qsize(self) -> int:
        return len(self._items)

    def wake(self) -> None:
        self._ready.set()

    def put(self, item: dict[str, Any]) -> None:
        if len(self._items) >= self.maxsize:
            candidate = next((i for i in self._items if i["event"] == "thought_delta"), None)
            if candidate is None:
                candidate = next((i for i in self._items if i["event"] not in CRITICAL_EVENTS), None)
            if candidate is not None:
                self._items.remove(candidate)
            elif item["event"] not in CRITICAL_EVENTS:
                return
        self._items.append(item)
        self.wake()

    async def get(self) -> dict[str, Any] | None:
        await self._ready.wait()
        item = self._items.popleft() if self._items else None
        if not self._items:
            self._ready.clear()
        return item


class IncidentEventHub:
    """Own incident state and broadcast live events from the BFF event loop."""

    def __init__(
        self, store: StateStore | None = None, incidents: list[dict] | None = None,
        audits: list[dict] | None = None, *, incident_limit: int = 200, queue_size: int = 200,
    ) -> None:
        self.store = store or StateStore()
        self.incidents = OrderedDict(
            (inc["incident_id"], inc) for inc in sorted(incidents or [], key=lambda inc: inc["touched_wall"])
        )
        self.audit_events: deque[dict[str, Any]] = deque(audits or [], maxlen=200)
        self.webhook_alerts: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self.subscribers: dict[str, list[EventSubscription]] = {}
        self.latest_incident_id = next(reversed(self.incidents), None)
        self.incident_limit = incident_limit
        self.queue_size = queue_size
        self.active: set[str] = set()

    def ingest_webhook_alerts(self, alerts: list[dict[str, Any]]) -> None:
        for alert in alerts:
            alert_id = alert["alert_id"]
            if alert["status"] == "resolved":
                self.webhook_alerts.pop(alert_id, None)
                continue
            self.webhook_alerts[alert_id] = alert
            self.webhook_alerts.move_to_end(alert_id)
            if len(self.webhook_alerts) > MAX_WEBHOOK_ALERTS:
                self.webhook_alerts.popitem(last=False)

    def merge_active_alerts(self, arena_alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        arena_ids = {alert.get("alert_id") for alert in arena_alerts}
        return [*arena_alerts, *(alert for key, alert in self.webhook_alerts.items() if key not in arena_ids)]

    def ensure(self, incident_id: str, *, mode: str = "demo") -> dict[str, Any]:
        if incident_id not in self.incidents:
            now = time.time()
            self.incidents[incident_id] = {
                "incident_id": incident_id,
                "mode": mode,
                "status": "ANALYZING",
                "started_wall": now,
                "touched_wall": now,
                "started_at": utc_now(now),
                "resolved_at": None,
                "root_cause_service": None,
                "domain": None,
                "before": None,
                "after": None,
                "mttr_sec": None,
                "seq": 0,
                "stages": {},
                "events": [],
            }
            self.save(self.incidents[incident_id])
        return self.incidents[incident_id]

    def save(self, record: dict[str, Any], *, ticket: dict | None = None) -> None:
        self.store.save(incident=record, ticket=ticket)
        for queue in self.subscribers.get(record["incident_id"], []):
            queue.wake()
        self.prune()

    def audit(self, data: dict[str, Any]) -> None:
        item = {**data, "ts": utc_now()}
        self.store.save(audit=item)
        self.audit_events.append(item)

    def prune(self) -> None:
        terminals = [
            key for key, inc in self.incidents.items()
            if inc["status"] in TERMINAL_INCIDENT_STATUSES and key not in self.active
        ]
        for key in terminals[:-self.incident_limit]:
            self.store.delete_incident(key)
            del self.incidents[key]
        if self.latest_incident_id not in self.incidents:
            self.latest_incident_id = next(reversed(self.incidents), None)

    def publish(
        self, incident_id: str, event: str, data: dict[str, Any], *, ticket: dict | None = None,
    ) -> dict[str, Any] | None:
        target_id = incident_id or self.latest_incident_id
        if not target_id:
            return None
        record = self.ensure(target_id)
        stages = record["stages"].copy()
        if event == "agent_stage":
            engine = record["mode"] if record["mode"] in {"agentarts", "demo_fallback"} else "demo"
            data = {**data, "engine_mode": engine}
            if data["status"] == "running":
                stages[data["stage"]] = data["agent_name"]
            elif data["status"] == "done":
                stages.pop(data["stage"], None)
        now = time.time()
        metadata = {"seq": record["seq"] + 1, "stages": stages, "touched_wall": now}
        live = {
            "seq": metadata["seq"], "event": event, "data": data, "ts": utc_now(now),
            "structural": event in STRUCTURAL_EVENTS,
        }

        events = record["events"]
        previous = events[-1] if events else None
        stored = live
        removed = None
        if (
            event == "thought_delta" and isinstance(data.get("text"), str) and previous
            and previous["event"] == event and previous["data"].get("stage") == data.get("stage")
            and isinstance(previous["data"].get("text"), str)
            and {k: v for k, v in previous["data"].items() if k != "text"}
            == {k: v for k, v in data.items() if k != "text"}
            and len(previous.get("parts", ())) < 64 and len(previous["data"]["text"]) < 16384
        ):
            parts = previous.get("parts") or [[previous["seq"], previous["data"]["text"]]]
            stored = {
                **live, "data": {**data, "text": previous["data"]["text"] + data["text"]},
                "parts": [*parts, [live["seq"], data["text"]]],
            }
            removed = previous
        elif not live["structural"]:
            nonstructural = [item for item in events if not item["structural"]]
            if len(nonstructural) >= 300:
                removed = nonstructural[0]

        self.store.save(
            incident={**record, **metadata}, event=stored,
            discard_event=removed["seq"] if removed else None, ticket=ticket,
        )
        record.update(metadata)
        self.incidents.move_to_end(target_id)
        if removed is not None:
            events.remove(removed)
        events.append(stored)
        for queue in self.subscribers.get(target_id, []):
            queue.put(live)
        return live

    def replay(self, record: dict[str, Any], after_seq: int) -> list[dict[str, Any]]:
        replay = []
        for item in record["events"]:
            if item["seq"] <= after_seq:
                continue
            if "parts" in item and item["parts"][0][0] <= after_seq:
                text = "".join(text for seq, text in item["parts"] if seq > after_seq)
                item = {**item, "data": {**item["data"], "text": text}}
            replay.append(item)
        return replay

    def close_stages(self, record: dict[str, Any]) -> list[str]:
        return [
            self.emit(record["incident_id"], "agent_stage", {
                "stage": stage, "agent_name": agent, "status": "done", "ts": utc_now(),
            })
            for stage, agent in list(record["stages"].items())
        ]

    def subscribe(self, incident_id: str) -> EventSubscription:
        queue = EventSubscription(self.queue_size)
        self.subscribers.setdefault(incident_id, []).append(queue)
        return queue

    def unsubscribe(self, incident_id: str, queue: EventSubscription) -> None:
        subs = self.subscribers[incident_id]
        subs.remove(queue)
        if not subs:
            del self.subscribers[incident_id]

    def emit(self, incident_id: str, event: str, data: dict[str, Any]) -> str:
        return event_frame(self.publish(incident_id, event, data))
