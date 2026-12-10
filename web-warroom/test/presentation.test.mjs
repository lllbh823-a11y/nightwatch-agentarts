import assert from 'node:assert/strict'
import test from 'node:test'
import { curatedEvents, recordedProbeRate, toolCalls } from '../src/presentation.ts'

const event = (type, data) => ({ type, data, receivedAt: 0 })
const call = (call_id, tool, action = false) => event('mcp_call', { call_id, tool, server: action ? 'nightwatch-action-mcp' : 'nightwatch-observe-mcp' })
const result = (call_id, raw = {}, status = 'ok') => event('mcp_result', { call_id, raw, status })
const thought = (text) => event('thought_delta', { text, stage: 'rca' })

test('curated trace keeps independent read evidence, Skill load and Action-MCP milestones in order', () => {
  const calls = [call('1', 'query_metrics'), call('2', 'fetch_service_logs'), call('3', 'get_git_commit_diff'),
    call('4', 'dry_run_remediation', true), call('5', 'verify_service_health', true), call('6', 'query_metrics'),
    call('7', 'execute_remediation', true), call('8', 'save_postmortem_draft', true), call('9', 'execute_remediation')]
  const skill = event('skill_loaded', { skill_name: 'latency-db' })
  const results = [result('1', { points: [{ value: 15 }] }), result('2', { logs: ['pool full'] }),
    result('3', { files: ['config.yml'] }), result('4'), result('5', { probe_success_rate: 1 }),
    result('6', { points: [{ value: 50 }] }), result('7'), result('8'), result('9')]
  const reasoning = thought('最新研判')
  const events = [...calls, skill, ...results, reasoning, thought('   ')]
  const expected = [skill, ...results.slice(1, 8)]
  assert.deepEqual(curatedEvents(events, toolCalls(events)), expected)
  assert.deepEqual(curatedEvents(events, toolCalls(events), true), [...expected, reasoning])
  assert.equal(recordedProbeRate(events), 1)
})

test('curated view shows reasoning before evidence during a local run', () => {
  const reasoning = thought('正在取证')
  const skill = event('skill_loaded', { skill_name: 'oom-triage' })
  const events = [skill, reasoning, thought(' ')]
  assert.deepEqual(curatedEvents(events, new Map(), false, true), [skill, reasoning])
  assert.deepEqual(curatedEvents(events, new Map()), [skill])
  assert.equal(recordedProbeRate(events), undefined)
})
