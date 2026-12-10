import type { Approval, Safety, ToolCall, WarEvent } from './services/contract.ts'
import { asRecord } from './services/sse.ts'
import type { useWarroom } from './useWarroom.ts'

export type Room = ReturnType<typeof useWarroom>
export type Theme = 'daylight' | 'aerospace'
export type Condition = 'sync' | 'nominal' | 'degraded' | 'critical' | 'blocked'

export function readPreference(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}
export function savePreference(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* Available for this session. */ }
}
export function applyTheme(theme: Theme) {
  const dark = theme === 'aerospace'
  const root = document.documentElement
  root.classList.add('theme-switching')
  root.dataset.theme = theme
  root.style.colorScheme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0B0C0E' : '#F6F5F1')
  savePreference('nightwatch.theme', theme)
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')))
}

export function firingAlerts(room: Room) {
  return (room.snapshot?.alerts ?? []).filter((alert) => alert.status === 'firing').sort((a, b) =>
    a.severity.localeCompare(b.severity, undefined, { numeric: true }) || Date.parse(b.started_at) - Date.parse(a.started_at))
}
export function injectionReason(room: Room) {
  return room.action || room.analysisRunning ? '正在处理靶场操作' : room.approvals.length ? '请先处理待审批工单' : ''
}
export function launchReason(room: Room) {
  return injectionReason(room) || (firingAlerts(room).length ? '' : '当前无活跃告警')
}
export function currentCalculation(events: WarEvent[], incident: string, ticket?: Approval) {
  if (ticket && (!incident || ticket.incident_id !== incident)) return undefined
  const frame = ticket ? events.findLastIndex((event) => event.type === 'approval_required' && event.data.approval_id === ticket.approval_id) : -1
  return (frame < 0 ? events : events.slice(0, frame + 1)).findLast((event) => event.type === 'sandbox_calc')
}

export function toolCalls(events: WarEvent[]) {
  const calls = new Map<string, ToolCall>()
  for (const event of events) if (event.type === 'mcp_call') calls.set(event.data.call_id, event.data)
  return calls
}

const readTools = new Set(['query_metrics', 'fetch_service_logs', 'get_recent_deployments', 'get_git_commit_diff'])
const writeMilestones = new Set(['dry_run_remediation', 'execute_remediation', 'verify_service_health', 'save_postmortem_draft'])

export function curatedEvents(events: WarEvent[], calls: Map<string, ToolCall>, cloud = false, streaming = false) {
  const latest = new Map<string, WarEvent>()
  const keep = new Set<WarEvent>()
  let thought: WarEvent | undefined
  for (const event of events) {
    if (event.type === 'thought_delta' && event.data.text.trim()) thought = event
    if (event.type === 'sandbox_calc') latest.set('calc/' + event.data.title, event)
    if (event.type === 'rag_hit') latest.set('doc/' + event.data.doc_id, event)
    if (event.type === 'skill_loaded' || event.type === 'approval_required' || event.type === 'safety_blocked' || event.type === 'incident_resolved') keep.add(event)
    if (event.type !== 'mcp_result') continue
    if (event.data.status !== 'ok') { keep.add(event); continue }
    const call = calls.get(event.data.call_id)
    if (!call) continue
    const raw = asRecord(event.data.raw)
    const hasEvidence = (keys: string[]) => keys.some((key) => Array.isArray(raw[key]) && raw[key].length > 0)
    if (call.tool === 'list_active_alerts' && hasEvidence(['alerts'])) latest.set('alerts', event)
    if (readTools.has(call.tool) && (event.data.summary?.trim() || hasEvidence(['points', 'samples', 'logs', 'deployments', 'files']))) latest.set('read/' + call.tool, event)
    if (call.server === 'nightwatch-action-mcp' && writeMilestones.has(call.tool)) latest.set('write/' + call.tool, event)
  }
  if (thought && (cloud || (streaming && !latest.size && ![...keep].some((event) => event.type !== 'skill_loaded')))) keep.add(thought)
  latest.forEach((event) => keep.add(event))
  return events.filter((event) => keep.has(event))
}

export function recordedProbeRate(events: WarEvent[]) {
  const calls = toolCalls(events)
  const probe = events.findLast((event) => event.type === 'mcp_result' && calls.get(event.data.call_id)?.tool === 'verify_service_health')
  if (probe?.type !== 'mcp_result') return undefined
  const rate = asRecord(probe.data.raw).probe_success_rate
  return typeof rate === 'number' && Number.isFinite(rate) ? rate : undefined
}
export function liveAudits(room: Room, safety?: Safety) {
  const entries = [...room.audits]
  if (safety && !room.trace.historical) {
    const incident = safety.incident_id ?? room.trace.id
    const match = entries.some((item) => item.rule_id === safety.rule_id &&
      (item.incident_id === incident || (!item.incident_id && item.reason === safety.reason)) &&
      (!safety.id || !item.id || safety.id === item.id))
    if (!match) entries.push({ ...safety, incident_id: incident })
  }
  return entries.reverse().sort((a, b) => (Date.parse(b.ts ?? b.blocked_at ?? '') || 0) - (Date.parse(a.ts ?? a.blocked_at ?? '') || 0))
}

export function ownsKeys(event: KeyboardEvent) {
  return event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 ||
    event.composedPath().some((target) => target instanceof Element &&
      Boolean(target.closest('input, textarea, select, [contenteditable], [role="textbox"]')))
}
