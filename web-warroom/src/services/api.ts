import type { AnalyzeRequest, DecisionResult, Health, Incident, Injection, Metric, Postmortem, SearchRequest, SearchResult, Series, Snapshot, StreamOptions, Warroom } from './contract.ts'
import { asRecord, asText, readEventStream } from './sse.ts'

const prefix = '/api/v1/warroom'
export const resolveApiBase = (raw?: string) => raw === undefined ? 'http://127.0.0.1:8000' : raw.trim().replace(/\/+$/, '')
const base = resolveApiBase(import.meta.env?.VITE_API_BASE_URL)
const token = import.meta.env?.VITE_WARROOM_API_TOKEN?.trim()

export function formatDetail(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.map(formatDetail).filter(Boolean).join('；')
  if (value === null || typeof value !== 'object') return ''
  const { loc, msg, message, reason, detail, code, ...fields } = asRecord(value)
  if (typeof msg === 'string') {
    const location = Array.isArray(loc) ? loc.filter((item) => typeof item === 'string' || typeof item === 'number').join('.') : ''
    return location ? location + ' · ' + msg : msg
  }
  const messages = [...new Set([reason, message, detail].map(formatDetail).filter(Boolean))]
  if (messages.length) return messages.join(' · ')
  const descriptions = Object.entries(fields).flatMap(([key, item]) => {
    const text = formatDetail(item)
    return text ? [key + ' · ' + text] : []
  })
  return descriptions.join('；') || asText(code)
}

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly detail: string

  constructor(status: number, payload?: unknown) {
    const data = asRecord(payload)
    const detail = formatDetail(data.detail ?? payload) || 'BFF 请求失败 · HTTP ' + status
    super(detail)
    this.name = 'ApiError'
    this.status = status
    this.code = asText(data.code) || asText(asRecord(data.detail).code) || undefined
    this.detail = detail
  }
}

type RequestOptions = { body?: unknown; method?: string; signal?: AbortSignal; timeoutMs?: number; stream?: StreamOptions }
async function request(path: string, { body, method, signal, timeoutMs, stream }: RequestOptions = {}) {
  const timeout = stream ? undefined : AbortSignal.timeout(timeoutMs ?? (method === 'POST' || body !== undefined ? 60_000 : 4_000))
  const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout
  const response = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    signal: combined,
    cache: 'no-store',
    headers: {
      Accept: stream ? 'text/event-stream' : 'application/json',
      ...(token ? { 'X-Warroom-Token': token } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(stream?.lastEventId ? { 'Last-Event-ID': stream.lastEventId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => null))
  return response
}

async function json<T>(path: string, options?: Parameters<typeof request>[1]): Promise<T> {
  return (await request(path, options)).json() as Promise<T>
}

async function* events(path: string, signal?: AbortSignal, stream: StreamOptions = {}, body?: AnalyzeRequest) {
  const response = await request(prefix + path, { body, signal, stream })
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('BFF 未返回 SSE 事件流')
  }
  yield* readEventStream(response.body, { signal, onActivity: stream.onActivity })
}

export const probeHealth = (signal?: AbortSignal) => json<Health>('/health', { signal })

export const remote: Warroom = {
  snapshot: (signal) => json<Snapshot>(prefix + '/snapshot', { signal }),
  metrics(service: string, metric: Metric, signal?: AbortSignal) {
    const query = new URLSearchParams({ service_id: service, metric, window_minutes: '15' })
    return json<Series>(prefix + '/metrics?' + query, { signal })
  },
  async postmortems(signal) {
    return (await json<{ postmortems: Postmortem[] }>(prefix + '/postmortems?limit=100', { signal })).postmortems
  },
  search(options: SearchRequest, signal?: AbortSignal) {
    const query = new URLSearchParams({ q: options.q, top_k: String(options.top_k ?? 3) })
    if (options.domain) query.set('domain', options.domain)
    if (options.service_id) query.set('service_id', options.service_id)
    if (options.prefer_postmortem) query.set('prefer_postmortem', 'true')
    return json<SearchResult>(prefix + '/kb/search?' + query, { signal })
  },
  async incidents(signal) {
    return (await json<{ incidents: Incident[] }>(prefix + '/incidents?limit=20', { signal })).incidents
  },
  inject: (id, signal) => json<Injection>(prefix + '/chaos/inject', { body: { scenario_id: id }, signal }),
  reset: (signal) => json(prefix + '/chaos/reset', { method: 'POST', signal }),
  analyze: (body, signal, options) => events('/incidents/analyze', signal, options, body),
  events: (id, follow = false, signal, options) => events('/incidents/' + encodeURIComponent(id) + '/events?follow=' + follow, signal, options),
  decide: (id, body, signal) => json<DecisionResult>(prefix + '/approvals/' + encodeURIComponent(id) + '/decision', { body, signal, timeoutMs: 150_000 }),
}
