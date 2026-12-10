import type { Calculation, EngineMode, Finding, Flywheel, Json, Kpis, Ranking, Stage, TraceEvent, WarEvent } from './contract.ts'

export interface Frame { event: string; data: string; id?: string }

export function createFrameParser(onComment?: () => void) {
  let line = ''
  let skipLF = false
  let type = ''
  let id: string | undefined
  let values: string[] = []

  function readLine(frames: Frame[]) {
    if (line === '') {
      if (values.length) frames.push({ event: type || 'message', data: values.join('\n'), id })
      type = ''
      values = []
      return
    }
    if (line.startsWith(':')) {
      onComment?.()
      return
    }
    const split = line.indexOf(':')
    const field = split < 0 ? line : line.slice(0, split)
    const value = split < 0 ? '' : line.slice(split + 1).replace(/^ /, '')
    if (field === 'event') type = value
    if (field === 'data') values.push(value)
    if (field === 'id' && !value.includes('\0')) id = value || undefined
  }

  return {
    push(chunk: string) {
      const frames: Frame[] = []
      for (const ch of chunk) {
        if (ch === '\n' && skipLF) {
          skipLF = false
          continue
        }
        skipLF = ch === '\r'
        if (ch === '\n' || ch === '\r') {
          readLine(frames)
          line = ''
        } else line += ch
      }
      return frames
    },
  }
}

export const asRecord = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
export const asText = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback
const string = (value: unknown) => typeof value === 'string' ? value : undefined
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
const stage = (value: unknown): Stage | undefined =>
  value === 'triage' || value === 'rca' || value === 'remediation' || value === 'postmortem' ? value : undefined
export const engineMode = (value: unknown): EngineMode | undefined =>
  value === 'agentarts' || value === 'demo' || value === 'demo_fallback' ? value : undefined

function kpis(value: unknown): Kpis {
  const data = asRecord(value)
  return { error_rate: number(data.error_rate), p99_latency_ms: number(data.p99_latency_ms), memory_mb: number(data.memory_mb) }
}

function findings(value: unknown): Finding[] | undefined {
  if (!Array.isArray(value)) return
  return value.flatMap((item) => {
    const data = asRecord(item)
    const rule_id = string(data.rule_id)
    return rule_id ? [{ rule_id, severity: asText(data.severity), file: string(data.file), line_no: number(data.line_no), line: string(data.line), reason: string(data.reason) }] : []
  })
}

function rankings(value: unknown): Ranking[] | undefined {
  if (!Array.isArray(value)) return
  return value.flatMap((item) => {
    const data = asRecord(item)
    const service_id = string(data.service_id)
    const attribution_score = number(data.attribution_score)
    return service_id && attribution_score !== undefined ? [{
      service_id, attribution_score, self_latency_ms: number(data.self_latency_ms),
      self_latency_share: number(data.self_latency_share), error_rate: number(data.error_rate),
      p99_latency_ms: number(data.p99_latency_ms), is_infra: typeof data.is_infra === 'boolean' ? data.is_infra : undefined,
      status: data.status === 'healthy' || data.status === 'degraded' || data.status === 'critical' ? data.status : undefined,
    }] : []
  })
}

function flywheel(value: unknown): Flywheel | undefined {
  const data = asRecord(value)
  if (typeof data.reused !== 'boolean' || typeof data.reused_doc_id !== 'string' || typeof data.reused_title !== 'string') return
  return { reused: data.reused, reused_doc_id: data.reused_doc_id, reused_title: data.reused_title,
    reused_score: number(data.reused_score), match_source: string(data.match_source),
    prior_incident_id: data.prior_incident_id === null ? null : string(data.prior_incident_id),
    prior_mttr_sec: data.prior_mttr_sec === null ? null : number(data.prior_mttr_sec) }
}

function calculation(value: unknown): Calculation {
  const result = asRecord(value)
  const safe = { ...result }
  for (const key of ['slope_mb_per_min', 'r_squared', 'utilization_pct', 'eta_oom_minutes', 'memory_limit_mb', 'current_mb']) {
    if (number(result[key]) === undefined && !(key === 'eta_oom_minutes' && result[key] === null)) delete safe[key]
  }
  return { ...safe, ranked_services: rankings(result.ranked_services), findings: findings(result.findings),
    infra_bottlenecks: strings(result.infra_bottlenecks), flywheel: flywheel(result.flywheel),
    top_root_cause_service: string(result.top_root_cause_service), root_cause_service: string(result.root_cause_service) }
}

function normalize(frame: Frame, value: unknown): WarEvent | undefined {
  const data = asRecord(value)
  const info = { receivedAt: Date.now(), ...(frame.id ? { id: frame.id } : {}) }
  const ts = string(data.ts)
  const type = frame.event
  switch (type) {
    case 'agent_stage': {
      const phase = stage(data.stage)
      if (!phase || (data.status !== 'running' && data.status !== 'done')) return
      return { ...info, type, data: { stage: phase, status: data.status, agent_name: asText(data.agent_name, phase), ts, engine_mode: engineMode(data.engine_mode) } }
    }
    case 'thought_delta': {
      const phase = stage(data.stage)
      if (!phase || typeof data.text !== 'string' || !data.text) return
      return { ...info, type, data: { stage: phase, text: data.text, ...(ts === undefined ? {} : { ts }) } }
    }
    case 'skill_loaded':
      if (typeof data.skill_name !== 'string' || !data.skill_name) return
      return { ...info, type, data: { skill_name: data.skill_name, reason: asText(data.reason), ts } }
    case 'mcp_call':
      if (typeof data.call_id !== 'string' || !data.call_id || typeof data.tool !== 'string' || !data.tool) return
      return { ...info, type, data: { call_id: data.call_id, tool: data.tool, server: asText(data.server), args: asRecord(data.args), ts } }
    case 'mcp_result':
      if (typeof data.call_id !== 'string' || !data.call_id || typeof data.status !== 'string' || !data.status) return
      return { ...info, type, data: { call_id: data.call_id, status: data.status, summary: string(data.summary), latency_ms: number(data.latency_ms), raw: data.raw, ts } }
    case 'rag_hit':
      if (typeof data.doc_id !== 'string' || !data.doc_id) return
      return { ...info, type, data: { doc_id: data.doc_id, title: asText(data.title, data.doc_id), snippet: asText(data.snippet),
        score: number(data.score) ?? 0, domain: string(data.domain), matched_section: string(data.matched_section),
        source: data.source === 'postmortem' || data.source === 'runbook' ? data.source : undefined,
        service_scope: strings(data.service_scope) } }
    case 'sandbox_calc':
      if (typeof data.title !== 'string' || !data.title) return
      return { ...info, type, data: { title: data.title, result: calculation(data.result), ts } }
    case 'safety_blocked':
      if (typeof data.rule_id !== 'string' || !data.rule_id) return
      return { ...info, type, data: { rule_id: data.rule_id, id: string(data.id), reason: asText(data.reason), source: string(data.source),
        incident_id: string(data.incident_id), ts, blocked_at: string(data.blocked_at), excerpt: string(data.excerpt),
        payload: string(data.payload), payload_excerpt: string(data.payload_excerpt) } }
    case 'approval_required':
      if (typeof data.approval_id !== 'string' || !data.approval_id || typeof data.action_type !== 'string' || !data.action_type
          || typeof data.service_id !== 'string' || !data.service_id || typeof data.risk_level !== 'string' || !data.risk_level) return
      return { ...info, type, data: { ...data, approval_id: data.approval_id, service_id: data.service_id, action_type: data.action_type,
        risk_level: data.risk_level, reason: asText(data.reason), rollback_plan: asText(data.rollback_plan), params: asRecord(data.params),
        incident_id: string(data.incident_id), root_cause_service: string(data.root_cause_service), status: string(data.status), created_at: string(data.created_at),
        expires_at: string(data.expires_at), elapsed_sec: number(data.elapsed_sec) } }
    case 'incident_resolved':
      if (typeof data.incident_id !== 'string' || !data.incident_id) return
      return { ...info, type, data: { incident_id: data.incident_id, root_cause_service: asText(data.root_cause_service),
        mttr_sec: number(data.mttr_sec) ?? 0, before: kpis(data.before), after: kpis(data.after), postmortem_md: asText(data.postmortem_md),
        postmortem_path: string(data.postmortem_path) } }
  }
}

export async function* readEventStream(
  stream: ReadableStream<Uint8Array>,
  { onActivity, signal }: { onActivity?: () => void; signal?: AbortSignal } = {},
): AsyncGenerator<WarEvent> {
  const reader = stream.getReader()
  const parser = createFrameParser(onActivity)
  const decoder = new TextDecoder()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      signal?.throwIfAborted()
      if (value?.length) onActivity?.()
      for (const frame of parser.push(decoder.decode(value, { stream: !done }))) {
        let data: unknown
        try { data = JSON.parse(frame.data) } catch { continue }
        const event = normalize(frame, data)
        if (event) yield event
      }
      if (done) break
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function appendEvents(live: TraceEvent[], incoming: TraceEvent[]): TraceEvent[] {
  if (!incoming.length) return live
  const events = [...live]
  for (const item of incoming) {
    const tail = events.at(-1)
    if (tail?.type === 'thought_delta' && item.type === 'thought_delta' && tail.data.stage === item.data.stage) {
      const lastId = item.lastId ?? item.id ?? tail.lastId
      events[events.length - 1] = { ...tail, ...(lastId ? { lastId } : {}),
        data: { ...tail.data, text: tail.data.text + item.data.text } }
    } else events.push(item)
  }
  return events
}

export function eventKey(event: WarEvent): string {
  const { type } = event
  switch (type) {
    case 'approval_required': return type + ':' + event.data.approval_id
    case 'incident_resolved': return type + ':' + event.data.incident_id
    case 'mcp_call':
    case 'mcp_result': return type + ':' + event.data.call_id
    case 'thought_delta': return type + ':' + event.data.stage + ':' + event.data.text
    default: return type + ':' + JSON.stringify(event.data, (_key, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)
  }
}

// Replay order is authoritative. Place live-only entries before their next
// matched anchor, or by sequence when no later anchor was seen live.
export function mergeReplay(live: TraceEvent[], replay: WarEvent[]): TraceEvent[] {
  if (!replay.length) return live
  const canonical = appendEvents([], replay)
  const displayed = appendEvents([], live)
  const replayEnd = replay.findLast((item) => item.id)?.id
  const used = new Set<number>()
  const matches = canonical.map((item, position) => {
    const index = displayed.findIndex((entry, i) => {
      if (used.has(i)) return false
      if (item.id && entry.id) {
        return item.id === entry.id || (item.type === 'thought_delta' && entry.type === item.type
          && entry.data.stage === item.data.stage && Boolean(item.lastId)
          && compareSequence(entry.id, item.id) > 0 && compareSequence(entry.id, item.lastId!) <= 0)
      }
      if (item.type === 'thought_delta' && entry.type === item.type && entry.data.stage === item.data.stage) {
        return item.data.text.startsWith(entry.data.text)
          || (position === canonical.length - 1 && entry.data.text.startsWith(item.data.text))
      }
      return eventKey(entry) === eventKey(item)
    })
    if (index >= 0) used.add(index)
    return index
  })
  const before = new Map<number, TraceEvent[]>()
  const positions = new Map(matches.flatMap((index, position) => index < 0 ? [] : [[index, position] as const]))
  let anchor = canonical.length
  for (let i = displayed.length - 1; i >= 0; i--) {
    const position = positions.get(i)
    if (position !== undefined) {
      anchor = position
      continue
    }
    const entry = displayed[i]
    if (entry.type === 'thought_delta' && entry.id && entry.lastId && canonical.some((item) =>
      item.type === 'thought_delta' && item.data.stage === entry.data.stage && item.id && item.lastId
      && compareSequence(entry.id!, item.id) > 0 && compareSequence(entry.lastId!, item.lastId) <= 0)) continue
    const nextById = entry.id && canonical.findIndex((item) => item.id && compareSequence(item.id, entry.id!) > 0)
    const target = typeof nextById === 'number' && nextById >= 0 ? nextById : anchor
    const entries = before.get(target) ?? []
    entries.push(entry)
    before.set(target, entries)
  }
  const merged = canonical.flatMap((item, i) => {
    const entry = displayed[matches[i]]
    let combined = item
    if (entry?.type === 'thought_delta' && item.type === entry.type) {
      const newerTail = !replayEnd ? i === canonical.length - 1 : Boolean(entry.lastId && compareSequence(entry.lastId, replayEnd) > 0)
      combined = { ...item, receivedAt: entry.receivedAt }
      if (newerTail && entry.data.text.startsWith(item.data.text)) {
        combined = { ...combined, ...(entry.lastId ? { lastId: entry.lastId } : {}), data: { ...item.data, text: entry.data.text } }
      }
    } else if (entry && entry.type === item.type && item.type !== 'thought_delta') {
      const enrichment = Object.fromEntries(Object.entries(entry.data).filter(([key, value]) =>
        value !== undefined && (asRecord(item.data)[key] === undefined || key === 'incident_id')))
      const id = item.id ?? entry.id
      combined = { ...item, ...(id ? { id } : {}), receivedAt: entry.receivedAt, data: { ...item.data, ...enrichment } } as TraceEvent
    }
    return [...(before.get(i) ?? []).reverse(), combined]
  })
  return appendEvents([], [...merged, ...(before.get(canonical.length) ?? []).reverse()])
}

export function compareSequence(left: string, right: string): number {
  if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) return 0
  const a = BigInt(left)
  const b = BigInt(right)
  return a > b ? 1 : a < b ? -1 : 0
}
