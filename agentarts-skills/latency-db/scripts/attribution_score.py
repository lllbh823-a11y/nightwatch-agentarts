#!/usr/bin/env python3
"""Score cascading latency and attribute downstream bottlenecks."""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from math import isfinite
from pathlib import Path
from typing import Any

_INFRA = {"mysql-db", "redis-cache"}


def _measurement(item: dict[str, Any], name: str, maximum: float = float("inf")) -> float:
    value = item.get(name, 0)
    try:
        number = float(value) if type(value) is not bool else float("nan")
    except (TypeError, ValueError, OverflowError):
        number = float("nan")
    if not isfinite(number) or not 0 <= number <= maximum:
        raise ValueError(f"Invalid {name}.")
    return number


def _components(graph: dict[str, set[str]]) -> dict[str, str]:
    """Find strongly connected components without using Python's recursion stack."""
    reverse = {node: set() for node in graph}
    for node, targets in graph.items():
        for target in targets:
            reverse[target].add(node)
    visited, order = set(), []
    for node in graph:
        if node in visited:
            continue
        visited.add(node)
        stack = [(node, iter(graph[node]))]
        while stack:
            current, targets = stack[-1]
            target = next(targets, None)
            if target is None:
                order.append(current)
                stack.pop()
            elif target not in visited:
                visited.add(target)
                stack.append((target, iter(graph[target])))

    groups = {}
    for node in reversed(order):
        if node in groups:
            continue
        groups[node] = node
        pending = [node]
        while pending:
            for source in reverse[pending.pop()]:
                if source not in groups:
                    groups[source] = node
                    pending.append(source)
    return groups


def score_root_cause(topology: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(topology, dict):
        raise ValueError("Input must be a JSON object.")
    nodes, edges = topology.get("nodes", []), topology.get("edges", [])
    if not isinstance(nodes, list) or not isinstance(edges, list):
        raise ValueError("nodes and edges must be arrays.")

    node_map = {}
    for node in nodes:
        if not isinstance(node, dict):
            raise ValueError("Each node must be a JSON object.")
        p99 = _measurement(node, "p99_latency_ms")
        error_rate = _measurement(node, "error_rate", 1.0)
        service_id = node.get("service_id")
        if isinstance(service_id, str) and service_id.strip():
            node_map[service_id] = (p99, error_rate, node.get("status", "healthy"),
                                    bool(node.get("is_infra")) or service_id in _INFRA)

    observed_nodes = bool(node_map)
    explicit_nodes = set(node_map)
    outgoing = defaultdict(list)
    for edge in edges:
        if not isinstance(edge, dict):
            raise ValueError("Each edge must be a JSON object.")
        p99 = _measurement(edge, "p99_latency_ms")
        error_rate = _measurement(edge, "error_rate", 1.0)
        source, target = edge.get("source"), edge.get("target")
        if not isinstance(source, str) or not isinstance(target, str) or not source or not target or source == target:
            continue
        outgoing[source].append((target, p99))
        if target in _INFRA and target not in explicit_nodes:
            old_p99, old_error, _, _ = node_map.get(target, (0.0, 0.0, "healthy", True))
            peak_p99 = max(old_p99, p99)
            node_map[target] = (peak_p99, max(old_error, error_rate),
                                "critical" if peak_p99 >= 1000 else "healthy", True)

    graph = {node: {target for target, _ in outgoing[node] if target in node_map} for node in node_map}
    groups = _components(graph)
    ranked = []
    for service_id, (p99, error_rate, status, is_infra) in node_map.items():
        svc_child_p99 = 0.0
        infra_child_p99 = 0.0
        for target, latency in outgoing[service_id]:
            target_node = node_map.get(target)
            if target_node and target_node[3]:
                infra_child_p99 = max(infra_child_p99, latency)
            elif groups.get(target) != groups[service_id]:
                svc_child_p99 = max(svc_child_p99, latency)

        self_latency = max(0.0, p99 - svc_child_p99)
        self_share = self_latency / p99 if p99 > 1.0 else 0.0
        status_bonus = 25.0 if status == "critical" else (10.0 if status == "degraded" else 0.0)
        latency_score = min(40.0, self_latency / 100.0)
        error_score = min(35.0, error_rate * 80.0)
        infra_boost = 12.0 if infra_child_p99 >= 1000.0 else 0.0
        owner_adjustment = -15.0 if is_infra else 0.0
        total_score = max(0.0, round(
            latency_score * (0.4 + 0.6 * self_share) + error_score + status_bonus + infra_boost + owner_adjustment, 2,
        ))
        ranked.append({
            "service_id": service_id, "is_infra": is_infra, "status": status,
            "p99_latency_ms": round(p99, 2), "self_latency_ms": round(self_latency, 2),
            "self_latency_share": round(self_share, 3), "error_rate": round(error_rate, 4),
            "attribution_score": total_score,
        })

    ranked.sort(key=lambda item: (-item["attribution_score"], -item["self_latency_ms"], item["service_id"]))
    candidates = [item for item in ranked if item["attribution_score"] >= 5.0]
    selected = next((item for item in candidates if not item["is_infra"]), candidates[0] if candidates else None)
    top_service = selected["service_id"] if observed_nodes and selected else None
    infra_bottlenecks = [item["service_id"] for item in ranked if item["is_infra"] and item["p99_latency_ms"] >= 1000.0]
    if top_service is None:
        action = "no_action_required"
    elif "mysql-db" in infra_bottlenecks or top_service == "payment-service":
        action = "kill_blocking_queries_and_tune_pool"
    else:
        action = "enable_degrade_cache"
    return {
        "top_root_cause_service": top_service, "infra_bottlenecks": infra_bottlenecks,
        "recommended_action": action, "ranked_services": ranked,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Compute cascading latency root-cause attribution scores.")
    parser.add_argument("--input", "-i", type=Path, help="Path to topology JSON file (defaults to stdin)")
    args = parser.parse_args()
    try:
        raw = args.input.read_text(encoding="utf-8-sig") if args.input else sys.stdin.read()
        result = score_root_cause(json.loads(raw))
        print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    except (OSError, ValueError, RecursionError) as error:
        print(json.dumps({"error": "INVALID_INPUT", "message": str(error)}, ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
