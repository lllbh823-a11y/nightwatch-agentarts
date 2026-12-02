"""SQLite backing store for the gateway's single-process state."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from threading import RLock
from typing import Any


class StateStore:
    """Commit small WAL transactions before exposing changes to callers."""

    def __init__(self, path: str | Path = "") -> None:
        self.path = str(path) or ":memory:"
        self._lock = RLock()
        self._db: sqlite3.Connection | None = None
        self.open()

    def open(self) -> None:
        with self._lock:
            if self._db is not None:
                return
            if self.path != ":memory:":
                Path(self.path).parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(self.path, check_same_thread=False)
            try:
                db.execute("PRAGMA busy_timeout=5000")
                db.execute("PRAGMA journal_mode=WAL")
                db.execute("PRAGMA synchronous=NORMAL")
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS approvals (
                        id TEXT PRIMARY KEY, payload TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS incidents (
                        id TEXT PRIMARY KEY, payload TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS events (
                        incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
                        seq INTEGER NOT NULL,
                        event TEXT NOT NULL,
                        data_json TEXT NOT NULL,
                        ts TEXT NOT NULL,
                        structural INTEGER NOT NULL,
                        PRIMARY KEY (incident_id, seq)
                    );
                    CREATE TABLE IF NOT EXISTS security_audits (
                        id INTEGER PRIMARY KEY, payload TEXT NOT NULL
                    );
                """)
                db.execute("PRAGMA foreign_keys=ON")
            except BaseException:
                db.close()
                raise
            self._db = db

    @property
    def db(self) -> sqlite3.Connection:
        if self._db is None:
            raise RuntimeError("State store is closed")
        return self._db

    def close(self) -> None:
        with self._lock:
            if self._db is not None:
                self._db.close()
                self._db = None

    def load(self) -> tuple[list[dict], list[dict], list[dict]]:
        with self._lock:
            db = self.db
            tickets = [json.loads(row[0]) for row in db.execute("SELECT payload FROM approvals ORDER BY rowid")]
            incidents = {
                key: {**json.loads(payload), "events": []}
                for key, payload in db.execute("SELECT id, payload FROM incidents ORDER BY rowid")
            }
            for key, seq, event, payload, ts, structural in db.execute(
                "SELECT incident_id, seq, event, data_json, ts, structural FROM events ORDER BY seq"
            ):
                incidents[key]["events"].append({
                    **json.loads(payload), "seq": seq, "event": event, "ts": ts, "structural": bool(structural),
                })
            audits = [json.loads(row[0]) for row in db.execute("SELECT payload FROM security_audits ORDER BY id")]
            return tickets, list(incidents.values()), audits

    def save(
        self,
        *,
        incident: dict[str, Any] | None = None,
        ticket: dict[str, Any] | None = None,
        event: dict[str, Any] | None = None,
        discard_event: int | None = None,
        audit: dict[str, Any] | None = None,
    ) -> None:
        with self._lock, self.db as db:
            if ticket is not None:
                db.execute(
                    "INSERT INTO approvals VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                    (ticket["approval_id"], json.dumps(ticket)),
                )
            if incident is not None:
                incident_id = incident["incident_id"]
                record = {k: v for k, v in incident.items() if k not in {"events", "started_mono"}}
                db.execute(
                    "INSERT INTO incidents VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                    (incident_id, json.dumps(record)),
                )
                if discard_event is not None:
                    db.execute("DELETE FROM events WHERE incident_id=? AND seq=?", (incident_id, discard_event))
                if event is not None:
                    payload = {k: event[k] for k in ("data", "parts") if k in event}
                    db.execute(
                        "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)",
                        (incident_id, event["seq"], event["event"], json.dumps(payload), event["ts"], event["structural"]),
                    )
            if audit is not None:
                db.execute("INSERT INTO security_audits (payload) VALUES (?)", (json.dumps(audit),))
                db.execute("DELETE FROM security_audits WHERE id <= (SELECT max(id)-200 FROM security_audits)")

    def delete_incident(self, incident_id: str) -> None:
        with self._lock, self.db as db:
            db.execute("DELETE FROM incidents WHERE id=?", (incident_id,))

    def invalidate_approvals(self) -> None:
        with self._lock, self.db as db:
            db.execute("DELETE FROM approvals")
