"""Bounded in-memory approval tickets for standalone Action MCP."""

from __future__ import annotations

import hmac
import json
import os
import time
import uuid
from copy import deepcopy
from threading import RLock
from typing import Any

DEFAULT_APPROVAL_TTL_SEC = 600
MAX_APPROVAL_TICKETS = 1000


def _approval_ttl(value: int | None = None) -> int:
    try:
        return max(1, int(os.getenv("APPROVAL_TOKEN_TTL_SEC", str(DEFAULT_APPROVAL_TTL_SEC)) if value is None else value))
    except (TypeError, ValueError, OverflowError):
        return DEFAULT_APPROVAL_TTL_SEC


class InMemoryApprovalStore:
    """Local, bounded approval store for standalone Action MCP."""

    def __init__(self, ttl_sec: int | None = None) -> None:
        self.tickets: dict[str, dict[str, Any]] = {}
        self.ttl_sec = _approval_ttl(ttl_sec)
        self._lock = RLock()

    def _now(self) -> float:
        return time.monotonic()

    def _prune(self, now: float, *, keep: str | None = None) -> None:
        for approval_id, ticket in list(self.tickets.items()):
            if approval_id != keep and (ticket["consumed"] or now - ticket["issued_at"] >= ticket["ttl_sec"]):
                del self.tickets[approval_id]

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            now = self._now()
            self._prune(now)
            if len(self.tickets) >= MAX_APPROVAL_TICKETS:
                del self.tickets[next(iter(self.tickets))]
            approval_id = f"apr-{uuid.uuid4().hex[:8]}"
            self.tickets[approval_id] = {
                **deepcopy(payload), "approval_id": approval_id, "status": "PENDING",
                "token": None, "consumed": False, "issued_at": now, "ttl_sec": self.ttl_sec,
            }
        return {"approval_id": approval_id, "status": "PENDING_APPROVAL"}

    def approve_for_test(self, approval_id: str, ttl_sec: int | None = None) -> str:
        with self._lock:
            now = self._now()
            self._prune(now)
            ticket = self.tickets[approval_id]
            token = f"tok-{uuid.uuid4().hex}"
            ticket.update(status="APPROVED", token=token, issued_at=now,
                          ttl_sec=self.ttl_sec if ttl_sec is None else _approval_ttl(ttl_sec))
            return token

    def verify_and_consume(
        self,
        approval_id: str,
        approval_token: str,
        service_id: str,
        action_type: str,
        params: dict[str, Any] | None = None,
    ) -> tuple[bool, str]:
        with self._lock:
            now = self._now()
            self._prune(now, keep=approval_id)
            ticket = self.tickets.get(approval_id)
            if ticket is None:
                return False, "Unknown approval_id."
            if ticket["consumed"]:
                del self.tickets[approval_id]
                return False, "Approval token has already been consumed (replay blocked)."
            if now - ticket["issued_at"] >= ticket["ttl_sec"]:
                del self.tickets[approval_id]
                return False, "Approval token has expired."
            if ticket["status"] != "APPROVED":
                return False, "Approval ticket is not approved."
            if not hmac.compare_digest(ticket["token"].encode(), approval_token.encode()):
                return False, "Invalid approval_token."
            if ticket["service_id"] != service_id or ticket["action_type"] != action_type:
                return False, "Approval token scope mismatch (service_id or action_type altered)."
            if params is not None and json.dumps(ticket.get("params", {}), sort_keys=True) != json.dumps(params, sort_keys=True):
                return False, "Approval token scope mismatch (params altered)."
            ticket.update(consumed=True, token=None)
            return True, "ok"
