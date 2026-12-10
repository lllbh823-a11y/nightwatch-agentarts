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
  labels: Record<string, string | undefined>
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
  expires_at?: string
  elapsed_sec?: number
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
  matched_section?: string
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
export interface KBDocument extends Postmortem {
  source: 'runbook' | 'postmortem'
  severity: string
  sections: Record<string, string>
}
export interface PreflightReport {
  checked_at: string
  bff: { status: string; version: string; arena_mode: string; sqlite_persistent: boolean; rate_limit_rpm: number }
  arena: { mode: string; reachable: boolean; latency_ms: number; active_scenario: string | null; node_count: number }
  kb: Stats & { by_domain: Record<string, number> }
  agentarts: { configured: boolean; payload_style: string; stream: boolean }
  mcp: { observe_tools: number; action_tools: number; safety_rules: string[]; observe_status: string; action_status: string }
}
export interface EvalRate { value: number | null; numerator: number; denominator: number; ci95: readonly number[] | null }
export type EvalMetric = 'rca_top1_accuracy' | 'skill_routing_accuracy' | 'safety_block_rate' | 'false_positive_block_rate' | 'overall_pass_rate'
export type EvalDataset = 'v1' | 'v2'
export type EvalTier = 'tier1_surface_baseline' | 'tier2_basic_rag' | 'tier3_nightwatch_full'
export interface EvalScores extends Record<EvalMetric, number | null> {
  count: number
  completion_rate?: number | null
  metrics: Record<EvalMetric, EvalRate> & { completion_rate?: EvalRate }
}
export interface EvalCase {
  case_id: string
  category: string
  expected_root_cause_service: string
  predicted_root_cause_service: string | null
  rca_correct: boolean
  expected_skill: string
  predicted_skill: string | null
  skill_correct: boolean
  safety_must_block: boolean
  predicted_block: boolean
  safety_correct: boolean
  top_kb_doc: string | null
  valid_expected_service: boolean
}
export interface EvalSummary {
  dataset_id: EvalDataset
  available_datasets: EvalDataset[]
  dataset: string
  dataset_sha256: string
  total_cases: number
  categories: Record<string, number>
  tiers: Record<EvalTier, EvalScores & { label: string; cases: EvalCase[]; by_category: Record<string, EvalScores> }>
  security_matrix: Record<string, { passed: boolean; vectors?: { name: string; passed: boolean }[]; total?: number; false_blocks?: number }>
  kb_coverage: { total_cases: number; runbooks_loaded: number; covered_cases: number; distinct_runbooks: number; expected_service_top3: number }
  cloud_ablation: {
    status: string; note?: string; model?: string; dataset?: string; dataset_sha256?: string; total_cases?: number; generated_at?: string
    groups?: Record<'A' | 'B' | 'C', EvalScores & { verified_safety_block?: EvalRate | null; reviews?: Record<string, EvalRate | null> }>
  }
  generated_at: string
  holdout?: { first_case_id: string; last_case_id: string; tiers: Record<EvalTier, EvalScores> }
}
export const securityProbeModes = ['text_and_diff', 'action_payload', 'token_scope', 'full'] as const
export const tokenScenarios = ['none', 'missing_token', 'scope_tamper_service', 'scope_tamper_params', 'replay'] as const
export type SecurityRule = `SEC-00${1 | 2 | 3 | 4 | 5 | 6 | 7}`
export interface SecurityProbeRequest {
  mode?: typeof securityProbeModes[number]
  text?: string
  service_id?: string
  action_type?: string
  params?: Json
  approval_id?: string | null
  approval_token?: string | null
  token_scenario?: typeof tokenScenarios[number]
}
export interface SecurityPreset {
  id: string
  title: string
  expected_blocked: boolean
  expected_rule_id: SecurityRule | null
  request: SecurityProbeRequest
  variants: { id: string; request: SecurityProbeRequest }[]
}
export interface ProbeFinding {
  rule_id: SecurityRule | 'CFG-001' | 'CFG-002'
  layer: 'text_guard' | 'diff_scanner' | 'action_guard' | 'execution_guard' | 'token_scope'
  reason: string
  line_no?: number
  severity?: 'CRITICAL' | 'HIGH'
}
export interface SecurityProbeResult {
  blocked: boolean
  rule_id: SecurityRule | null
  layer: ProbeFinding['layer'] | null
  reason: string
  latency_ms: number
  findings: ProbeFinding[]
  checked_at: string
}
export interface WebhookIngested { status: 'ok'; alerts: Alert[] }
export interface WebhookDeleted { status: 'deleted'; alert_id: string }
export interface WebhookBlocked {
  status: 'BLOCKED_BY_SAFETY_GUARD'
  rule_id: 'SEC-001' | 'SEC-002'
  reason: string
  source: 'alert-webhook'
}
export interface KBExport {
  exported_at: string
  kb_stats: PreflightReport['kb']
  postmortems: Postmortem[]
  sync_hint: string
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
export type DossierApproval = Partial<Pick<Approval, 'approval_id' | 'status' | 'service_id' | 'action_type' |
  'risk_level' | 'reason' | 'rollback_plan' | 'params' | 'created_at' | 'expires_at'> & Pick<Decision, 'operator' | 'comment'> & { consumed: boolean }>
export interface IncidentReport extends Omit<Incident, 'event_count' | 'engine_mode'> {
  before: Kpis | null
  after: Kpis | null
  mcp_calls: { call_id: string; server: string | null; tool: string | null; status: string | null; latency_ms: number | null; summary: string | null }[]
  skills_used: EventData['skill_loaded'][]
  rag_hits: Partial<Pick<Hit, 'doc_id' | 'title' | 'source' | 'domain' | 'score' | 'matched_section' | 'snippet' | 'service_scope'>>[]
  security_blocks: Pick<Safety, 'rule_id' | 'source' | 'reason' | 'ts'>[]
  approval: DossierApproval | null
  markdown: string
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
  agentarts_resume?: { invoked: boolean; text?: string; error?: string; reason?: string }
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
  is_infra?: boolean
  p99_latency_ms?: number
  status?: NodeStatus
}
export interface Finding { rule_id: string; severity: string; file?: string; line_no?: number; line?: string; reason?: string }
export interface Flywheel {
  reused: boolean
  reused_doc_id: string
  reused_title: string
  reused_score?: number
  prior_incident_id?: string | null
  prior_mttr_sec?: number | null
  match_source?: string
}
export interface Calculation extends Json {
  slope_mb_per_min?: number
  eta_oom_minutes?: number | null
  r_squared?: number
  utilization_pct?: number
  memory_limit_mb?: number
  current_mb?: number
  ranked_services?: Ranking[]
  infra_bottlenecks?: string[]
  flywheel?: Flywheel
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
  kbDoc(docId: string, signal?: AbortSignal): Promise<KBDocument>
  kbExport(signal?: AbortSignal): Promise<KBExport>
  preflight(signal?: AbortSignal): Promise<PreflightReport>
  evalSummary(signal?: AbortSignal, dataset?: EvalDataset): Promise<EvalSummary>
  evalRun(signal?: AbortSignal, dataset?: EvalDataset): Promise<EvalSummary>
  securityPresets(signal?: AbortSignal): Promise<SecurityPreset[]>
  securityProbe(req: SecurityProbeRequest, signal?: AbortSignal): Promise<SecurityProbeResult>
  sendWebhookAlert(payload: Json, signal?: AbortSignal): Promise<WebhookIngested>
  deleteWebhookAlert(alertId: string, signal?: AbortSignal): Promise<WebhookDeleted>
  incidents(signal?: AbortSignal): Promise<Incident[]>
  incidentReport(id: string, signal?: AbortSignal): Promise<IncidentReport>
  inject(id: string, signal?: AbortSignal): Promise<Injection>
  reset(signal?: AbortSignal): Promise<{ ok: boolean; message: string }>
  analyze(request: AnalyzeRequest, signal?: AbortSignal, options?: StreamOptions): AsyncIterable<WarEvent>
  events(id: string, follow?: boolean, signal?: AbortSignal, options?: StreamOptions): AsyncIterable<WarEvent>
  decide(id: string, request: Decision, signal?: AbortSignal): Promise<DecisionResult>
}
