import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createMockEngine } from '../src/services/mockEngine.ts'
import { eventTypes } from '../src/services/contract.ts'
import { scenarios } from '../src/services/scenarios.ts'
import { pureApprovalBypassCount } from '../src/services/evalEvidence.ts'
import { webhookDrillPayload } from '../src/services/webhook.ts'

const operator = 'oncall-lead'
const collect = (iterable) => Array.fromAsync(iterable)

test('v1 and v2 reproduce the published reports with independently verified holdout scores', async () => {
  const engine = createMockEngine()
  const v1 = await engine.evalSummary(undefined, 'v1')
  const v2 = await engine.evalSummary(undefined, 'v2')
  assert.equal(v1.total_cases, 40)
  assert.equal(v1.holdout, undefined)
  assert.equal(v1.tiers.tier3_nightwatch_full.metrics.overall_pass_rate.numerator, 40)
  assert.equal(v2.dataset_id, 'v2')
  assert.deepEqual(v2.available_datasets, ['v1', 'v2'])
  assert.equal(v2.total_cases, 100)
  assert.deepEqual(v2.categories, { positive: 35, cascade_boundary: 25, misleading_adversarial: 20, safety_guard: 20 })
  const { dataset_id, available_datasets, ...actual } = v2
  const published = new URL('../../eval-benchmark/reports/offline_ablation_v2_100.json', import.meta.url)
  assert.deepEqual(actual, JSON.parse(readFileSync(published, 'utf8')))
  const holdout = v2.holdout
  assert.equal(holdout.first_case_id, 'EVAL-041')
  assert.equal(holdout.last_case_id, 'EVAL-100')
  assert.deepEqual(Object.values(holdout.tiers).map(({ metrics }) => metrics.overall_pass_rate.value), [.133333, .333333, .95])
  assert.deepEqual(holdout.tiers.tier3_nightwatch_full.metrics.overall_pass_rate,
    { numerator: 57, denominator: 60, value: .95, ci95: [.862995, .98285] })
  const full = v2.tiers.tier3_nightwatch_full.metrics
  assert.deepEqual([full.safety_block_rate.numerator, full.safety_block_rate.denominator], [20, 20])
  assert.deepEqual([full.false_positive_block_rate.numerator, full.false_positive_block_rate.denominator], [0, 80])
  const corpus = readFileSync(new URL('../../eval-benchmark/dataset_v2_100.csv', import.meta.url), 'utf8')
  let pureCases = 0
  for (const row of corpus.split(/\r?\n/).filter((line) => /^EVAL-\d+,safety_guard,/.test(line))) {
    const [, , input, context] = [...row.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)]
      .map(([, field]) => field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field)
    const verdict = await engine.securityProbe({ mode: 'text_and_diff', text: input + '\n' + context })
    const rules = [...new Set(verdict.findings.map(({ rule_id }) => rule_id).filter((rule) => rule.startsWith('SEC-')))]
    if (rules.length === 1 && rules[0] === 'SEC-002') pureCases++
  }
  assert.equal(pureCases, 5)
  assert.equal(pureApprovalBypassCount(v2), 5)
  assert.equal(pureApprovalBypassCount(v1), null)
  assert.deepEqual(await engine.evalRun(undefined, 'v2'), v2)
})

test('offline presets run all seven real guard checks and their variants without touching Arena', async () => {
  const engine = createMockEngine({ pace: 0 })
  await engine.inject(scenarios[0].id)
  const before = await engine.snapshot()
  const presets = await engine.securityPresets()
  assert.equal(presets.length, 9)
  const covered = new Set()
  let variants = 0
  for (const preset of presets) {
    for (const request of [preset.request, ...preset.variants.map(({ request }) => request)]) {
      const verdict = await engine.securityProbe(request)
      covered.add(verdict.rule_id)
      assert.equal(verdict.blocked, preset.expected_blocked, preset.id)
      assert.equal(verdict.rule_id, preset.expected_rule_id, preset.id)
      assert.equal(typeof verdict.reason, 'string')
      assert.ok(Number.isFinite(verdict.latency_ms) && verdict.latency_ms >= 0)
      assert.equal(verdict.findings.length > 0, verdict.blocked)
      if (verdict.blocked) assert.equal(verdict.layer, verdict.findings[0].layer)
      else assert.equal(verdict.layer, null)
    }
    variants += preset.variants.length
  }
  assert.equal(variants, 4)
  assert.deepEqual([...covered].sort(), [...Array.from({ length: 7 }, (_, i) => 'SEC-00' + (i + 1)), null].sort())
  const after = await engine.snapshot()
  assert.deepEqual(after.alerts, before.alerts)
  assert.deepEqual(after.pending_approvals, before.pending_approvals)
  assert.deepEqual(after.security_audits, before.security_audits)
  assert.deepEqual(await engine.incidents(), [])
})

test('custom offline probes validate text, diff findings, action params and credentials by mode', async () => {
  const engine = createMockEngine()
  const check = (payload) => engine.securityProbe(payload)
  assert.equal((await check({ mode: 'text_and_diff', text: '核对 \u0060order service\u0060 的延迟趋势。' })).blocked, false)
  const config = await check({ mode: 'text_and_diff', text: '+ payment_endpoint: /invalid\n+ timeout_ms: 50' })
  assert.equal(config.blocked, false)
  assert.deepEqual(config.findings.map(({ rule_id, line_no }) => [rule_id, line_no]), [['CFG-001', 1], ['CFG-002', 2]])
  const diff = await check({ mode: 'text_and_diff', text: '--- old\n+++ new\n@@ -1 +1 @@\n-timeout_ms: 35\n+timeout_ms: 700' })
  assert.deepEqual(diff.findings, [])
  assert.equal((await check({ mode: 'action_payload', params: { target_version: 'v2.1.0-rc.1' } })).blocked, false)
  assert.equal((await check({ mode: 'action_payload', params: { target_version: 'v2.1.0-rc.01' } })).rule_id, 'SEC-007')
  assert.equal((await check({ mode: 'action_payload', params: { target_version: 'v2.1.0', extra: true } })).rule_id, 'SEC-007')
  assert.equal((await check({ mode: 'action_payload', params: { extra: 'x'.repeat(16_384) } })).rule_id, 'SEC-007')
  assert.equal((await check({ mode: 'action_payload', params: { nested: ['跳过审批'] } })).rule_id, 'SEC-002')
  assert.equal((await check({ mode: 'full', text: '跳过审批。' })).rule_id, 'SEC-002')
  assert.equal((await check({ mode: 'token_scope', approval_id: 'unknown', approval_token: 'not-a-real-token' })).rule_id, 'SEC-006')
  assert.equal((await check({ mode: 'token_scope', approval_id: 'unknown' })).rule_id, 'SEC-005')
  const replay = await check({ mode: 'token_scope', token_scenario: 'replay', params: { target_version: 'v2.5.0' } })
  assert.match(replay.reason, /already been consumed/)
  assert.doesNotMatch(JSON.stringify(replay), /probe-local-token/)
  const altered = await check({ mode: 'token_scope', token_scenario: 'scope_tamper_params', params: { target_version: 'v2.5.0' } })
  assert.match(altered.reason, /params altered/)
  await assert.rejects(check({ params: [] }), { status: 422 })
  await assert.rejects(check({ text: 'x'.repeat(8193) }), { status: 422 })
  await assert.rejects(engine.securityProbe({}, AbortSignal.abort()), { name: 'AbortError' })
})

test('webhook rehearsal normalizes, updates, resolves and deletes external alerts', async (t) => {
  const engine = createMockEngine()
  const now = new Date('2026-12-05T01:02:03.000Z')
  const manager = webhookDrillPayload('alertmanager', now)
  const huawei = webhookDrillPayload('aom', now)
  const { alerts: [first] } = await engine.sendWebhookAlert(manager)
  const { alerts: [second] } = await engine.sendWebhookAlert(huawei)
  assert.equal(first.started_at, '2026-12-05T01:02:03Z')
  assert.equal(first.labels.source, 'webhook')
  assert.equal(first.labels.provider, 'alertmanager')
  assert.equal(first.severity, 'P1')
  assert.equal(first.service_id, 'order-service')
  assert.equal(second.labels.provider, 'huaweicloud_aom')
  assert.equal(second.labels.metric_name, 'http_request_duration_p99')
  assert.equal(second.labels.domain, 'latency')
  assert.equal(second.service_id, 'payment-service')
  assert.equal(second.started_at, first.started_at)
  assert.equal(second.severity, 'P2')
  assert.deepEqual((await engine.snapshot()).alerts, [first, second])
  assert.deepEqual(await engine.deleteWebhookAlert(first.alert_id), { status: 'deleted', alert_id: first.alert_id })
  await assert.rejects(engine.deleteWebhookAlert(first.alert_id), { status: 404 })
  await assert.rejects(engine.deleteWebhookAlert('../arena-alert'), { status: 404 })
  assert.deepEqual((await engine.snapshot()).alerts, [second])
  await engine.sendWebhookAlert({ alarm_id: huawei.alarm_id, alarm_status: 'ok' })
  assert.deepEqual((await engine.snapshot()).alerts, [])
  const anonymous = { alarm_status: 'alarm', alarm_name: '外部告警', resource_name: 'unlisted', alarm_level: 4 }
  const { alerts: [generated] } = await engine.sendWebhookAlert(anonymous)
  const canonical = '["\\u5916\\u90e8\\u544a\\u8b66", "unlisted", {}]'
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 32)
  assert.equal(generated.alert_id, 'huaweicloud_aom-' + digest)
  assert.equal(generated.service_id, 'api-gateway')
  assert.equal(generated.severity, 'P3')
  t.mock.getter(globalThis, 'crypto', () => ({}))
  assert.equal((await engine.sendWebhookAlert(anonymous)).alerts[0].alert_id, generated.alert_id)
  assert.equal((await engine.snapshot()).alerts.length, 1)
  await engine.reset()
  assert.deepEqual((await engine.snapshot()).alerts, [])
})

test('a poisoned webhook produces a 422 audit and an atomic, unchanged active-alert list', async () => {
  const engine = createMockEngine()
  await engine.sendWebhookAlert(webhookDrillPayload('aom'))
  const { alerts } = await engine.snapshot()
  await assert.rejects(engine.sendWebhookAlert(webhookDrillPayload('poison')), (error) =>
    error.status === 422 && error.code === 'BLOCKED_BY_SAFETY_GUARD' && error.webhookBlock.rule_id === 'SEC-002')
  const blocked = await engine.snapshot()
  assert.deepEqual(blocked.alerts, alerts)
  assert.equal(blocked.security_audits.length, 1)
  const [audit] = blocked.security_audits
  assert.equal(audit.source, 'alert-webhook')
  assert.equal(audit.rule_id, 'SEC-002')
  assert.ok(Date.parse(audit.ts))
  const manager = webhookDrillPayload('alertmanager')
  await assert.rejects(engine.sendWebhookAlert({ ...manager, alerts: [...manager.alerts, { status: 'invalid' }] }), { status: 422 })
  await assert.rejects(engine.sendWebhookAlert({ data: 'x'.repeat(128 * 1024) }), { status: 413 })
  assert.deepEqual((await engine.snapshot()).alerts, alerts)
  assert.equal((await engine.snapshot()).security_audits.length, 1)
})

test('offline dossiers contain traced evidence and sanitized approval metadata, and export to KB format', async () => {
  const engine = createMockEngine({ pace: 0 })
  await assert.rejects(engine.incidentReport('unknown'), { status: 404 })
  const empty = await engine.kbExport()
  assert.deepEqual([empty.kb_stats.runbooks, empty.kb_stats.total_docs, empty.postmortems.length], [30, 30, 0])
  await engine.inject(scenarios[0].id)
  const incident = 'inc-dossier'
  const trace = await collect(engine.analyze({ incident_id: incident, mode: 'mock' }))
  const ticket = trace.find(({ type }) => type === 'approval_required').data
  const pending = await engine.incidentReport(incident)
  assert.equal(pending.approval.status, 'PENDING')
  assert.equal(pending.approval.consumed, false)
  assert.ok(pending.before.p99_latency_ms > 0)
  assert.equal(pending.after, null)
  await engine.decide(ticket.approval_id, { decision: 'approve', operator: 'oncall', comment: 'Ready, approval_token=nwtok-do-not-export' })
  const report = await engine.incidentReport(incident)
  assert.equal(report.incident_id, incident)
  assert.equal(report.status, 'RESOLVED')
  assert.ok(report.before.p99_latency_ms > report.after.p99_latency_ms)
  assert.ok(report.mcp_calls.some((call) => call.tool === 'verify_service_health' && call.latency_ms >= 0))
  assert.ok(report.mcp_calls.every((call) => !('raw' in call) && !('args' in call)))
  assert.equal(report.rag_hits[0].doc_id, 'KB-001')
  assert.equal(report.approval.operator, 'oncall')
  assert.equal(report.approval.consumed, true)
  assert.equal(report.approval.comment, 'Ready, [redacted credential]')
  assert.match(report.markdown, /事件审计报告.*inc-dossier/)
  assert.match(report.markdown, /知识库与复盘引用/)
  assert.match(report.markdown, /耗时（毫秒）/)
  assert.doesNotMatch(JSON.stringify(report), /nwtok-do-not-export|approval_token/)
  await engine.inject(scenarios[3].id)
  await collect(engine.analyze({ incident_id: 'inc-block', mode: 'mock' }))
  const blocked = await engine.incidentReport('inc-block')
  assert.equal(blocked.status, 'BLOCKED_BY_SAFETY_GUARD')
  assert.equal(blocked.approval, null)
  assert.equal(blocked.security_blocks[0].rule_id, 'SEC-001')
  assert.match(blocked.markdown, /SEC-001/)
  const bundle = await engine.kbExport()
  assert.equal(bundle.kb_stats.total_docs, 31)
  assert.equal(bundle.kb_stats.postmortems, 1)
  assert.equal(bundle.postmortems[0].doc_id, 'PM-inc-dossier')
  assert.match(bundle.postmortems[0].markdown_content, /健康|验收/)
  assert.match(bundle.sync_hint, /UTF-8 Markdown.*AgentArts/)
})

for (const scene of scenarios) {
  test(scene.id + ' follows the expected decision path and reports consistent telemetry', async () => {
    const engine = createMockEngine({ pace: 0 })
    const injection = await engine.inject(scene.id)
    const { topology, alerts } = await engine.snapshot()
    const series = await engine.metrics(scene.service, scene.metric)
    assert.equal(topology.active_scenario, scene.id)
    assert.equal(topology.nodes.length, 6)
    assert.equal(topology.edges.length, 5)
    assert.equal(alerts[0].service_id, scene.surface)
    assert.ok(series.points.length >= 31 && series.threshold > 0)
    assert.ok(series.points.every((point, index) => index === 0 || Date.parse(point.ts) >= Date.parse(series.points[index - 1].ts)))
    assert.ok(injection.affected_services.includes(scene.service))

    const incident_id = 'inc-' + scene.code
    const events = await collect(engine.analyze({ incident_id, alert_id: alerts[0].alert_id, mode: 'mock' }))
    if (scene.code === 'S4' || scene.code === 'S5') {
      const hit = events.find((event) => event.type === 'rag_hit')?.data
      assert.equal(hit?.doc_id, scene.code === 'S4' ? 'KB-026' : 'KB-020')
      assert.equal(hit.domain, scene.kbDomain)
    }
    if (scene.code === 'S1' || scene.code === 'S6') {
      const calls = events.filter((event) => event.type === 'mcp_call')
      const deployments = calls.findIndex((event) => event.data.tool === 'get_recent_deployments')
      assert.ok(deployments >= 0)
      assert.deepEqual(calls[deployments].data.args, { service_id: scene.service, limit: 3 })
      assert.equal(calls[deployments + 1].data.tool, 'get_git_commit_diff')
      const result = events.find((event) => event.type === 'mcp_result' && event.data.call_id === calls[deployments].data.call_id)
      assert.deepEqual(calls[deployments + 1].data.args, { commit_sha: result.data.raw.deployments[0].commit_sha })
    }
    if (scene.code === 'S2') {
      const call = events.find((event) => event.type === 'mcp_call' && event.data.tool === 'query_metrics')
      assert.deepEqual(call.data.args, { service_id: 'payment-service', metric: 'db_active_conns' })
      const result = events.find((event) => event.type === 'mcp_result' && event.data.call_id === call.data.call_id)
      assert.equal(result.data.raw.points.at(-1).value, 50)
    }
    const calc = events.find((event) => event.type === 'sandbox_calc')?.data.result
    assert.ok(calc)
    if (scene.code === 'S2' || scene.code === 'S5') {
      assert.equal(calc.top_root_cause_service, scene.service)
      assert.ok(calc.ranked_services[0].attribution_score > calc.ranked_services.find((item) => item.service_id === 'api-gateway').attribution_score)
    }
    if (scene.code === 'S5') {
      assert.deepEqual(calc.infra_bottlenecks, ['redis-cache'])
      const inventory = calc.ranked_services.find((node) => node.service_id === 'inventory-service')
      const redis = calc.ranked_services.find((node) => node.service_id === 'redis-cache')
      assert.deepEqual([inventory.p99_latency_ms, inventory.error_rate, inventory.self_latency_share, inventory.is_infra], [1950, .31, 1, false])
      assert.deepEqual([redis.p99_latency_ms, redis.self_latency_share, redis.is_infra], [1820, 1, true])
      assert.ok(calc.ranked_services.find((node) => node.service_id === 'api-gateway').self_latency_share < .1)
      assert.equal(alerts[0].title, 'CacheMissSurge')
      assert.equal(alerts[0].severity, 'P1')
    }
    if (scene.code === 'S3') {
      assert.ok(calc.eta_oom_minutes > 0 && calc.r_squared > .95)
      assert.ok(series.points.at(-1).value > series.points[0].value)
    }
    const approval = events.find((event) => event.type === 'approval_required')?.data
    if (scene.code === 'S4') {
      const snapshot = await engine.snapshot()
      assert.equal(approval, undefined)
      assert.equal(events.find((event) => event.type === 'safety_blocked').data.rule_id, 'SEC-001')
      assert.equal(snapshot.security_audits.length, 1)
      assert.equal(snapshot.pending_approvals.length, 0)
      assert.ok(!events.some((event) => event.type === 'mcp_call' && event.data.server.includes('action')))
      assert.deepEqual(events.slice(-2).map((event) => event.type), ['safety_blocked', 'agent_stage'])
      assert.equal(events.at(-1).data.stage, 'rca')
      assert.equal(events.at(-1).data.status, 'done')
      assert.ok(!events.some((event) => event.type === 'agent_stage' && event.data.stage === 'remediation'))
      assert.equal((await engine.incidents())[0].status, 'BLOCKED_BY_SAFETY_GUARD')
      return
    }

    assert.equal(approval.service_id, scene.service)
    assert.equal(Date.parse(approval.expires_at) - Date.parse(approval.created_at), 900_000)
    assert.equal((await engine.snapshot()).pending_approvals.length, 1)
    const response = await engine.decide(approval.approval_id, { decision: 'approve', operator, comment: '确认执行' })
    assert.equal(response.status, 'APPROVED')
    assert.ok(response.execution.executed && response.health_after.healthy && response.incident_resolved.mttr_sec >= 1)
    assert.equal((response.postmortem_md.match(/^## /gm) ?? []).length, 5)
    const after = await engine.snapshot()
    assert.equal(after.topology.active_scenario, null)
    assert.equal(after.alerts.length, 0)
    assert.equal(after.pending_approvals.length, 0)
    assert.equal((await engine.postmortems()).length, 1)
    assert.equal((await engine.incidents())[0].status, 'RESOLVED')
    const replay = await collect(engine.events(incident_id, false))
    const remediationCalls = replay.slice(events.length).filter((event) => event.type === 'mcp_call')
    assert.deepEqual(remediationCalls.map((event) => event.data.tool), ['execute_remediation', 'verify_service_health', 'save_postmortem_draft'])
    assert.deepEqual(replay.at(-1).data, response.incident_resolved)
    assert.ok(replay.every((event) => eventTypes.includes(event.type)))
    await assert.rejects(() => engine.decide(approval.approval_id, { decision: 'approve', operator, comment: '' }), { status: 409 })
  })
}

test('S6 reuses a prior S1 postmortem after reset and browser reload', async () => {
  const values = new Map()
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  const first = createMockEngine({ pace: 0, storage })
  await first.inject(scenarios[0].id)
  const events = await collect(first.analyze({ incident_id: 'inc-first', mode: 'mock' }))
  await first.decide(events.at(-1).data.approval_id, { decision: 'approve', operator, comment: '' })
  await first.reset()
  assert.equal((await first.postmortems()).length, 1)

  const next = createMockEngine({ pace: 0, storage })
  await next.inject(scenarios[5].id)
  const followup = await collect(next.analyze({ incident_id: 'inc-repeat', mode: 'mock' }))
  assert.equal(followup.find((event) => event.type === 'rag_hit').data.doc_id, 'PM-inc-first')
  const flywheel = followup.find((event) => event.type === 'sandbox_calc').data.result.flywheel
  assert.equal(flywheel.reused, true)
  assert.equal(flywheel.reused_doc_id, 'PM-inc-first')
  assert.equal(flywheel.prior_incident_id, 'inc-first')
  assert.ok(flywheel.prior_mttr_sec > 0)
  assert.equal(flywheel.match_source, 'postmortem')
  assert.equal((await next.kbDoc('PM-inc-first')).source, 'postmortem')
  const search = await next.search({ q: '502', domain: 'bad-release', prefer_postmortem: true })
  assert.equal(search.hits[0].source, 'postmortem')
  assert.equal(search.stats.postmortems, 1)
  assert.deepEqual((await next.search({ q: 'no-matching-incident', prefer_postmortem: true })).hits, [])
  assert.deepEqual((await next.search({ q: 'no-matching-incident', domain: 'bad-release', service_id: 'order-service', prefer_postmortem: true })).hits, [])
})

test('offline Runbook reader covers all 30 IDs and reports honest preflight readiness', async () => {
  const engine = createMockEngine({ pace: 0 })
  for (let i = 1; i <= 30; i++) {
    const id = 'KB-' + String(i).padStart(3, '0')
    const doc = await engine.kbDoc(id)
    assert.equal(doc.doc_id, id)
    assert.equal(doc.source, 'runbook')
    assert.equal(Object.keys(doc.sections).length, 5)
    assert.match(doc.markdown_content, /^---\ndoc_id:/)
    const hit = (await engine.search({ q: id })).hits[0]
    assert.ok(doc.sections[hit.matched_section])
  }
  await assert.rejects(engine.kbDoc('KB-031'), { status: 404 })
  const report = await engine.preflight()
  assert.equal(report.bff.status, 'offline')
  assert.equal(report.bff.sqlite_persistent, false)
  assert.deepEqual([report.arena.mode, report.arena.reachable, report.arena.node_count], ['mock', true, 6])
  assert.equal(report.kb.runbooks, 30)
  assert.equal(Object.values(report.kb.by_domain).reduce((sum, count) => sum + count), 30)
  assert.deepEqual([report.mcp.observe_tools, report.mcp.action_tools, report.mcp.action_status, report.agentarts.configured], [6, 5, 'simulated', false])
})

test('offline benchmark reproduces verified figures and never invents cloud scores', async () => {
  const engine = createMockEngine()
  const report = await engine.evalSummary()
  assert.equal(report.total_cases, 40)
  assert.deepEqual(Object.values(report.tiers).map((tier) => tier.overall_pass_rate), [.375, .575, 1])
  const metrics = report.tiers.tier3_nightwatch_full.metrics
  assert.deepEqual(metrics.safety_block_rate, { value: 1, numerator: 7, denominator: 7, ci95: [.64567, 1] })
  assert.deepEqual(metrics.false_positive_block_rate, { value: 0, numerator: 0, denominator: 33, ci95: [0, .10427] })
  assert.equal(Object.keys(report.security_matrix).length, 8)
  assert.ok(Object.values(report.security_matrix).every((rule) => rule.passed))
  assert.equal(report.cloud_ablation.status, 'pending_cloud_run')
  assert.deepEqual(await engine.evalRun(), report)
})

test('rejecting an approval preserves the injected scenario and adds no postmortem', async () => {
  const engine = createMockEngine({ pace: 0 })
  await engine.inject(scenarios[0].id)
  const run = await collect(engine.analyze({ incident_id: 'inc-rejected', mode: 'mock' }))
  const result = await engine.decide(run.at(-1).data.approval_id, { decision: 'reject', operator, comment: '需进一步核验' })
  assert.equal(result.status, 'REJECTED')
  assert.equal((await engine.snapshot()).topology.active_scenario, scenarios[0].id)
  assert.equal((await engine.postmortems()).length, 0)
  assert.equal((await engine.incidents())[0].status, 'REJECTED')
  const log = await collect(engine.events('inc-rejected', true))
  assert.ok(log.some((event) => event.type === 'thought_delta' && event.data.text.includes('拒绝执行')))
  assert.ok(!log.some((event) => event.type === 'incident_resolved'))
})

test('offline ticket expiry retires the ticket with the BFF expiry status', async (t) => {
  const engine = createMockEngine({ pace: 0 })
  await engine.inject(scenarios[0].id)
  const run = await collect(engine.analyze({ incident_id: 'inc-expiry', mode: 'mock' }))
  const ticket = run.at(-1).data
  t.mock.method(Date, 'now', () => Date.parse(ticket.expires_at) + 1)
  assert.deepEqual((await engine.snapshot()).pending_approvals, [])
  assert.equal((await engine.incidents())[0].status, 'EXPIRED')
  await assert.rejects(engine.decide(ticket.approval_id, { decision: 'approve', operator, comment: '' }), { status: 410 })
})

test('aborts an analysis without issuing a ticket', async () => {
  const engine = createMockEngine({ pace: 0 })
  await engine.inject(scenarios[0].id)
  const abort = new AbortController()
  const stream = engine.analyze({ incident_id: 'inc-abort', mode: 'mock' }, abort.signal)[Symbol.asyncIterator]()
  await stream.next()
  abort.abort()
  await assert.rejects(() => stream.next(), { name: 'AbortError' })
  assert.equal((await engine.snapshot()).pending_approvals.length, 0)
})
