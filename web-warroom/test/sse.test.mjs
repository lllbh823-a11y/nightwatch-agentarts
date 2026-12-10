import assert from 'node:assert/strict'
import test from 'node:test'
import { appendEvents, createFrameParser, mergeReplay, readEventStream } from '../src/services/sse.ts'
import { eventTypes } from '../src/services/contract.ts'

test('parses comments, multiline data, CRLF chunk boundaries, and persistent event IDs', () => {
  let comments = 0
  const parser = createFrameParser(() => comments++)
  assert.deepEqual(parser.push(': keepalive\r\nid: 7\revent: thought_delta\r\ndata: {"text":\r'), [])
  assert.deepEqual(parser.push('\ndata: "证据已核验"}\r\n\r'), [
    { event: 'thought_delta', data: '{"text":\n"证据已核验"}', id: '7' },
  ])
  assert.deepEqual(parser.push('\ndata: x\n\ndata: incomplete'), [
    { event: 'message', data: 'x', id: '7' },
  ])
  assert.equal(comments, 1)
})

test('decodes split UTF-8 and skips invalid JSON and unknown telemetry frames', async () => {
  const input = new TextEncoder().encode('\uFEFF: keepalive\n\nevent: ignored\ndata: {}\n\nevent: thought_delta\ndata: broken\n\nid: 42\nevent: thought_delta\ndata: {"stage":"rca","text":"守夜人"}\n\n')
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of input) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
  const events = await Array.fromAsync(readEventStream(stream))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'thought_delta')
  assert.equal(events[0].id, '42')
  assert.deepEqual(events[0].data, { stage: 'rca', text: '守夜人' })
  assert.equal(stream.locked, false)
})

const event = (type, data, id) => ({ type, data, receivedAt: 1, ...(id ? { id } : {}) })
const thought = (text, stage = 'rca', id) => event('thought_delta', { stage, text }, id)
const frame = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'
const streamOf = (text) => new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode(text))
    controller.close()
  },
})

test('keepalive-only streams report activity without emitting fake events', async () => {
  let activity = 0
  const events = await Array.fromAsync(readEventStream(streamOf(': keepalive\n\n'), { onActivity: () => activity++ }))
  assert.deepEqual(events, [])
  assert.ok(activity >= 1)
})

test('filters empty events and normalizes optional nested payloads', async () => {
  const events = await Array.fromAsync(readEventStream(streamOf(
    eventTypes.map((type) => frame(type, {})).join('')
    + frame('thought_delta', { stage: {}, text: 'unsafe' })
    + frame('approval_required', { approval_id: 'a' })
    + frame('agent_stage', { stage: 'rca', status: 'running', agent_name: [], engine_mode: 'demo_fallback' })
    + frame('mcp_call', { call_id: 'call', tool: 'inventory', server: {}, args: [] })
    + frame('sandbox_calc', { title: 'rules', result: { findings: [{ rule_id: 'CFG-1' }, {}, null], ranked_services: 'bad' } })
    + frame('incident_resolved', { incident_id: 'incident', before: null, after: { memory_mb: {} } }),
  )))
  assert.deepEqual(events.map(({ type }) => type), ['agent_stage', 'mcp_call', 'sandbox_calc', 'incident_resolved'])
  assert.equal(events[0].data.agent_name, 'rca')
  assert.equal(events[0].data.engine_mode, 'demo_fallback')
  assert.equal(events[1].data.server, '')
  assert.deepEqual(events[1].data.args, {})
  assert.deepEqual(events[2].data.result.findings.map(({ rule_id }) => rule_id), ['CFG-1'])
  assert.equal(events[3].data.after.memory_mb, undefined)
})

test('keeps Wave 4 approval, document match, OOM and attribution fields in replay', async () => {
  const expires_at = '2026-12-02T04:15:00Z'
  const flywheel = { reused: true, reused_doc_id: 'PM-example', reused_title: 'Prior recovery', reused_score: .94,
    prior_incident_id: 'inc-example', prior_mttr_sec: 18, match_source: 'postmortem' }
  const [approval, hit, calc] = await Array.fromAsync(readEventStream(streamOf(
    frame('approval_required', { approval_id: 't', service_id: 'inventory-service', action_type: 'enable_degrade_cache', risk_level: 'L2', expires_at, elapsed_sec: 3.1 })
    + frame('rag_hit', { doc_id: 'KB-020', matched_section: '3. 排查' })
    + frame('sandbox_calc', { title: 'calculation', result: { flywheel, current_mb: 478, memory_limit_mb: 512,
      infra_bottlenecks: ['redis-cache', false], ranked_services: [{ service_id: 'redis-cache', attribution_score: 80, is_infra: true, p99_latency_ms: 1820, self_latency_share: 1 }] } }),
  )))
  assert.deepEqual([approval.data.expires_at, approval.data.elapsed_sec], [expires_at, 3.1])
  assert.equal(hit.data.matched_section, '3. 排查')
  assert.deepEqual(calc.data.result.flywheel, flywheel)
  assert.deepEqual(calc.data.result.infra_bottlenecks, ['redis-cache'])
  assert.deepEqual([calc.data.result.current_mb, calc.data.result.memory_limit_mb], [478, 512])
  assert.equal(calc.data.result.ranked_services[0].is_infra, true)
  assert.equal(calc.data.result.ranked_services[0].p99_latency_ms, 1820)
})

test('coalesces 200 adjacent deltas across batches and preserves stage and event boundaries', () => {
  const chunks = Array.from({ length: 200 }, (_, i) => thought('字', 'rca', String(i + 1)))
  const stage = event('agent_stage', { stage: 'rca', status: 'done' }, '203')
  const first = appendEvents([], chunks.slice(0, 120))
  const result = appendEvents(first, [...chunks.slice(120), thought('修', 'remediation', '201'), thought('复', 'remediation', '202'), stage, thought('结束', 'remediation', '204')])
  assert.equal(first[0].data.text.length, 120)
  assert.deepEqual(result.map(({ type }) => type), ['thought_delta', 'thought_delta', 'agent_stage', 'thought_delta'])
  assert.equal(result[0].data.text, '字'.repeat(200))
  assert.equal(result[0].id, '1')
  assert.equal(result[0].lastId, '200')
  assert.equal(result[1].data.text, '修复')
  assert.equal(result[2], stage)
})

test('uses server replay chronology, restores gaps and preserves client enrichment', () => {
  const first = thought('入', 'rca', '1')
  const missedDelta = thought('口', 'rca', '2')
  const missedCall = event('mcp_call', { call_id: 'c3' }, '3')
  const last = thought('证据', 'rca', '4')
  const approval = event('approval_required', { approval_id: 'apr-1' }, '5')
  const enriched = { ...approval, data: { ...approval.data, incident_id: 'inc-1', elapsed_sec: 1.23 } }
  const terminal = event('incident_resolved', { incident_id: 'inc-1' }, '6')
  const live = appendEvents([], [first, last, enriched, terminal])
  const replay = [first, missedDelta, missedCall, last, approval, terminal]
  const merged = mergeReplay(live, replay)
  assert.deepEqual(merged.map((entry) => entry.id), ['1', '3', '4', '5', '6'])
  assert.equal(merged[0].data.text, '入口')
  assert.equal(merged[2].data.text, '证据')
  assert.deepEqual(merged[3].data, enriched.data)
  assert.deepEqual(mergeReplay(merged, replay), merged)
})

test('preserves repeated legacy deltas and a live suffix beyond a partial replay', () => {
  const delta = thought('证据')
  const approval = event('approval_required', { approval_id: 'apr-1' })
  assert.equal(mergeReplay([delta, delta, approval], [delta, delta, approval])[0].data.text, '证据证据')
  const live = appendEvents([], [thought('数', 'rca', '3'), thought('据', 'rca', '4')])
  assert.deepEqual(mergeReplay(live, [thought('数', 'rca', '3')]), live)
})
