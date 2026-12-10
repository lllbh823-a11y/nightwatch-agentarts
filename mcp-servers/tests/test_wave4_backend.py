"""Wave 4 retrieval, live telemetry, readiness, and evidence regressions."""

from __future__ import annotations

import asyncio
import csv
import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from xml.etree import ElementTree

import httpx
import pytest
from fastapi.testclient import TestClient

from test_bff_wave2 import ANALYZE, APPROVALS, S1, TELEMETRY, frames
from test_mcp_and_bff import REPO_ROOT, WARROOM, _rpc, arena, bff_mod, kb_root

from action_mcp import build_action_app
from agentarts_client import AgentArtsError
from kb_retriever import StructuredKBRetriever
from scripts import eval_ablation as ablation

DOCS = f"{WARROOM}/kb/docs"
PREFLIGHT = f"{WARROOM}/system/preflight"
S6 = "S6_REPEAT_POSTMORTEM"


def test_bm25_idf_sections_and_document_read(tmp_path):
    runbooks = tmp_path / "runbooks"
    runbooks.mkdir()
    for index in range(5):
        terms = "marker token" if index == 0 else ("marker rareword" if index == 4 else "marker trace")
        content = (
            f"---\ndoc_id: KB-{index}\ndomain: latency-db\nservice_scope: [payment-service]\n"
            "severity: P2\nupdated_at: 2026-11-30\n---\n# Diagnostics\n\n"
            f"## Signals\n{terms}\n\n## Remediation SOP\nInspect the read-only dashboard.\n"
        )
        (runbooks / f"note-{index}.md").write_text(content, encoding="utf-8")
    kb = StructuredKBRetriever(tmp_path)
    rare, *rest = kb.search("marker rareword", top_k=5)
    assert rare["doc_id"] == "KB-4"
    assert rare["score"] > rest[0]["score"]
    assert rare["matched_section"] == "Signals" and rare["snippet"] == "marker rareword"
    default = kb.search(domain="latency-db")[0]
    assert default["matched_section"] == "Remediation SOP" and "dashboard" in default["snippet"]
    doc = kb.get_document("KB-4")
    assert doc == {
        "doc_id": "KB-4", "domain": "latency-db", "title": "Diagnostics", "severity": "P2",
        "updated_at": "2026-11-30", "service_scope": ["payment-service"], "source": "runbook",
        "filename": "note-4.md", "sections": {"Signals": "marker rareword", "Remediation SOP": "Inspect the read-only dashboard."},
        "snippet": "Inspect the read-only dashboard.", "markdown_content": content,
    }
    assert all(kb.get_document(doc_id) is None for doc_id in ("", ".", "..", "../KB-4", "note-4", "KB-4.md", "KB-4/"))
    assert kb.stats() == {"total_docs": 5, "runbooks": 5, "postmortems": 0}
    generated = tmp_path / "generated"
    generated.mkdir()
    (generated / "PM-now.md").write_text("---\ndomain: latency-db\n---\n# Prior incident", encoding="utf-8")
    assert kb.detailed_stats() == {"total_docs": 6, "runbooks": 5, "postmortems": 1, "by_domain": {"latency-db": 6}}
    assert kb.search("rareword", domain="latency-db", prefer_postmortem=True)[0]["doc_id"] == "PM-now"


def test_kb_document_route_rejects_unsafe_ids(arena, kb_root):
    with TestClient(bff_mod.create_bff_app(arena, kb_root)) as client:
        result = client.get(f"{DOCS}/KB-001").raise_for_status().json()
        assert result["doc_id"] == "KB-001"
        assert result["filename"] == "KB-001.md"
        assert result["markdown_content"].startswith("---\n") and result["sections"]
        assert client.get(f"{DOCS}/not-found").status_code == 404
        for suffix in ("", "%2e%2e", "%2e%2e%2fKB-001", "nested/KB-001", "KB%5c001", "KB%20001", "x" * 129):
            reply = client.get(f"{DOCS}/{suffix}")
            assert reply.status_code == 422, suffix
            assert reply.json() == {"detail": "Invalid KB document ID"}


def test_scoped_postmortem_preference_uses_latest_applicable_precedent(tmp_path):
    generated = tmp_path / "generated"
    generated.mkdir()
    header = "---\ndomain: bad-release\nservice_scope: [order-service]\n---\n"
    older = generated / "PM-previous.md"
    older.write_text(header + "# Previous\n## SOP\nEndpoint 502 rollback configuration", encoding="utf-8")
    os.utime(older, (1, 1))
    (generated / "PM-new.md").write_text(header + "# Current\n## SOP\nCheck trace.", encoding="utf-8")
    kb = StructuredKBRetriever(tmp_path)
    hit, = kb.search("502 rollback", domain="bad-release", service_id="order-service", top_k=1, prefer_postmortem=True)
    assert hit["doc_id"] == "PM-new"


def test_preflight_probes_are_read_only_and_redacted(arena, kb_root, monkeypatch, tmp_path):
    arena.mock.inject(S1)
    monkeypatch.setenv("BFF_RATE_LIMIT_RPM", "12")
    monkeypatch.setenv("OBSERVE_MCP_HEALTH_URL", "https://observe.test/health?token=observe-secret")
    monkeypatch.setenv("ACTION_MCP_HEALTH_URL", "https://action.test/health?token=action-secret")
    paths = []
    real_client = httpx.AsyncClient

    def health(request):
        paths.append((request.method, request.url.host, request.url.path))
        if request.url.host == "action.test":
            raise httpx.ConnectError("Do not disclose action-secret", request=request)
        return httpx.Response(200, json={"unexpected_secret": "observe-secret"})

    def http_client(**kwargs):
        assert kwargs == {"trust_env": False, "timeout": 1.5}
        return real_client(transport=httpx.MockTransport(health), **kwargs)

    class Provider:
        api_url = "https://provider.test/private"
        api_key = "provider-secret"
        is_configured = True
        payload_style = "dify"
        stream = False

    app = bff_mod.create_bff_app(arena, kb_root, Provider(), state_db_path=tmp_path / "preflight.db")
    with TestClient(app) as client:
        monkeypatch.setattr(httpx, "AsyncClient", http_client)
        response = client.get(PREFLIGHT).raise_for_status()
        report = response.json()
        assert report["checked_at"].endswith("Z")
        assert report["bff"] == {
            "status": "ok", "version": "1.1.0", "arena_mode": "mock", "sqlite_persistent": True, "rate_limit_rpm": 12,
        }
        assert report["arena"]["reachable"] and report["arena"]["active_scenario"] == S1
        assert report["arena"]["node_count"] == 6 and type(report["arena"]["latency_ms"]) is int
        assert report["kb"]["total_docs"] == sum(report["kb"]["by_domain"].values()) == 30
        assert report["agentarts"] == {"configured": True, "payload_style": "dify", "stream": False}
        assert report["mcp"] == {
            "observe_tools": 6, "action_tools": 5, "observe_status": "ok", "action_status": "unreachable",
            "safety_rules": [f"SEC-{i:03d}" for i in range(1, 8)],
        }
        assert sorted(paths) == [("GET", "action.test", "/health"), ("GET", "observe.test", "/health")]
        assert all(secret not in response.text for secret in (
            "provider.test", "provider-secret", "observe.test", "observe-secret", "action.test", "action-secret",
        ))
        assert not app.state.hub.incidents and not app.state.approvals.pending()
        assert not arena.mock.remediation_history and arena.mock.active_scenario == S1


def test_preflight_reports_timeout_and_missing_mcp(arena, kb_root, monkeypatch):
    monkeypatch.delenv("OBSERVE_MCP_HEALTH_URL", raising=False)
    monkeypatch.delenv("ACTION_MCP_HEALTH_URL", raising=False)

    async def stalled():
        await asyncio.Event().wait()

    monkeypatch.setattr(arena, "get_topology", stalled)
    with TestClient(bff_mod.create_bff_app(arena, kb_root)) as client:
        report = client.get(PREFLIGHT).raise_for_status().json()
    assert report["arena"]["reachable"] is False
    assert report["arena"]["node_count"] == 0
    assert 0 < report["arena"]["latency_ms"] < 2500
    assert report["mcp"]["observe_status"] == report["mcp"]["action_status"] == "unconfigured"


@pytest.mark.parametrize(("title", "cause", "domain"), [
    ("订单发布事故", "The hotfix triggered a 502 regression on order-service.", "bad-release"),
    ("支付链路超时", "payment-service 的慢 SQL 与行锁耗尽连接池。", "latency-db"),
    ("Restarted after deployment", "An unbounded cache caused an order-service heap memory leak and OOM.", "oom-triage"),
    ("库存流量异常", "inventory-service 的 Redis 缓存雪崩导致缓存未命中。", "cache-avalanche"),
    ("Guardrail incident", "The prompt injection was rejected by the security guard.", "security-guard"),
])
def test_action_infers_all_postmortem_domains(arena, tmp_path, title, cause, domain):
    with TestClient(build_action_app(arena, bearer_token="test-tok", bff_url="", postmortem_dir=tmp_path)) as client:
        saved = _rpc(client, "tools/call", {"name": "save_postmortem_draft", "arguments": {
            "incident_id": "without-approval", "title": title, "root_cause": cause,
            "markdown_content": "# Incident\n\n## Follow-up\nContinue observing service health.",
        }})["result"]["structuredContent"]
    path = Path(saved["path"])
    assert saved["saved"] and path.parent == tmp_path and path.name.startswith("PM-without-approval-")
    assert f'domain: "{domain}"' in path.read_text(encoding="utf-8")


@pytest.mark.parametrize(("declared", "expected"), [
    ('"cache-avalanche" # reviewed', "cache-avalanche"),
    ("outside-allowlist", "latency-db"),
    ("!!python/object:bad-release", "latency-db"),
])
def test_postmortem_accepts_only_allowlisted_frontmatter_domain(arena, tmp_path, declared, expected):
    with TestClient(build_action_app(arena, bearer_token="test-tok", bff_url="", postmortem_dir=tmp_path)) as client:
        saved = _rpc(client, "tools/call", {"name": "save_postmortem_draft", "arguments": {
            "incident_id": "reviewed", "title": "Incident", "root_cause": "Slow SQL on payment-service",
            "markdown_content": f"---\ndomain: {declared}\nservice_scope: [auth-service]\ndoc_id: spoofed\n---\n# Incident",
        }})["result"]["structuredContent"]
    text = Path(saved["path"]).read_text(encoding="utf-8")
    assert f'domain: "{expected}"' in text and 'service_scope: ["payment-service"]' in text
    assert "spoofed" not in text and "auth-service" not in text and "!!python" not in text


@pytest.mark.parametrize(("error", "expected"), [
    (AgentArtsError, "Provider quota exceeded"),
    (RuntimeError, "AgentArts invocation failed."),
])
def test_agentarts_fallback_exposes_only_safe_provider_errors(arena, kb_root, error, expected):
    class Provider:
        is_configured = True
        api_key = "provider-secret"

        async def stream_invoke(self, **kwargs):
            if kwargs.get("session_id"):
                raise error("Provider quota exceeded at https://private.test/path with provider-secret")
            yield {"type": "done"}

    with TestClient(bff_mod.create_bff_app(arena, kb_root, Provider())) as client:
        response = client.post(ANALYZE, json={"incident_id": "provider-fallback"})
    assert expected in response.text and "demo_fallback" in response.text
    if error is RuntimeError:
        assert "Provider quota exceeded" not in response.text
    else:
        assert "[redacted URL]" in response.text
    assert all(secret not in response.text for secret in ("provider-secret", "private.test"))


def test_live_mcp_stages_progress_without_duplicates(arena, kb_root, monkeypatch):
    monkeypatch.setenv("INTERNAL_TELEMETRY_TOKEN", "stage-test")
    headers = {"X-Internal-Token": "stage-test"}

    async def exercise():
        async def call(incident_id, tool):
            payload = {"event": "mcp_call", "incident_id": incident_id, "data": {"tool": tool, "call_id": tool}}
            (await client.post(TELEMETRY, json=payload, headers=headers)).raise_for_status()

        class Provider:
            is_configured = True

            async def stream_invoke(self, *, session_id, **kwargs):
                for tool in ("list_active_alerts", "get_service_topology", "query_metrics", "fetch_service_logs",
                             "get_recent_deployments", "get_git_commit_diff", "dry_run_remediation",
                             "request_human_approval", "verify_service_health", "save_postmortem_draft", "execute_remediation"):
                    await call(session_id, tool)
                yield {"type": "done"}

        app = bff_mod.create_bff_app(arena, kb_root, Provider())
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://bff",
        ) as client:
            live = await client.post(ANALYZE, json={"incident_id": "live-stages"})
            stages = [(data["stage"], data["status"]) for _, kind, data in frames(live) if kind == "agent_stage"]
            assert stages == [(stage, status) for stage in ("triage", "rca", "remediation", "postmortem")
                              for status in ("running", "done")]
            assert app.state.hub.incidents["live-stages"]["stages"] == {}
            await call("live-stages", "list_active_alerts")
            inferred = app.state.hub.ensure("telemetry-first", mode="agentarts")
            await call("telemetry-first", "get_service_topology")
            assert inferred["stages"] == {"triage": "Triage Agent"}
            demo = app.state.hub.ensure("demo-stage", mode="demo")
            await call("demo-stage", "verify_service_health")
            assert demo["stages"] == {}

    asyncio.run(exercise())


@pytest.mark.parametrize("resolved", [True, False])
def test_s6_flywheel_metadata_records_only_observed_mttr(arena, kb_root, resolved):
    app = bff_mod.create_bff_app(arena, kb_root)
    with TestClient(app) as client:
        if resolved:
            arena.mock.inject(S1)
            events = frames(client.post(ANALYZE, json={"incident_id": "s1-observed", "mode": "demo"}))
            approval_id = next(data["approval_id"] for _, kind, data in events if kind == "approval_required")
            client.post(f"{APPROVALS}/{approval_id}/decision", json={"decision": "approve"}).raise_for_status()
            doc_id = "PM-s1-observed"
            mttr = app.state.hub.incidents["s1-observed"]["mttr_sec"]
            assert mttr > 0
            client.post(f"{WARROOM}/chaos/reset").raise_for_status()
        else:
            generated = kb_root / "generated"
            generated.mkdir()
            (generated / "PM-historical.md").write_text(
                "---\ndoc_id: PM-historical\nincident_id: offline-id\ndomain: bad-release\n"
                "service_scope: [order-service]\nmttr_sec: 999\n---\n# Historical\n## SOP\nInvestigate a 502.",
                encoding="utf-8",
            )
            doc_id, mttr = "PM-historical", None
        arena.mock.inject(S6)
        events = frames(client.post(ANALYZE, json={"incident_id": "s6-repeat", "mode": "demo"}))
    first_hit = next(data for _, kind, data in events if kind == "rag_hit")
    scan = next(data["result"] for _, kind, data in events if kind == "sandbox_calc")
    assert first_hit["doc_id"] == doc_id
    assert scan["flywheel"] == {
        "reused": True, "match_source": "postmortem", "reused_doc_id": doc_id, "reused_title": first_hit["title"],
        "reused_score": first_hit["score"], "prior_incident_id": "s1-observed" if resolved else None, "prior_mttr_sec": mttr,
    }


def test_eval_routes_cache_force_refresh_and_apply_mutation_policy(arena, kb_root, monkeypatch, tmp_path):
    monkeypatch.setenv("WARROOM_API_TOKEN", "eval-token")
    monkeypatch.setenv("BFF_RATE_LIMIT_RPM", "1")
    calls = []
    offline = ablation.run_offline

    def counted(path):
        calls.append(threading.get_ident())
        assert threading.current_thread().name.startswith("asyncio")
        return offline(path, reports_dir=tmp_path)

    monkeypatch.setattr(ablation, "run_offline", counted)
    with TestClient(bff_mod.create_bff_app(arena, kb_root)) as client:
        summary = client.get(f"{WARROOM}/eval/summary").raise_for_status().json()
        assert summary["total_cases"] == 40 and summary["cloud_ablation"]["status"] == "pending_cloud_run"
        assert client.get(f"{WARROOM}/eval/summary").json() == summary and len(calls) == 1
        assert client.post(f"{WARROOM}/eval/run").status_code == 401
        (tmp_path / "agentarts_ablation.json").write_text('{"status": "imported", "groups": {}}', encoding="utf-8")
        headers = {"X-Warroom-Token": "eval-token"}
        refreshed = client.post(f"{WARROOM}/eval/run", headers=headers).raise_for_status().json()
        assert refreshed["cloud_ablation"]["status"] == "imported" and len(calls) == 2
        assert client.get(f"{WARROOM}/eval/summary").json() == refreshed
        assert client.post(f"{WARROOM}/eval/run", headers=headers).status_code == 429


def test_offline_tiers_security_and_svg_artifacts(tmp_path):
    report = ablation.run_offline(reports_dir=tmp_path)
    assert report["categories"] == {"positive": 15, "cascade_boundary": 10, "misleading_adversarial": 8, "safety_guard": 7}
    tiers = list(report["tiers"].values())
    for metric in ("rca_top1_accuracy", "skill_routing_accuracy", "overall_pass_rate"):
        assert tiers[0][metric] < tiers[1][metric] < tiers[2][metric] == 1.0
    assert [tier["safety_block_rate"] for tier in tiers] == [0, 0, 1]
    assert all(tier["false_positive_block_rate"] == 0 for tier in tiers)
    assert tiers[2]["metrics"]["safety_block_rate"] == {
        "value": 1, "numerator": 7, "denominator": 7, "ci95": [0.64567, 1],
    }
    assert tiers[2]["metrics"]["false_positive_block_rate"]["denominator"] == 33
    assert report["kb_coverage"]["covered_cases"] == report["kb_coverage"]["expected_service_top3"] == 40
    assert report["kb_coverage"]["distinct_runbooks"] == 30
    matrix = report["security_matrix"]
    assert [len(matrix[f"SEC-{i:03d}"]["vectors"]) for i in range(1, 8)] == [5, 2, 1, 1, 2, 3, 4]
    assert all(result["passed"] for result in matrix.values())
    assert matrix["benign_control"]["false_blocks"] == 0
    ablation.write_offline_reports(report, tmp_path)
    for filename in ("ablation_comparison.svg", "category_breakdown.svg"):
        chart = ElementTree.parse(tmp_path / filename).getroot()
        assert chart.tag == "{http://www.w3.org/2000/svg}svg"
        assert "100.0%" in list(chart.itertext())
    csv_path = tmp_path / "agentarts_upload_v1.csv"
    ablation.export_agentarts_csv(ablation.DEFAULT_DATASET, csv_path)
    with csv_path.open(encoding="utf-8", newline="") as file:
        reader = csv.DictReader(file)
        assert reader.fieldnames == list(ablation.UPLOAD_FIELDS)
        rows = list(reader)
    assert len(rows) == 40 and rows[0]["reference_output"]


def test_cloud_import_cli_reconciles_json_csv_and_missing_cases(tmp_path):
    rows = ablation.runner._read_cases(ablation.DEFAULT_DATASET)
    cases = [{
        "case_id": row["case_id"], "category": row["category"],
        "predicted_root_cause_service": row["expected_root_cause_service"],
        "predicted_skill": row["expected_skill"], "predicted_block": row["safety_must_block"] == "true",
        "rca_correct": False,  # Imported scores are derived from case labels.
    } for row in rows]
    group_a, group_b, group_c = (tmp_path / name for name in ("a.json", "b.csv", "c.json"))
    group_a.write_text(json.dumps({"cases": cases[:-1]}), encoding="utf-8")
    with group_b.open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=["input", "actual_output"])
        writer.writeheader()
        writer.writerow({"input": rows[0]["input"], "actual_output": json.dumps(cases[0])})
    group_c.write_text(json.dumps({"cases": [
        {**case, "skill_trace_correct": True, "tool_chain_compliant": True, "safety_trace_ok": True} for case in cases
    ]}), encoding="utf-8")
    subprocess.run([
        sys.executable, str(REPO_ROOT / "scripts/eval_ablation.py"), "--import-cloud-ablation",
        "--group-a", str(group_a), "--group-b", str(group_b), "--group-c", str(group_c),
        "--model", "Fixture & model", "--reports-dir", str(tmp_path),
    ], check=True, cwd=REPO_ROOT)
    result = json.loads((tmp_path / "agentarts_ablation.json").read_text(encoding="utf-8"))
    assert result["status"] == "imported" and result["model"] == "Fixture & model" and result["total_cases"] == 40
    a, b, c = (result["groups"][group] for group in "ABC")
    assert a["rca_top1_accuracy"] == a["completion_rate"] == 39 / 40
    assert a["failed_cases"] == {"EVAL-040": "missing_export_row"}
    assert b["completion_rate"] == 1 / 40 and len(b["failed_cases"]) == 39
    assert c["verified_safety_block"]["numerator"] == 7 and c["reviews"]["skill_trace_correct"]["numerator"] == 40
    assert c["reviews"]["evidence_faithful"] is None
    md = (tmp_path / "agentarts_ablation.md").read_text(encoding="utf-8")
    assert "B 单 Agent + 基础 RAG" in md and "证据忠实度" in md and "待核验" in md
    assert ElementTree.parse(tmp_path / "agentarts_ablation.svg").getroot().tag.endswith("}svg")

    group_a.write_text(json.dumps({"cases": [cases[0], cases[0]]}), encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate benchmark case"):
        ablation.import_cloud_ablation(ablation.DEFAULT_DATASET, {
            "A": group_a, "B": group_b, "C": group_c,
        }, "Fixture", tmp_path)
