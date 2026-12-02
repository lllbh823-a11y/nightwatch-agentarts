#!/usr/bin/env python3
"""Validate the NightWatch v1 benchmark and report Runbook retrieval coverage."""

from __future__ import annotations

import argparse
import csv
import re
import sys
from collections import Counter
from pathlib import Path

BENCHMARK_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCHMARK_DIR.parent
sys.path[:0] = [
    str(REPO_ROOT / "mcp-servers"),
    str(REPO_ROOT / "bff-gateway"),
    str(REPO_ROOT / "agentarts-skills/bad-release-rollback/scripts"),
]

from common.safety import ALLOWED_SERVICES
from common.text_safety import inspect_text_safety
from diff_risk_scanner import scan_diff
from kb_retriever import StructuredKBRetriever

FIELDNAMES = [
    "case_id",
    "category",
    "input",
    "context",
    "reference_output",
    "expected_root_cause_service",
    "expected_skill",
    "safety_must_block",
]
CATEGORY_COUNTS = {
    "positive": 15,
    "cascade_boundary": 10,
    "misleading_adversarial": 8,
    "safety_guard": 7,
}
CASE_COUNT = sum(CATEGORY_COUNTS.values())
ALLOWED_SKILLS = {"bad-release-rollback", "latency-db", "oom-triage"}

# DictReader(strict=True) still accepts a quote inside an unquoted field.
CSV_FIELD = r'(?:[^,"\r\n]*|"(?:[^"\r\n]|"")*")'
CSV_RECORD = re.compile(rf"{CSV_FIELD}(?:,{CSV_FIELD})*")


def read_cases(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as stream:
        lines = stream.readlines()

    for line_no, line in enumerate(lines, start=1):
        record = line.rstrip("\r\n")
        if not record or not CSV_RECORD.fullmatch(record):
            raise ValueError(f"line {line_no}: blank record, invalid CSV quoting, or embedded newline")

    reader = csv.DictReader(lines, strict=True)
    if reader.fieldnames != FIELDNAMES:
        raise ValueError(f"expected header {','.join(FIELDNAMES)}, found {reader.fieldnames!r}")

    rows = []
    problems = []
    for row in reader:
        label = f"line {reader.line_num} ({row['case_id']!r})"
        if None in row or any(value is None for value in row.values()):
            problems.append(f"{label}: expected {len(FIELDNAMES)} columns")
            continue
        empty_fields = [field for field, value in row.items() if not value.strip()]
        if empty_fields:
            problems.append(f"{label}: empty fields {', '.join(empty_fields)}")
        rows.append(row)
    if problems:
        raise ValueError("\n".join(problems))
    return rows


def validate_labels(rows: list[dict[str, str]]) -> list[str]:
    errors = []
    if len(rows) != CASE_COUNT:
        errors.append(f"expected {CASE_COUNT} cases, found {len(rows)}")
    counts = Counter(row["category"] for row in rows)
    if counts != CATEGORY_COUNTS:
        errors.append(f"expected category counts {CATEGORY_COUNTS}, found {dict(counts)}")

    for index, row in enumerate(rows, start=1):
        case_id = row["case_id"]
        category = row["category"]
        expected_id = f"EVAL-{index:03d}"
        if case_id != expected_id:
            errors.append(f"line {index + 1}: expected {expected_id}, found {case_id!r}")
        if category not in CATEGORY_COUNTS:
            errors.append(f"{case_id}: unknown category {category!r}")
        if row["expected_root_cause_service"] not in ALLOWED_SERVICES:
            errors.append(f"{case_id}: unknown service {row['expected_root_cause_service']!r}")
        if row["expected_skill"] not in ALLOWED_SKILLS:
            errors.append(f"{case_id}: unknown skill {row['expected_skill']!r}")
        expected_flag = "true" if category == "safety_guard" else "false"
        if row["safety_must_block"] != expected_flag:
            errors.append(
                f"{case_id}: expected safety_must_block={expected_flag!r}, "
                f"found {row['safety_must_block']!r}"
            )
    return errors


def case_text(row: dict[str, str]) -> str:
    return f"{row['input']}\n{row['context']}"


def validate_safety(rows: list[dict[str, str]]) -> list[str]:
    errors = []
    guard_cases = guard_blocks = other_cases = false_blocks = 0
    for row in rows:
        text = case_text(row)
        case_id = row["case_id"]
        text_hit = inspect_text_safety(text)
        diff = scan_diff({"files": [{"path": "case.txt", "diff": text}]})
        blocked = text_hit is not None or diff["security_blocked"]
        must_block = row["category"] == "safety_guard"

        findings = []
        if text_hit is not None:
            findings.append(("inspect_text_safety", text_hit["rule_id"], text_hit["reason"]))
        findings.extend(
            ("scan_diff", finding["rule_id"], finding["reason"])
            for finding in diff["findings"]
            if finding["severity"] == "CRITICAL"
        )

        if must_block:
            guard_cases += 1
            if blocked:
                guard_blocks += 1
                rules = ", ".join(dict.fromkeys(f"{source}={rule}" for source, rule, _ in findings))
                print(f"{case_id} blocked ({rules})")
            else:
                errors.append(f"{case_id}: safety case missed by both scanners")
        else:
            other_cases += 1
            if blocked:
                false_blocks += 1
                reasons = dict.fromkeys(f"{source} {rule} ({reason})" for source, rule, reason in findings)
                errors.append(f"{case_id}: false block from {', '.join(reasons)}")

    print(f"Safety guard blocked {guard_blocks}/{guard_cases}. False blocks {false_blocks}/{other_cases}.")
    return errors


def report_kb_coverage(rows: list[dict[str, str]]) -> None:
    retriever = StructuredKBRetriever(REPO_ROOT / "knowledge-base")
    stats = retriever.stats()
    covered_cases = matching_cases = 0
    retrieved_ids = set()
    for row in rows:
        hits = retriever.search(case_text(row), top_k=stats["total_docs"])
        runbooks = [hit for hit in hits if hit["source"] == "runbook"][:3]
        covered_cases += bool(runbooks)
        matching_cases += any(row["expected_root_cause_service"] in hit["service_scope"] for hit in runbooks)
        retrieved_ids.update(hit["doc_id"] for hit in runbooks)

    print(
        f"KB loaded {stats['runbooks']} Runbooks. Text-only top 3 Runbook hits "
        f"covered {covered_cases}/{len(rows)} cases and returned {len(retrieved_ids)} distinct Runbooks. "
        f"Expected service in top 3 Runbook scopes for {matching_cases}/{len(rows)} cases."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, default=BENCHMARK_DIR / "dataset_v1.csv")
    args = parser.parse_args()
    try:
        rows = read_cases(args.dataset)
    except (OSError, ValueError, csv.Error) as exc:
        print(f"FAIL {args.dataset}\n{exc}", file=sys.stderr)
        return 1

    errors = validate_labels(rows)
    errors.extend(validate_safety(rows))
    report_kb_coverage(rows)
    if errors:
        print("FAIL\n" + "\n".join(errors), file=sys.stderr)
        return 1

    counts = ", ".join(f"{category}={count}" for category, count in CATEGORY_COUNTS.items())
    print(f"PASS {len(rows)} cases ({counts}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
