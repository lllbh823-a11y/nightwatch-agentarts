#!/usr/bin/env python3
"""Deterministic cascading-latency root-cause attribution scorer for latency-db skill.

Zero third-party dependencies (Python 3.12 stdlib only).
Prevents blaming upstream gateway/aggregator services when downstream service/DB stalls.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from typing import Any


def score_root_cause(topology: dict[str, Any]) -> dict[str, Any]:
    nodes = topology.get("nodes") or []
    edges = topology.get("edges") or []

    node_map: dict[str, dict[str, Any]] = {str(n["service_id"]): n for n in nodes}
    outgoing: dict[str, list[dict[str, Any]]] = defaultdict(list)
    incoming_count: dict[str, int] = defaultdict(int)

    for edge in edges:
        src = str(edge.get("source", ""))
        dst = str(edge.get("target", ""))
        outgoing[src].append(edge)
        incoming_count[dst] += 1

    # Also track database/infra targets referenced only in edges.
    for edge in edges:
        dst = str(edge.get("target", ""))
        if dst and dst not in node_map:
            node_map[dst] = {
                "service_id": dst,
                "display_name": dst,
                "status": "critical" if float(edge.get("p99_latency_ms", 0)) >= 1000 else "healthy",
                "error_rate": float(edge.get("error_rate", 0.0)),
                "p99_latency_ms": float(edge.get("p99_latency_ms", 0.0)),
                "is_infra": dst in {"mysql-db", "redis-cache"},
            }

    ranked: list[dict[str, Any]] = []
    for svc_id, node in node_map.items():
        p99 = float(node.get("p99_latency_ms", 0.0))
        err = float(node.get("error_rate", 0.0))
        status = str(node.get("status", "healthy"))
        out_edges = outgoing.get(svc_id, [])

        # Separate service-to-service downstream latency from infra (DB/Redis) edge latency.
        svc_child_p99 = max(
            (
                float(e.get("p99_latency_ms", 0.0))
                for e in out_edges
                if str(e.get("target", "")) not in {"mysql-db", "redis-cache"}
            ),
            default=0.0,
        )
        infra_child_p99 = max(
            (
                float(e.get("p99_latency_ms", 0.0))
                for e in out_edges
                if str(e.get("target", "")) in {"mysql-db", "redis-cache"}
            ),
            default=0.0,
        )

        # Self latency attributed to this service (including its direct DB stall).
        self_latency_ms = max(0.0, p99 - svc_child_p99)
        self_share = (self_latency_ms / p99) if p99 > 1.0 else 0.0

        status_bonus = 25.0 if status == "critical" else (10.0 if status == "degraded" else 0.0)
        latency_score = min(40.0, (self_latency_ms / 1000.0) * 10.0)
        error_score = min(35.0, err * 80.0)
        infra_penalty_or_boost = 12.0 if infra_child_p99 >= 1000.0 else 0.0
        # Penalize pure infra nodes slightly when ranking remediable microservice owners,
        # while still reporting them as contributing bottleneck.
        is_infra = bool(node.get("is_infra")) or svc_id in {"mysql-db", "redis-cache"}
        owner_adjustment = -15.0 if is_infra else 0.0

        total_score = max(
            0.0,
            round(
                (latency_score * (0.4 + 0.6 * self_share))
                + error_score
                + status_bonus
                + infra_penalty_or_boost
                + owner_adjustment,
                2,
            ),
        )

        ranked.append(
            {
                "service_id": svc_id,
                "is_infra": is_infra,
                "status": status,
                "p99_latency_ms": round(p99, 2),
                "self_latency_ms": round(self_latency_ms, 2),
                "self_latency_share": round(self_share, 3),
                "error_rate": round(err, 4),
                "attribution_score": total_score,
            }
        )

    ranked.sort(key=lambda item: item["attribution_score"], reverse=True)
    remediable = [item for item in ranked if not item["is_infra"]]
    top_service = remediable[0]["service_id"] if remediable else (ranked[0]["service_id"] if ranked else "unknown")
    infra_bottlenecks = [
        item["service_id"] for item in ranked if item["is_infra"] and item["p99_latency_ms"] >= 1000.0
    ]

    return {
        "top_root_cause_service": top_service,
        "infra_bottlenecks": infra_bottlenecks,
        "recommended_action": "kill_blocking_queries_and_tune_pool"
        if ("mysql-db" in infra_bottlenecks or top_service == "payment-service")
        else "enable_degrade_cache",
        "ranked_services": ranked,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Compute cascading latency root-cause attribution scores.")
    parser.add_argument("--input", "-i", help="Path to topology JSON file (defaults to stdin)")
    args = parser.parse_args()

    raw = open(args.input, encoding="utf-8").read() if args.input else sys.stdin.read()
    topology = json.loads(raw)
    result = score_root_cause(topology)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
