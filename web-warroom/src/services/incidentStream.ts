import { ApiError } from './api.ts'
import { requestSignal } from './abort.ts'
import type { DecisionResult, StreamOptions, WarEvent } from './contract.ts'
import { compareSequence, eventKey } from './sse.ts'

type Open = (signal: AbortSignal, options: StreamOptions) => AsyncIterable<WarEvent>
export const terminalStatuses = new Set(['RESOLVED', 'REJECTED', 'BLOCKED_BY_SAFETY_GUARD', 'NO_ACTIVE_ALERT', 'REMEDIATION_FAILED', 'CANCELLED',
  'BLOCKED', 'COMPLETED', 'FAILED', 'EXPIRED', 'RESET'])
export const terminalEvent = (event: WarEvent) => event.type === 'incident_resolved' || event.type === 'safety_blocked'
export function incidentOutcome(status: string, approval_id = ''): DecisionResult | null {
  if (!['REMEDIATION_FAILED', 'REJECTED', 'FAILED', 'EXPIRED'].includes(status)) return null
  return { ok: status === 'REJECTED', status, approval_id }
}
export interface Cursor { id?: string; legacy: Map<string, number> }
export const createCursor = (): Cursor => ({ legacy: new Map() })

export function remember(cursor: Cursor, event: WarEvent) {
  if (event.id) cursor.id = event.id
  else {
    const key = eventKey(event)
    cursor.legacy.set(key, (cursor.legacy.get(key) ?? 0) + 1)
  }
}

export async function streamIncident({
  initial, follow, signal, cursor, onEvent, flush, completed, idleMs = 45_000, retries = 3,
}: {
  initial?: Open
  follow: Open
  signal: AbortSignal
  cursor: Cursor
  onEvent: (event: WarEvent) => boolean
  flush: () => void
  completed: (signal: AbortSignal) => Promise<boolean>
  idleMs?: number
  retries?: number
}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    signal.throwIfAborted()
    const open = attempt === 0 && initial ? initial : follow
    const connection = new AbortController()
    const { signal: combined, dispose } = requestSignal([connection.signal, signal])
    const resumeId = cursor.id
    const seenIds = new Set<string>()
    const legacy = open === initial ? new Map<string, number>() : new Map(cursor.legacy)
    let timer: ReturnType<typeof setTimeout>
    let interrupted = false
    const timeout = new Error('事件流长时间无响应')
    let lastError: unknown = new Error('事故事件流提前关闭')
    const onActivity = () => {
      clearTimeout(timer)
      timer = setTimeout(() => connection.abort(timeout), idleMs)
    }
    try {
      onActivity()
      for await (const item of open(combined, { lastEventId: resumeId, onActivity })) {
        combined.throwIfAborted()
        onActivity()
        if (item.id) {
          if (seenIds.has(item.id) || (resumeId && (item.id === resumeId || compareSequence(item.id, resumeId) < 0))) continue
          seenIds.add(item.id)
        } else if (legacy.size) {
          const key = eventKey(item)
          const count = legacy.get(key)
          if (count) {
            if (count === 1) legacy.delete(key)
            else legacy.set(key, count - 1)
            continue
          }
        }
        remember(cursor, item)
        if (onEvent(item)) return attempt > 0
      }
    } catch (error) {
      signal.throwIfAborted()
      // A failed analyze POST is never resubmitted. Client errors are final,
      // except for a follow request racing the creation of the incident.
      if (error instanceof ApiError && error.status < 500 && !(open === follow && error.status === 404)) throw error
      lastError = error
      interrupted = true
    } finally {
      clearTimeout(timer!)
      dispose()
      flush()
    }
    signal.throwIfAborted()
    if (await completed(signal)) return interrupted || attempt > 0
    if (attempt === retries) throw lastError
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 350 * (attempt + 1))
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
    })
  }
}
