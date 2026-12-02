import assert from 'node:assert/strict'
import test from 'node:test'
import { createMockEngine } from '../src/services/mockEngine.ts'
import { eventTypes } from '../src/services/contract.ts'
import { scenarios } from '../src/services/scenarios.ts'

const operator = 'oncall-lead'
const collect = (iterable) => Array.fromAsync(iterable)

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
    await assert.rejects(() => engine.decide(approval.approval_id, { decision: 'approve', operator, comment: '' }))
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
  const search = await next.search({ q: '502', domain: 'bad-release', prefer_postmortem: true })
  assert.equal(search.hits[0].source, 'postmortem')
  assert.equal(search.stats.postmortems, 1)
  assert.deepEqual((await next.search({ q: 'no-matching-incident', prefer_postmortem: true })).hits, [])
  assert.deepEqual((await next.search({ q: 'no-matching-incident', domain: 'bad-release', service_id: 'order-service', prefer_postmortem: true })).hits, [])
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
