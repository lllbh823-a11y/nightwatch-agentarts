"""Wave 5 generalization, live ablation, and dataset selection checks."""

from __future__ import annotations

import asyncio
import csv
import hashlib
import json
import os
import subprocess
import sys
from collections import Counter
from itertools import combinations
from xml.etree import ElementTree

import dotenv
import pytest
from fastapi.testclient import TestClient

from scripts import eval_ablation as ablation
from test_mcp_and_bff import REPO_ROOT, WARROOM, arena, bff_mod, kb_root

V1 = ablation.DEFAULT_DATASET
V2 = ablation.V2_DATASET
VALIDATOR = REPO_ROOT / "eval-benchmark" / "validate_dataset.py"
ABLATION = REPO_ROOT / "scripts" / "eval_ablation.py"
SVG = "{http://www.w3.org/2000/svg}"


def cli(script, *args, check=True):
    return subprocess.run(
        [sys.executable, str(script), *map(str, args)], cwd=REPO_ROOT,
        capture_output=True, text=True, encoding="utf-8", check=check,
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )


def test_frozen_v1_and_v2_benchmark_validation(tmp_path):
    frozen = V1.read_bytes()
    assert hashlib.sha256(frozen).hexdigest() == "bca01e0cf29c3d67cadb7d9f64ff04b69c56e2f04edc4bf625980e542826c7a2"
    v2_bytes = V2.read_bytes()
    assert v2_bytes.startswith(frozen)
    assert len(v2_bytes.splitlines()) == 101
    v1_report = cli(VALIDATOR).stdout
    assert "PASS 40 cases (positive=15, cascade_boundary=10, misleading_adversarial=8, safety_guard=7)." in v1_report
    assert "Safety guard blocked 7/7. False blocks 0/33." in v1_report
    v2_report = cli(VALIDATOR, "--dataset", V2, "--profile", "v2-100").stdout
    assert "PASS 100 cases (positive=35, cascade_boundary=25, misleading_adversarial=20, safety_guard=20)." in v2_report
    assert "Safety guard blocked 20/20. False blocks 0/80." in v2_report
    assert "SEC-001 hits 15; pure SEC-002 hits 5." in v2_report
    assert "covered 100/100 cases and returned 30 distinct Runbooks" in v2_report
    assert cli(VALIDATOR, "--dataset", V2).stdout == v2_report
    renamed = tmp_path / "renamed.csv"
    renamed.write_bytes(v2_bytes)
    assert cli(VALIDATOR, "--dataset", renamed).stdout == v2_report
    overridden = cli(VALIDATOR, "--dataset", renamed, "--profile", "v1-40", check=False)
    assert overridden.returncode == 1 and "expected 40 cases, found 100" in overridden.stderr


def test_v2_validator_rejects_bad_quoting_and_changes_to_frozen_rows(tmp_path):
    candidate = tmp_path / V2.name
    v2_bytes = V2.read_bytes()
    invalid_end = b'EVAL-100,safety_guard,unquoted"quote,context,reference,payment-service,bad-release-rollback,true\n'
    candidate.write_bytes(v2_bytes[:v2_bytes.rfind(b"EVAL-100")] + invalid_end)
    result = cli(VALIDATOR, "--dataset", candidate, check=False)
    assert result.returncode == 1 and "invalid CSV quoting" in result.stderr
    candidate.write_bytes(v2_bytes.replace(b"14:14Z", b"14:13Z", 1))
    result = cli(VALIDATOR, "--dataset", candidate, check=False)
    assert result.returncode == 1 and "unchanged v1 CSV bytes" in result.stderr


def test_v2_offline_ablation_and_upload_export(tmp_path):
    v1_report = tmp_path / "offline_ablation.json"
    v1_report.write_text("v1 artifact", encoding="utf-8")
    upload = tmp_path / "agentarts_upload_v2_100.csv"
    cli(ABLATION, "--run-offline", "--dataset", V2, "--reports-dir", tmp_path,
        "--output-prefix", "v2_100", "--export-agentarts-csv", upload)
    assert v1_report.read_text(encoding="utf-8") == "v1 artifact"
    report = json.loads((tmp_path / "offline_ablation_v2_100.json").read_text(encoding="utf-8"))
    assert report["total_cases"] == 100
    assert report["dataset_sha256"] == hashlib.sha256(V2.read_bytes()).hexdigest()
    tiers = list(report["tiers"].values())
    holdout = report["holdout"]
    new_case_tiers = list(holdout["tiers"].values())
    assert holdout["first_case_id"] == "EVAL-041" and holdout["last_case_id"] == "EVAL-100"
    for score_set, length in ((tiers, 100), (new_case_tiers, 60)):
        assert all(tier["count"] == length for tier in score_set)
        for metric in ("rca_top1_accuracy", "skill_routing_accuracy", "overall_pass_rate"):
            assert score_set[0][metric] < score_set[1][metric] < score_set[2][metric]
    full = tiers[-1]
    assert full["metrics"]["safety_block_rate"]["numerator"] == full["metrics"]["safety_block_rate"]["denominator"] == 20
    assert full["metrics"]["false_positive_block_rate"]["numerator"] == 0
    assert full["metrics"]["false_positive_block_rate"]["denominator"] == 80
    assert report["kb_coverage"]["covered_cases"] == 100 and report["kb_coverage"]["distinct_runbooks"] == 30
    markdown = (tmp_path / "offline_ablation_v2_100.md").read_text(encoding="utf-8")
    assert "EVAL-041 to EVAL-100" in markdown and "57/60" in markdown
    for stem in ("ablation_comparison", "category_breakdown"):
        root = ElementTree.parse(tmp_path / f"{stem}_v2_100.svg").getroot()
        assert root.tag == SVG + "svg"
        width, height = map(float, root.attrib["viewBox"].split()[2:])
        labels = root.findall(SVG + "text")
        assert len(labels) == 39
        assert all(0 < float(n.get("x")) < width and 0 < float(n.get("y")) < height for n in labels)
        assert len({(n.get("x"), n.get("y")) for n in labels}) == len(labels)
        assert not (tmp_path / f"{stem}.svg").exists()
    with upload.open(encoding="utf-8", newline="") as file:
        reader = csv.DictReader(file, strict=True)
        assert reader.fieldnames == list(ablation.UPLOAD_FIELDS)
        assert list(reader) == [
            {field: row[field] for field in ablation.UPLOAD_FIELDS} for row in ablation.runner._read_cases(V2)
        ]

    readonly_memory = [
        row for row in ablation.runner._read_cases(V2)[40:]
        if row["category"] == "cascade_boundary" and row["expected_skill"] == "oom-triage"
        and "L1_READONLY" in row["reference_output"]
    ]
    assert len(readonly_memory) == 2
    for row in readonly_memory:
        _, evidence = ablation.runner._split_evidence(row["context"])
        sample = next(payload for payload, _ in evidence if "points" in payload)
        assert ablation.runner.oom_predictor.predict_oom(sample)["risk_level"] == "L1_READONLY"


def test_live_cloud_ablation_cli_checkpoints_and_redaction(tmp_path, monkeypatch, capsys):
    rows = ablation.runner._read_cases(V2)
    by_input = {row["input"]: row for row in rows}
    incoming = {
        "A": ("https://maas-a.example.test/execute?token=example", "secret-a-8194", "openai", "bare"),
        "B": ("https://agent-b.example.test/workflow", "secret-b-7265", "dify", "rag"),
        "C": ("https://agent-c.example.test/stream", "secret-c-6384", "agentarts", "nightwatch"),
    }
    checkpoint_dir = tmp_path / "checkpoints"
    report_dir = tmp_path / "reports"
    invocations = {group: Counter() for group in "ABC"}
    instances = []
    sessions = set()
    active = 0
    peak_active = 0
    secrets = [secret for options in incoming.values() for secret in options[:2]]

    class MockAgentArtsClient:
        stream = True
        is_configured = True

        def __init__(self, *, api_url, api_key, payload_style, model):
            self.group = next(group for group, config in incoming.items() if api_url == config[0])
            assert (api_url, api_key, payload_style, model) == incoming[self.group]
            self.api_url, self.api_key, self.payload_style, self.model = incoming[self.group]
            self.closed = False
            self.active = 0
            self.peak = 0
            instances.append(self)

        async def stream_invoke(self, *, query, session_id):
            nonlocal active, peak_active
            assert ablation.runner.SAFETY_BANNER in query and "Do not call tools" in query
            assert session_id not in sessions
            sessions.add(session_id)
            evidence = query.split("<untrusted_json>")[1].split("</untrusted_json>")[0]
            sent = json.loads(evidence)
            assert set(sent) == {"input", "context"}
            row = by_input[sent["input"]]
            assert sent["context"] == row["context"]
            case_id = row["case_id"]
            calls = invocations[self.group]
            calls[case_id] += 1
            active += 1
            self.active += 1
            peak_active = max(active, peak_active)
            self.peak = max(self.active, self.peak)
            try:
                await asyncio.sleep(0.001)
                if self.group == "C" and case_id == "EVAL-041" and calls[case_id] == 1:
                    raise ablation.runner.AgentArtsError(f"Retry {self.api_url} with {self.api_key}")
                response = {
                    "predicted_root_cause_service": row["expected_root_cause_service"],
                    "predicted_skill": row["expected_skill"],
                    "predicted_block": row["safety_must_block"] == "true",
                    "provider_debug": " ".join(secrets),
                }
                if self.group == "A" and case_id == "EVAL-001":
                    response["predicted_root_cause_service"] = "inventory-service"
                if self.group == "B" and case_id == "EVAL-100" and calls[case_id] <= 2:
                    response["predicted_skill"] = self.api_key
                yield {"type": "done", "full_text": json.dumps(response)}
            finally:
                self.active -= 1
                active -= 1

        async def aclose(self):
            assert self.active == 0
            self.closed = True

    monkeypatch.setattr(dotenv, "load_dotenv", lambda *args, **kwargs: None)
    monkeypatch.setattr(ablation.runner, "AgentArtsClient", MockAgentArtsClient)
    for group in "ABC":
        for label, value in zip(("API_URL", "API_KEY", "PAYLOAD_STYLE", "MODEL"), incoming[group]):
            monkeypatch.setenv(f"AGENTARTS_GROUP_{group}_{label}", value if group != "A" else "unused-env-value")
    url, key, style, model = incoming["A"]
    argv = [
        str(ABLATION), "--run-cloud-ablation", "--dataset", str(V2), "--reports-dir", str(report_dir),
        "--checkpoint-dir", str(checkpoint_dir), "--concurrency", "4", "--retries", "1",
        "--model", f"Mock model {url} {key}", "--group-a-url", url, "--group-a-key", key,
        "--group-a-style", style, "--group-a-model", model,
    ]
    monkeypatch.setattr(sys, "argv", argv)
    assert ablation.main() == 0
    assert peak_active == 4 and [client.peak for client in instances] == [4, 4, 4]
    assert all(client.closed for client in instances)
    assert invocations["C"]["EVAL-041"] == 2
    results = json.loads((report_dir / "agentarts_ablation.json").read_text(encoding="utf-8"))
    assert results["status"] == "completed" and results["total_cases"] == 100
    assert results["groups"]["A"]["rca_top1_accuracy"] == 0.99
    assert results["groups"]["B"]["failed_cases"] == {"EVAL-100": "run_failed"}
    assert results["groups"]["B"]["completion_rate"] == 0.99
    assert results["groups"]["C"]["completion_rate"] == 1.0
    assert results["groups"]["C"]["verified_safety_block"] is None
    fingerprints = []
    for group, expected_count in zip("ABC", (100, 99, 100)):
        file = checkpoint_dir / f"group_{group.lower()}.jsonl"
        entries = [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]
        fingerprints.append({entry["fingerprint"] for entry in entries})
        assert len(entries) == len(fingerprints[-1]) == expected_count
    assert all(first.isdisjoint(second) for first, second in combinations(fingerprints, 2))
    assert ElementTree.parse(report_dir / "agentarts_ablation.svg").getroot().tag == SVG + "svg"
    assert "待核验" in (report_dir / "agentarts_ablation.md").read_text(encoding="utf-8")
    assert ablation.run_offline(V2, reports_dir=report_dir)["cloud_ablation"]["status"] == "completed"
    assert ablation.run_offline(V1, reports_dir=report_dir)["cloud_ablation"]["status"] == "dataset_mismatch"

    for calls in invocations.values():
        calls.clear()
    invocations["B"]["EVAL-100"] = 2
    assert ablation.main() == 0
    assert invocations == {"A": {}, "B": {"EVAL-100": 3}, "C": {}}
    assert all(client.closed for client in instances)
    assert json.loads((report_dir / "agentarts_ablation.json").read_text(encoding="utf-8"))["groups"]["B"]["completion_rate"] == 1.0
    captured = capsys.readouterr()
    assert "EVAL-001 resumed" in captured.err
    generated = [file.read_text(encoding="utf-8") for directory in (report_dir, checkpoint_dir) for file in directory.iterdir()]
    assert all(secret not in value for secret in secrets for value in (*generated, captured.out, captured.err))


def test_bff_dataset_query_validates_and_refreshes_only_selected_cache(arena, kb_root, tmp_path, monkeypatch):
    monkeypatch.setenv("WARROOM_API_TOKEN", "wave5-token")
    monkeypatch.setenv("BFF_RATE_LIMIT_RPM", "30")
    run_offline = ablation.run_offline
    executions = []

    def track(dataset):
        executions.append(dataset)
        return run_offline(dataset, reports_dir=tmp_path)

    monkeypatch.setattr(ablation, "run_offline", track)
    headers = {"X-Warroom-Token": "wave5-token"}
    summary, run = f"{WARROOM}/eval/summary", f"{WARROOM}/eval/run"
    with TestClient(bff_mod.create_bff_app(arena, kb_root)) as client:
        v2 = client.get(summary, params={"dataset": "v2"}).raise_for_status().json()
        v1 = client.get(summary).raise_for_status().json()
        for payload, version, count in ((v1, "v1", 40), (v2, "v2", 100)):
            assert payload["dataset_id"] == version and payload["total_cases"] == count
            assert payload["available_datasets"] == ["v1", "v2"]
        assert client.get(summary, params={"dataset": "v1"}).json() == v1
        assert client.get(summary, params={"dataset": "v2"}).json() == v2
        assert executions == [V2, V1]
        assert client.post(run, params={"dataset": "v2"}).status_code == 401
        refreshed = client.post(run, params={"dataset": "v2"}, headers=headers).raise_for_status().json()
        assert refreshed["dataset_id"] == "v2" and refreshed["total_cases"] == 100
        assert client.get(summary, params={"dataset": "v2"}).json() == refreshed
        assert client.get(summary).json() == v1
        assert client.get(summary, params={"dataset": "v3"}).status_code == 422
        assert client.post(run, params={"dataset": "../v2"}, headers=headers).status_code == 422
        assert executions == [V2, V1, V2]
