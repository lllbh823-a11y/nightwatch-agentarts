export type Mode = 'demo' | 'agentarts' | 'mock'
export type RemoteMode = Exclude<Mode, 'mock'>
export type EngineMode = RemoteMode | 'demo_fallback'
export type NodeStatus = 'healthy' | 'degraded' | 'critical'
export type Metric = 'p99_latency_ms' | 'error_rate' | 'memory_mb' | 'db_active_conns' | 'qps' | 'cpu_percent'
export type Stage = 'triage' | 'rca' | 'remediation' | 'postmortem'
export type Json = Record<string, unknown>

export interface Kpis { error_rate?: number; p99_latency_ms?: number; memory_mb?: number }
export interface ServiceNode extends Required<Kpis> {
  service_id: string
  display_name: string
  status: NodeStatus
  version: string
  qps: number
  memory_limit_mb: number
  is_infra?: boolean
}
export interface Edge { source: string; target: string; p99_latency_ms: number; error_rate: number }
export interface Topology { timestamp: string; active_scenario: string | null; nodes: ServiceNode[]; edges: Edge[] }

export interface Alert {
  alert_id: string
  status: string
  severity: string
  service_id: string
  title: string
  summary: string
  started_at: string
  labels: { domain?: string; env?: string }
}
export interface Approval {
  approval_id: string
  incident_id?: string
  service_id: string
  action_type: string
  risk_level: string
  reason: string
  rollback_plan: string
  params: Json
  status?: string
  created_at?: string
  root_cause_service?: string
}
export interface Safety {
  rule_id: string
  id?: string
  source?: string
  reason: string
  ts?: string
  blocked_at?: string
  incident_id?: string
  excerpt?: string
  payload_excerpt?: string
  payload?: string
}
export interface Snapshot { topology: Topology; alerts: Alert[]; pending_approvals: Approval[]; security_audits?: Safety[]; security_audit_count?: number }
export interface MetricPoint { ts: string; value: number }
export interface Series { service_id: string; metric: Metric; unit: string; threshold: number | null; points: MetricPoint[] }
export interface Stats { total_docs: number; runbooks: number; postmortems: number }
export interface Health { status: string; version: string; arena_mode: string; agentarts_configured: boolean; kb_stats: Stats }
export interface Hit {
  doc_id: string
  title: string
  domain?: string
  source?: 'runbook' | 'postmortem'
  service_scope?: string[]
  score: number
  snippet: string
}
export interface Postmortem {
  doc_id: string
  title: string
  domain: string
  service_scope: string[]
  updated_at: string
  filename: string
  snippet: string
  markdown_content: string
}
export interface SearchRequest { q: string; domain?: string; service_id?: string; top_k?: number; prefer_postmortem?: boolean }
export interface SearchResult { query: string; stats: Stats; hits: Hit[] }
export interface Incident {
  incident_id: string
  mode: string
  engine_mode?: EngineMode
  status: string
  domain: string | null
  root_cause_service: string | null
  started_at: string
  resolved_at: string | null
  mttr_sec: number | null
  event_count: number
}
export interface Resolution {
  incident_id: string
  mttr_sec: number
  root_cause_service: string
  before: Kpis
  after: Kpis
  postmortem_md: string
  postmortem_path?: string
}
export interface Decision { decision: 'approve' | 'reject'; operator: string; comment: string }
export interface DecisionResult {
  ok: boolean
  approval_id: string
  status: string
  message?: string
  execution?: { executed: boolean; execution_id?: string; service_id?: string; action_type?: string; result_message?: string }
  health_after?: Kpis & { service_id: string; healthy: boolean; probe_success_rate: number; checked_at: string }
  postmortem_md?: string
  postmortem_path?: string
  incident_resolved?: Resolution
  reason?: string
  detail?: string | { reason?: string }
}
export interface Injection { ok: boolean; scenario_id: string; injected_at: string; affected_services: string[] }
export interface AnalyzeRequest { incident_id: string; alert_id?: string; mode: Mode }
export interface ToolCall { call_id: string; server: string; tool: string; args: Json; ts?: string }
export interface ToolResult { call_id: string; status: string; latency_ms?: number; summary?: string; raw?: unknown; ts?: string }
export interface Ranking {
  service_id: string
  attribution_score: number
  self_latency_ms?: number
  self_latency_share?: number
  error_rate?: number
}
export interface Finding { rule_id: string; severity: string; file?: string; line_no?: number; line?: string; reason?: string }
export interface Calculation extends Json {
  slope_mb_per_min?: number
  eta_oom_minutes?: number | null
  r_squared?: number
  utilization_pct?: number
  ranked_services?: Ranking[]
  top_root_cause_service?: string
  root_cause_service?: string
  findings?: Finding[]
}
export interface EventData {
  agent_stage: { stage: Stage; agent_name: string; status: 'running' | 'done'; ts?: string; engine_mode?: EngineMode }
  skill_loaded: { skill_name: string; reason: string; ts?: string }
  mcp_call: ToolCall
  mcp_result: ToolResult
  rag_hit: Hit
  sandbox_calc: { title: string; result: Calculation; ts?: string }
  safety_blocked: Safety
  approval_required: Approval
  thought_delta: { stage: Stage; text: string; ts?: string }
  incident_resolved: Resolution
}
export const eventTypes = ['agent_stage', 'skill_loaded', 'mcp_call', 'mcp_result', 'rag_hit', 'sandbox_calc', 'safety_blocked', 'approval_required', 'thought_delta', 'incident_resolved'] as const satisfies readonly (keyof EventData)[]
export type WarEvent = { [K in keyof EventData]: { type: K; data: EventData[K]; receivedAt: number; id?: string } }[keyof EventData]
export type TraceEvent = WarEvent & { lastId?: string }
export interface StreamOptions { lastEventId?: string; onActivity?: () => void }

export interface Warroom {
  snapshot(signal?: AbortSignal): Promise<Snapshot>
  metrics(service: string, metric: Metric, signal?: AbortSignal): Promise<Series>
  postmortems(signal?: AbortSignal): Promise<Postmortem[]>
  search(query: SearchRequest, signal?: AbortSignal): Promise<SearchResult>
  incidents(signal?: AbortSignal): Promise<Incident[]>
  inject(id: string, signal?: AbortSignal): Promise<Injection>
  reset(signal?: AbortSignal): Promise<{ ok: boolean; message: string }>
  analyze(request: AnalyzeRequest, signal?: AbortSignal, options?: StreamOptions): AsyncIterable<WarEvent>
  events(id: string, follow?: boolean, signal?: AbortSignal, options?: StreamOptions): AsyncIterable<WarEvent>
  decide(id: string, request: Decision, signal?: AbortSignal): Promise<DecisionResult>
}
