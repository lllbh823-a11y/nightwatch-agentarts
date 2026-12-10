import type { DossierApproval, Incident, IncidentReport, Kpis, WarEvent } from './contract.ts'

const credential = '(?:[\\w.-]*[-_])?(?:(?:approval|access|refresh|session)?[-_]?token|password|passwd|client[-_]?secret|secret|authorization|api[-_]?key|access[-_]?key|cookie)(?:[-_]?hash)?'
const keyPattern = new RegExp('^' + credential + '$', 'i')
const assignment = new RegExp('\\b' + credential + "[\"'\\x60]*\\s*[:=]\\s*(?:(?:Bearer|Basic)\\s+)?(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'|[^\\s,;}\\x60]+)", 'gi')

export const isSensitiveKey = (key: string) => keyPattern.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))
export const redactExportText = (value: string) => value.replace(assignment, '[redacted credential]')
  .replace(/https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef]+/gi, '[redacted URL]')
  .replace(/\bBearer\s+[^\s,"';]+/gi, 'Bearer ***')
  .replace(/\b(?:(?:nw)?tok-[\w-]+|[a-f0-9]{64})\b/gi, '***')
  .replace(/\p{Cs}/gu, '?')

function sanitize(value: unknown, depth: number): unknown {
  if (depth >= 20) return '[truncated]'
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !isSensitiveKey(key)).map(([key, item]) => [redactExportText(key), sanitize(item, depth + 1)]))
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return typeof value === 'string' ? redactExportText(value) : value
}

export const redactExport = <T>(value: T) => sanitize(value, 0) as T

function inline(value: unknown) {
  if (value == null || value === '') return '—'
  return (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').trim()
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\\x60*_[\]|~]/g, '\\$&')
}

export function offlineIncidentReport(incident: Incident, events: WarEvent[], audit: { before?: Kpis; auditApproval?: DossierApproval }): IncidentReport {
  const calls = new Map<string, IncidentReport['mcp_calls'][number]>()
  const skills = new Map<string, IncidentReport['skills_used'][number]>()
  const rag_hits: IncidentReport['rag_hits'] = []
  const security_blocks: IncidentReport['security_blocks'] = []
  let approval: DossierApproval | null = null
  let resolution
  for (const entry of events) {
    if (entry.type === 'mcp_call' || entry.type === 'mcp_result') {
      const { call_id } = entry.data
      const call = calls.get(call_id) ?? { call_id, server: null, tool: null, status: null, latency_ms: null, summary: null }
      if (entry.type === 'mcp_call') Object.assign(call, { server: entry.data.server, tool: entry.data.tool })
      else Object.assign(call, { status: entry.data.status, latency_ms: entry.data.latency_ms ?? null, summary: entry.data.summary ?? null })
      calls.set(call_id, call)
    } else if (entry.type === 'skill_loaded') skills.set(entry.data.skill_name, entry.data)
    else if (entry.type === 'rag_hit') {
      const { doc_id, title, source, domain, score, matched_section, snippet, service_scope } = entry.data
      rag_hits.push({ doc_id, title, source, domain, score, matched_section, snippet, service_scope })
    } else if (entry.type === 'safety_blocked') {
      const { rule_id, source, reason, ts } = entry.data
      security_blocks.push({ rule_id, source, reason, ts: ts ?? new Date(entry.receivedAt).toISOString() })
    } else if (entry.type === 'approval_required') {
      const { approval_id, service_id, action_type, risk_level, reason, rollback_plan, params, created_at, expires_at } = entry.data
      approval = { approval_id, service_id, action_type, risk_level, reason, rollback_plan, params, created_at, expires_at,
        status: incident.status === 'PENDING_APPROVAL' ? 'PENDING' : incident.status }
    } else if (entry.type === 'incident_resolved' && incident.status === 'RESOLVED') resolution = entry.data
  }
  const { incident_id, mode, status, domain, root_cause_service, started_at, resolved_at, mttr_sec } = incident
  const report = redactExport<Omit<IncidentReport, 'markdown'>>({
    incident_id, mode, status, domain, root_cause_service, started_at, resolved_at, mttr_sec,
    before: resolution?.before ?? audit.before ?? null, after: resolution?.after ?? null,
    mcp_calls: [...calls.values()], skills_used: [...skills.values()], rag_hits, security_blocks,
    approval: approval ? { ...approval, ...audit.auditApproval } : null,
  })
  const fields = <T extends object>(data: T, headings: [keyof T, string][]) =>
    headings.map(([key, label]) => '- ' + label + '：' + inline(data[key]))
  const table = <T extends object>(rows: T[], columns: [keyof T, string][]) => {
    const row = (values: string[]) => '| ' + values.join(' | ') + ' |'
    return rows.length ? [row(columns.map(([, label]) => label)), row(columns.map(() => '---')),
      ...rows.map((item) => row(columns.map(([key]) => inline(item[key]))))] : ['无记录。']
  }
  const markdown = [
    '# NightWatch 事件审计报告 · ' + inline(report.incident_id), '',
    '## 事件概况', '', ...fields(report, [['mode', '运行模式'], ['status', '状态'], ['domain', '故障域'], ['root_cause_service', '根因服务'],
      ['started_at', '开始时间'], ['resolved_at', '恢复时间'], ['mttr_sec', '恢复耗时（秒）']]),
    '', '## 修复前后指标', '', ...fields(report, [['before', '修复前'], ['after', '修复后']]),
    '', '## MCP 调用与结果', '', ...table(report.mcp_calls, [
      ['call_id', '调用编号'], ['server', '服务端'], ['tool', '工具'], ['status', '结果'], ['latency_ms', '耗时（毫秒）'], ['summary', '摘要']]),
    '', '## 加载的技能', '', ...table(report.skills_used, [['skill_name', '技能'], ['reason', '用途'], ['ts', '时间']]),
    '', '## 知识库与复盘引用', '', ...table(report.rag_hits, [['doc_id', '文档'], ['title', '标题'], ['source', '来源'],
      ['domain', '故障域'], ['service_scope', '服务范围'], ['score', '相关性'], ['matched_section', '章节'], ['snippet', '摘要']]),
    '', '## 安全拦截', '', ...table(report.security_blocks, [['rule_id', '规则'], ['source', '来源'], ['reason', '原因'], ['ts', '时间']]),
    '', '## 人工审批', '', ...(report.approval ? fields(report.approval, [
      ['approval_id', '审批编号'], ['status', '状态'], ['service_id', '服务'], ['action_type', '动作'], ['risk_level', '风险等级'],
      ['reason', '变更原因'], ['rollback_plan', '回退计划'], ['params', '参数'], ['operator', '审批人'], ['comment', '审批意见'],
      ['created_at', '申请时间'], ['expires_at', '到期时间'], ['consumed', '审批凭据已核销'],
    ]) : ['无审批记录。']),
  ]
  if (resolution?.postmortem_md) markdown.push('', '## 事件复盘', '', redactExportText(resolution.postmortem_md).replaceAll('<', '&lt;').replaceAll('>', '&gt;').trim())
  return { ...report, markdown: markdown.join('\n') + '\n' }
}
