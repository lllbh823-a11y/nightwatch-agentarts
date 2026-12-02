#!/usr/bin/env python3
"""Estimate memory growth and time to OOM using ordinary least squares."""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from math import fsum, isfinite, sqrt
from pathlib import Path
from typing import Any


def _parse_ts(ts: Any) -> datetime:
    if not isinstance(ts, str):
        raise ValueError("Sample timestamp must be an ISO 8601 string.")
    parsed = datetime.fromisoformat(ts.strip().replace("Z", "+00:00"))
    return parsed.astimezone(timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _number(value: Any, *, limit: bool = False) -> float:
    message = "Memory limit must be finite and positive." if limit else "Memory samples must be finite and non-negative."
    if type(value) is bool:
        raise ValueError(message)
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError) as error:
        raise ValueError(message) from error
    if not isfinite(result) or result < 0 or (limit and result == 0):
        raise ValueError(message)
    return result


def _average(values: list[float]) -> float:
    scale = max(values)
    return scale * (fsum(value / scale for value in values) / len(values)) if scale else 0.0


def _fit(samples: list[tuple[datetime, float]], span_minutes: float) -> tuple[float, float]:
    if not span_minutes:
        return 0.0, 0.0
    scale = max(value for _, value in samples)
    if not scale:
        return 0.0, 0.0
    start = samples[0][0]
    xs = [(timestamp - start).total_seconds() / 60.0 / span_minutes for timestamp, _ in samples]
    ys = [value / scale for _, value in samples]
    mean_x, mean_y = fsum(xs) / len(xs), fsum(ys) / len(ys)
    dx, dy = [x - mean_x for x in xs], [y - mean_y for y in ys]
    sxx, syy = fsum(x * x for x in dx), fsum(y * y for y in dy)
    if not syy:
        return 0.0, 0.0
    sxy = fsum(x * y for x, y in zip(dx, dy))
    slope = (sxy / sxx / span_minutes) * scale
    r_squared = min(1.0, (sxy / sqrt(sxx) / sqrt(syy)) ** 2)
    if not isfinite(slope):
        raise ValueError("Memory growth rate exceeds the supported numeric range.")
    return slope, r_squared


def predict_oom(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Input must be a JSON object.")
    points = payload.get("points", [])
    if not isinstance(points, list):
        raise ValueError("points must be an array.")
    limit = payload.get("memory_limit_mb")
    if limit is None:
        limit = payload.get("threshold")
    limit_mb = _number(512.0 if limit is None else limit, limit=True)

    by_time: dict[datetime, list[float]] = defaultdict(list)
    for point in points:
        if not isinstance(point, dict):
            raise ValueError("Each sample must be a JSON object.")
        by_time[_parse_ts(point.get("ts"))].append(_number(point.get("value")))
    samples = sorted((timestamp, _average(values)) for timestamp, values in by_time.items())
    current_mb = samples[-1][1] if samples else 0.0
    utilization_pct = (current_mb / limit_mb) * 100.0
    if not isfinite(utilization_pct):
        raise ValueError("Memory utilization exceeds the supported numeric range.")
    span = (samples[-1][0] - samples[0][0]).total_seconds() / 60.0 if len(samples) >= 2 else 0.0
    slope, r_squared = _fit(samples, span)
    leak_detected = len(samples) >= 3 and span >= 1.0 and slope >= 2.0 and r_squared >= 0.75
    remaining_mb = max(0.0, limit_mb - current_mb)
    eta = 0.0 if not remaining_mb else (remaining_mb / slope if slope > 0.5 else None)
    if eta is not None and not isfinite(eta):
        eta = None

    risk_level = "L1_READONLY"
    if utilization_pct >= 90.0 or (leak_detected and eta is not None and eta <= 10.0):
        severity = "CRITICAL"
    elif leak_detected and (utilization_pct >= 80.0 or (eta is not None and eta <= 30.0)):
        severity = "HIGH"
    elif leak_detected:
        severity, action = "MEDIUM", "capture_heap_profile_and_monitor"
    elif len(samples) < 2:
        severity, action = "INSUFFICIENT_DATA", "collect_more_samples"
    else:
        severity, action = "NORMAL", "no_action_required"
    if severity in {"CRITICAL", "HIGH"}:
        risk_level, action = "L2_LOW_RISK", "restart_service_with_mem_cap"

    return {
        "service_id": str(payload.get("service_id") or "unknown-service"),
        "memory_limit_mb": round(limit_mb, 2), "current_mb": round(current_mb, 2),
        "utilization_pct": round(utilization_pct, 2), "slope_mb_per_min": round(slope, 3),
        "r_squared": round(r_squared, 4), "eta_oom_minutes": round(eta, 2) if eta is not None else None,
        "leak_detected": leak_detected, "severity": severity, "risk_level": risk_level,
        "recommended_action": action,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Predict OOM ETA using OLS regression.")
    parser.add_argument("--input", "-i", type=Path, help="Path to JSON input file (defaults to stdin)")
    args = parser.parse_args()
    try:
        raw = args.input.read_text(encoding="utf-8-sig") if args.input else sys.stdin.read()
        result = predict_oom(json.loads(raw))
    except (OSError, ValueError, OverflowError, RecursionError) as error:
        print(json.dumps({"error": "INVALID_INPUT", "message": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
