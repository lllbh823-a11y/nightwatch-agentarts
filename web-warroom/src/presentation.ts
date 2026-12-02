import type { Approval, Safety, WarEvent } from './services/contract.ts'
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
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#101318' : '#F4F5F7')
  savePreference('nightwatch.theme', theme)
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
