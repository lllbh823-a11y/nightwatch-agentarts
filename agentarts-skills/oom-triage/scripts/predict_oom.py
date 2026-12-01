#!/usr/bin/env python3
"""Deterministic OLS memory leak & ETA-to-OOM predictor for AgentArts oom-triage skill.

Zero third-party dependencies (Python 3.12 stdlib only).
Reads JSON from --input file or stdin and prints structured JSON to stdout.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from typing import Any


def _parse_ts(ts: str) -> float:
    cleaned = ts.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    return datetime.fromisoformat(cleaned).timestamp()


def predict_oom(payload: dict[str, Any]) -> dict[str, Any]:
    points = payload.get("points") or []
    limit_mb = float(payload.get("memory_limit_mb") or payload.get("threshold") or 512.0)
    service_id = str(payload.get("service_id") or "unknown-service")

    if len(points) < 2:
        current_mb = float(points[-1]["value"]) if points else 0.0
        return {
            "service_id": service_id,
            "memory_limit_mb": round(limit_mb, 2),
            "current_mb": round(current_mb, 2),
            "utilization_pct": round((current_mb / limit_mb) * 100.0, 2) if limit_mb > 0 else 0.0,
            "slope_mb_per_min": 0.0,
            "r_squared": 0.0,
            "eta_oom_minutes": None,
            "leak_detected": False,
            "severity": "INSUFFICIENT_DATA",
            "risk_level": "L1_READONLY",
            "recommended_action": "collect_more_samples",
        }

    parsed = sorted(
        ((_parse_ts(str(p["ts"])), float(p["value"])) for p in points),
        key=lambda item: item[0],
    )
    t0 = parsed[0][0]
    xs = [(t - t0) / 60.0 for t, _ in parsed]
    ys = [v for _, v in parsed]

    n = len(xs)
    mean_x = sum(xs) / n
    mean_y = sum(ys) / n
    sxx = sum((x - mean_x) ** 2 for x in xs)
    sxy = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys))
    syy = sum((y - mean_y) ** 2 for y in ys)

    slope = (sxy / sxx) if sxx > 1e-9 else 0.0
    intercept = mean_y - slope * mean_x

    if syy > 1e-9:
        ss_res = sum((y - (slope * x + intercept)) ** 2 for x, y in zip(xs, ys))
        r_squared = max(0.0, min(1.0, 1.0 - ss_res / syy))
    else:
        r_squared = 0.0

    current_mb = ys[-1]
    utilization_pct = (current_mb / limit_mb) * 100.0 if limit_mb > 0 else 0.0
    remaining_mb = max(0.0, limit_mb - current_mb)

    if slope > 0.5:
        eta_oom_minutes: float | None = round(remaining_mb / slope, 2)
    else:
        eta_oom_minutes = None

    leak_detected = slope >= 2.0 and r_squared >= 0.75

    if utilization_pct >= 90.0 or (eta_oom_minutes is not None and eta_oom_minutes <= 10.0):
        severity = "CRITICAL"
        risk_level = "L2_LOW_RISK"
        recommended_action = "restart_service_with_mem_cap"
    elif utilization_pct >= 80.0 or (leak_detected and eta_oom_minutes is not None and eta_oom_minutes <= 30.0):
        severity = "HIGH"
        risk_level = "L2_LOW_RISK"
        recommended_action = "restart_service_with_mem_cap"
    elif leak_detected:
        severity = "MEDIUM"
        risk_level = "L1_READONLY"
        recommended_action = "capture_heap_profile_and_monitor"
    else:
        severity = "NORMAL"
        risk_level = "L1_READONLY"
        recommended_action = "no_action_required"

    return {
        "service_id": service_id,
        "memory_limit_mb": round(limit_mb, 2),
        "current_mb": round(current_mb, 2),
        "utilization_pct": round(utilization_pct, 2),
        "slope_mb_per_min": round(slope, 3),
        "r_squared": round(r_squared, 4),
        "eta_oom_minutes": eta_oom_minutes,
        "leak_detected": leak_detected,
        "severity": severity,
        "risk_level": risk_level,
        "recommended_action": recommended_action,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Predict OOM ETA using OLS regression.")
    parser.add_argument("--input", "-i", help="Path to JSON input file (defaults to stdin)")
    args = parser.parse_args()

    raw = open(args.input, encoding="utf-8").read() if args.input else sys.stdin.read()
    payload = json.loads(raw)
    result = predict_oom(payload)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
