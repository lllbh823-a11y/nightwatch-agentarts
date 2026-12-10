import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Approval, Decision, DecisionResult, Health, Incident, Metric, Mode, Postmortem, Safety, Series, Snapshot, TraceEvent, WarEvent } from './services/contract.ts'
import { ApiError, formatDetail, probeHealth, remote } from './services/api.ts'
import { requestSignal } from './services/abort.ts'
import { createCursor, incidentOutcome, remember, streamIncident, terminalEvent, terminalStatuses } from './services/incidentStream.ts'
import { createMockEngine } from './services/mockEngine.ts'
import { scenarios } from './services/scenarios.ts'
import { appendEvents, asText, compareSequence, engineMode, mergeReplay } from './services/sse.ts'

const offline = createMockEngine({ storage: {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
} })
const defaultMode: Mode = import.meta.env.VITE_MOCK_MODE === 'true' ? 'mock' : 'demo'
const nominalSelection = { service: 'api-gateway', metric: 'p99_latency_ms' as Metric }
const defaultScenario = scenarios[0].id
const idleTrace = { id: '', mode: '', started: 0, stopped: 0, historical: false, events: [] as TraceEvent[], outcome: null as DecisionResult | null }
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
const pending = (ticket: Approval) => ticket.risk_level !== 'BLOCKED' && (!ticket.status || ticket.status === 'PENDING' || ticket.status === 'PENDING_APPROVAL')
const auditKey = (audit: Safety) => JSON.stringify([audit.id, audit.incident_id, audit.ts ?? audit.blocked_at, audit.rule_id, audit.source, audit.reason])
type Action = 'inject' | 'analyze' | 'reset' | 'approve' | 'reject' | 'replay'
type Toast = { tone: 'error' | 'info'; text: string }
type AuditWatermark = { count?: number; entries: Map<string, number> }

export function resolveSessionEngine(mode: Mode, health: Health | null | undefined, trace: { mode: string; events: WarEvent[] }): 'fallback' | 'cloud' | 'unconfigured' | 'demo' | 'mock' {
  const structured = trace.events.findLast((event) => event.type === 'agent_stage' && engineMode(event.data.engine_mode))
  if (trace.mode === 'demo_fallback' || trace.events.some((event) =>
    (event.type === 'agent_stage' && event.data.engine_mode === 'demo_fallback') ||
    (event.type === 'thought_delta' && asText(event.data.text).includes('[AgentArts 远程调用降级提示]')))) return 'fallback'
  const recorded = engineMode(trace.mode) ?? (trace.mode === 'mock' ? 'mock' : mode)
  if (structured?.type === 'agent_stage' && structured.data.engine_mode) {
    return structured.data.engine_mode === 'agentarts' ? 'cloud' : 'demo'
  }
  if (trace.events.some((event) => event.type === 'agent_stage' && asText(event.data.agent_name).startsWith('Incident Commander'))) return 'cloud'
  return recorded === 'agentarts' ? (health?.agentarts_configured ? 'cloud' : 'unconfigured') : recorded === 'mock' ? 'mock' : 'demo'
}

export function useWarroom() {
  const [mode, setMode] = useState<Mode>(defaultMode)
  const [health, setHealth] = useState<Health | null | undefined>(undefined)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [selection, setSelection] = useState(nominalSelection)
  const [selectedScenario, setSelectedScenario] = useState(defaultScenario)
  const [series, setSeries] = useState<Series | null>(null)
  const [documents, setDocuments] = useState<Postmortem[]>([])
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [trace, setTrace] = useState(idleTrace)
  const [action, setAction] = useState<Action | null>(null)
  const [analysisRunning, setAnalysisRunning] = useState(false)
  const [recovering, setRecovering] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [toast, setToast] = useState<Toast | null>(null)
  const [toastPaused, setToastPaused] = useState(false)
  const [snapshotError, setSnapshotError] = useState(false)
  const [seriesError, setSeriesError] = useState(false)
  const [consumed, setConsumed] = useState<ReadonlySet<string>>(() => new Set())
  const [streamTickets, setStreamTickets] = useState<ReadonlyMap<string, Approval>>(() => new Map())
  const transport = mode === 'mock' ? offline : remote
  const userSelected = useRef(false)
  const healthChecked = useRef(false)
  const autoFallback = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  const operation = useRef<Action | null>(null)
  const deciding = useRef('')
  const activeStream = useRef<AbortController | null>(null)
  const session = useRef({ id: '', cursor: createCursor() })
  const snapshotEpoch = useRef(0)
  const snapshotReads = useRef(0)
  const pollers = useRef<AbortController | null>(null)
  const failureKeys = useRef(new Set<string>())
  const knownTickets = useRef(new Map<string, { ticket: Approval; verifyFrom: number }>())
  const consumedTickets = useRef(new Set<string>())
  const resetAudits = useRef(new Map<typeof transport, AuditWatermark>())
  const activeIncident = useRef('')

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => {
      controller.abort()
      activeStream.current?.abort()
      pollers.current?.abort()
    }
  }, [])

  const notify = useCallback((text: string, tone: Toast['tone'] = 'info') => setToast({ text, tone }), [])
  const refreshNow = useCallback(() => setRefresh((value) => value + 1), [])
  const invalidatePolls = useCallback(() => {
    snapshotEpoch.current++
    pollers.current?.abort()
  }, [])
  const stopStream = useCallback(() => {
    activeStream.current?.abort()
    activeStream.current = null
    setAnalysisRunning(false)
  }, [])
  const startTrace = useCallback((next: typeof idleTrace) => {
    activeIncident.current = next.id
    session.current = { id: next.id, cursor: createCursor() }
    setTrace(next)
  }, [])

  useEffect(() => {
    const abort = new AbortController()
    let timer: number
    async function check() {
      try {
        const status = await probeHealth(abort.signal)
        if (abort.signal.aborted) return
        setHealth(status)
        if (autoFallback.current && mode === 'mock') {
          autoFallback.current = false
          notify('检测到后端 BFF 已上线，可切换 demo / agentarts 模式。')
        }
      } catch {
        if (abort.signal.aborted) return
        setHealth(null)
        if (!healthChecked.current && !userSelected.current && defaultMode !== 'mock') {
          invalidatePolls()
          stopStream()
          startTrace(idleTrace)
          knownTickets.current.clear()
          consumedTickets.current.clear()
          setStreamTickets(new Map())
          setConsumed(new Set())
          setSnapshot(null)
          setSnapshotError(false)
          setSeries(null)
          setSeriesError(false)
          setDocuments([])
          setIncidents([])
          autoFallback.current = true
          setMode('mock')
          notify('BFF 连接失败，已切换到离线演示。')
        }
      } finally {
        if (!abort.signal.aborted) {
          healthChecked.current = true
          timer = window.setTimeout(check, mode === 'mock' ? 12_000 : 10_000)
        }
      }
    }
    if (!healthChecked.current || mode !== 'mock') void check()
    else timer = window.setTimeout(check, 12_000)
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [mode, notify, invalidatePolls, startTrace, stopStream])

  useEffect(() => {
    if (!toast || toast.tone === 'error' || toastPaused) return
    const timer = window.setTimeout(() => setToast(null), 5200)
    return () => window.clearTimeout(timer)
  }, [toast, toastPaused])

  const pollError = useCallback((key: string, error: unknown) => {
    if (!healthChecked.current || failureKeys.current.has(key)) return
    failureKeys.current.add(key)
    notify(key + ' · ' + errorMessage(error), 'error')
  }, [notify])

  const consumeTicket = useCallback((id: string) => {
    if (consumedTickets.current.has(id)) return
    consumedTickets.current.add(id)
    knownTickets.current.delete(id)
    setConsumed(new Set(consumedTickets.current))
    setStreamTickets((previous) => {
      const next = new Map(previous)
      next.delete(id)
      return next
    })
  }, [])

  const readReplay = useCallback(async (id: string, signal: AbortSignal) => {
    const events: WarEvent[] = []
    const replay = requestSignal([signal], 10_000)
    try {
      for await (const event of transport.events(id, false, replay.signal)) events.push(event)
      replay.signal.throwIfAborted()
      return events
    } finally { replay.dispose() }
  }, [transport])

  const reconcileReplay = useCallback(async (id: string, signal: AbortSignal) => {
    try {
      const replay = await readReplay(id, signal)
      if (signal.aborted || activeIncident.current !== id) return
      if (!activeStream.current && session.current.id === id) {
        const replayCursor = createCursor()
        for (const event of replay) remember(replayCursor, event)
        const cursor = session.current.cursor
        if (replayCursor.id && (!cursor.id || compareSequence(replayCursor.id, cursor.id) >= 0)) cursor.id = replayCursor.id
        for (const [key, count] of replayCursor.legacy) cursor.legacy.set(key, Math.max(cursor.legacy.get(key) ?? 0, count))
      }
      setTrace((state) => state.id === id ? { ...state, events: mergeReplay(state.events, replay) } : state)
    } catch {
      // The decision or conflict notice remains authoritative if replay fails.
    }
  }, [readReplay])

  const expireTicket = useCallback((ticket: Approval, notice: string) => {
    consumeTicket(ticket.approval_id)
    const id = ticket.incident_id
    if (id && id === activeIncident.current) {
      stopStream()
      setTrace((state) => state.id === id && !state.stopped ? { ...state, stopped: Date.now() } : state)
      setRecovering(id)
    }
    notify(notice)
  }, [consumeTicket, notify, stopStream])

  const commitSnapshot = useCallback((fresh: Snapshot, read: number) => {
    const ids = new Set<string>()
    for (const ticket of fresh.pending_approvals.filter(pending)) {
      ids.add(ticket.approval_id)
      if (!consumedTickets.current.has(ticket.approval_id)) {
        const known = knownTickets.current.get(ticket.approval_id)
        knownTickets.current.set(ticket.approval_id, { ticket: { ...known?.ticket, ...ticket }, verifyFrom: known?.verifyFrom ?? read + 1 })
      }
    }
    for (const [id, { ticket, verifyFrom }] of knownTickets.current) {
      if (id !== deciding.current && read >= verifyFrom && !ids.has(id)) {
        expireTicket(ticket, '审批单已处理、过期或随靶场重置移除。')
      }
    }
    setSnapshot(fresh)
    setSnapshotError(false)
    failureKeys.current.delete('快照读取失败')
  }, [expireTicket])

  useEffect(() => {
    let snapshotTimer: number
    let metricsTimer: number
    let controller: AbortController | undefined
    const pause = () => {
      controller?.abort()
      window.clearTimeout(snapshotTimer)
      window.clearTimeout(metricsTimer)
    }
    function start() {
      pause()
      if (document.hidden) return
      const abort = new AbortController()
      controller = pollers.current = abort
      const epoch = snapshotEpoch.current
      const stale = () => abort.signal.aborted || epoch !== snapshotEpoch.current || document.hidden
      async function loadSnapshot() {
        if (stale()) return
        const read = ++snapshotReads.current
        if (!activeIncident.current) {
          void transport.incidents(abort.signal).then((index) => {
            if (!stale() && !activeIncident.current && read === snapshotReads.current) {
              setIncidents(index)
              failureKeys.current.delete('事故索引读取失败')
            }
          }).catch((error) => { if (!stale() && read === snapshotReads.current) pollError('事故索引读取失败', error) })
        }
        try {
          const result = await transport.snapshot(abort.signal)
          if (stale()) return
          commitSnapshot(result, read)
        } catch (error) {
          if (stale()) return
          setSnapshotError(true)
          pollError('快照读取失败', error)
        } finally {
          if (!stale()) snapshotTimer = window.setTimeout(loadSnapshot, 2000)
        }
      }
      async function loadMetrics() {
        if (stale()) return
        try {
          const result = await transport.metrics(selection.service, selection.metric, abort.signal)
          if (stale()) return
          setSeries(result)
          setSeriesError(false)
          failureKeys.current.delete('指标读取失败')
        } catch (error) {
          if (!stale()) {
            setSeriesError(true)
            pollError('指标读取失败', error)
          }
        } finally {
          if (!stale()) metricsTimer = window.setTimeout(loadMetrics, 2000)
        }
      }
      void loadSnapshot()
      void loadMetrics()
    }
    start()
    document.addEventListener('visibilitychange', start)
    return () => { document.removeEventListener('visibilitychange', start); pause() }
  }, [transport, selection, refresh, commitSnapshot, pollError])

  useEffect(() => {
    const abort = new AbortController()
    const epoch = snapshotEpoch.current
    const stale = () => abort.signal.aborted || epoch !== snapshotEpoch.current
    function read<T>(result: Promise<T>, apply: (data: T) => void, key: string) {
      void result.then((value) => {
        if (stale()) return
        apply(value)
        failureKeys.current.delete(key)
      }).catch((error) => { if (!stale()) pollError(key, error) })
    }
    read(transport.postmortems(abort.signal), setDocuments, '复盘库读取失败')
    if (activeIncident.current) read(transport.incidents(abort.signal), setIncidents, '事故索引读取失败')
    return () => abort.abort()
  }, [transport, refresh, pollError])

  const approvals = useMemo(() => {
    const byId = new Map(streamTickets)
    for (const item of snapshot?.pending_approvals ?? []) {
      if (pending(item) && !consumed.has(item.approval_id)) byId.set(item.approval_id, { ...byId.get(item.approval_id), ...item })
    }
    return [...byId.values()].filter((item) => !consumed.has(item.approval_id))
      .sort((a, b) => Number(b.incident_id === trace.id) - Number(a.incident_id === trace.id))
  }, [snapshot?.pending_approvals, streamTickets, consumed, trace.id])
  const currentSeries = series?.service_id === selection.service && series.metric === selection.metric ? series : null
  const activeScenario = scenarios.find((item) => item.id === snapshot?.topology.active_scenario)
  const audits = useMemo(() => {
    const entries = snapshot?.security_audits ?? []
    const watermark = resetAudits.current.get(transport)
    if (!watermark) return entries
    if (snapshot?.security_audit_count !== undefined && watermark.count !== undefined && snapshot.security_audit_count >= watermark.count) {
      const delta = snapshot.security_audit_count - watermark.count
      return delta ? entries.slice(-delta) : []
    }
    const counts = new Map(watermark.entries)
    return entries.filter((entry) => {
      const key = auditKey(entry)
      const count = counts.get(key) ?? 0
      if (!count) return true
      counts.set(key, count - 1)
      return false
    })
  }, [snapshot, transport])

  const followIncident = useCallback(async (id: string, parent: AbortSignal, options: { initial?: { alert_id?: string }; analysis?: boolean; approval?: Approval; cancel?: AbortSignal } = {}) => {
    const controller = new AbortController()
    stopStream()
    activeStream.current = controller
    if (options.analysis) setAnalysisRunning(true)
    const { signal, dispose } = requestSignal([parent, controller.signal, ...(options.cancel ? [options.cancel] : [])])
    let ticket = options.approval
    let terminal = false
    let timer: number | undefined
    let queue: WarEvent[] = []
    const flush = () => {
      window.clearTimeout(timer)
      timer = undefined
      const batch = queue
      queue = []
      if (!batch.length || parent.aborted || activeStream.current !== controller) return
      setTrace((state) => state.id === id ? { ...state, events: appendEvents(state.events, batch) } : state)
    }
    try {
      let needsReplay = false
      const reconnected = await streamIncident({
        initial: options.initial && ((connection, stream) => transport.analyze({ incident_id: id, mode, ...options.initial }, connection, stream)),
        follow: (connection, stream) => transport.events(id, true, connection, stream),
        signal,
        cursor: session.current.cursor,
        flush,
        completed: async (connection) => {
          if (terminal || (ticket && options.analysis)) return true
          const index = await transport.incidents(connection).catch(() => [])
          if (connection.aborted || activeStream.current !== controller) return false
          const incident = index.find((item) => item.incident_id === id)
          if (!incident) return false
          setIncidents(index)
          terminal = terminalStatuses.has(incident.status)
          if (terminal) needsReplay = true
          const outcome = incidentOutcome(incident.status, ticket?.approval_id)
          if (outcome) {
            setTrace((state) => state.id === id && !state.outcome ? { ...state, outcome } : state)
          }
          return terminal || Boolean(ticket && incident.status === 'PENDING_APPROVAL')
        },
        onEvent: (item) => {
          if (item.type === 'approval_required' && !consumedTickets.current.has(item.data.approval_id) && pending(item.data)) {
            ticket = { ...item.data, incident_id: item.data.incident_id ?? id }
            const approval = ticket
            const existing = knownTickets.current.get(approval.approval_id)
            knownTickets.current.set(approval.approval_id, { ticket: { ...approval, ...existing?.ticket }, verifyFrom: snapshotReads.current + 1 })
            if (!existing) {
              invalidatePolls()
              refreshNow()
            }
            setStreamTickets((state) => new Map(state).set(approval.approval_id, approval))
            if (!options.initial) setAnalysisRunning(false)
          }
          if (terminalEvent(item)) terminal = true
          queue.push(item)
          if (item.type !== 'thought_delta') flush()
          else if (timer === undefined) timer = window.setTimeout(flush, 50)
          return item.type === 'incident_resolved'
        },
      })
      return reconnected || needsReplay
    } finally {
      dispose()
      flush()
      if (!parent.aborted && activeStream.current === controller) {
        activeStream.current = null
        setAnalysisRunning(false)
        const waiting = ticket && !consumedTickets.current.has(ticket.approval_id)
        if (!waiting || terminal) setTrace((state) => state.id === id && !state.stopped ? { ...state, stopped: Date.now() } : state)
        if (terminal) refreshNow()
      }
    }
  }, [transport, mode, invalidatePolls, refreshNow, stopStream])

  const indexedIncident = incidents.find((incident) => incident.incident_id === trace.id)
  const pendingToHydrate = approvals.find((ticket) => ticket.incident_id)
  const analyzing = trace.id ? undefined : incidents.find((incident) => incident.status === 'ANALYZING')
  useEffect(() => {
    const parent = lifetime.current?.signal
    if (!recovering || action || !parent || parent.aborted) return
    if (activeIncident.current !== recovering) {
      setRecovering('')
      return
    }
    const abort = new AbortController()
    const { signal } = requestSignal([parent, abort.signal])
    const id = recovering
    async function recover() {
      await reconcileReplay(id, signal)
      if (signal.aborted || activeIncident.current !== id || operation.current) return
      const timeout = requestSignal([], 150_000)
      try {
        await followIncident(id, signal, { cancel: timeout.signal })
      } catch {
        // Reset or expiry can remove the incident or leave it without a terminal frame.
      } finally { timeout.dispose() }
      if (!signal.aborted) setRecovering((current) => current === id ? '' : current)
    }
    void recover()
    return () => abort.abort()
  }, [action, followIncident, reconcileReplay, recovering])

  useEffect(() => {
    const parent = lifetime.current?.signal
    if (!parent || parent.aborted || operation.current || action || trace.historical) return
    const id = pendingToHydrate?.incident_id ?? analyzing?.incident_id
    if (!id || id === activeIncident.current) return
    const record = incidents.find((incident) => incident.incident_id === id)
    startTrace({ ...idleTrace, id, mode: record?.engine_mode ?? record?.mode ?? mode,
      started: Date.parse(record?.started_at ?? pendingToHydrate?.created_at ?? '') || Date.now() })
    void followIncident(id, parent, { analysis: !pendingToHydrate, approval: pendingToHydrate }).then((needsReplay) => {
      if (needsReplay) return reconcileReplay(id, parent)
    }).catch((error) => {
      if (!parent.aborted && activeIncident.current === id && !(error instanceof DOMException && error.name === 'AbortError')) {
        notify('事故轨迹同步中断 · ' + errorMessage(error), 'error')
      }
    })
  }, [action, analyzing, followIncident, incidents, mode, notify, pendingToHydrate, reconcileReplay, startTrace, trace.historical])

  function chooseMode(next: Mode) {
    if (operation.current || analysisRunning || mode === next) return
    userSelected.current = true
    autoFallback.current = false
    if (next === 'mock' || mode === 'mock') {
      invalidatePolls()
      stopStream()
      startTrace(idleTrace)
      setSnapshot(null)
      setSnapshotError(false)
      setSelection(nominalSelection)
      setSelectedScenario(defaultScenario)
      setSeries(null)
      setSeriesError(false)
      setDocuments([])
      setIncidents([])
      knownTickets.current.clear()
      consumedTickets.current.clear()
      setStreamTickets(new Map())
      setConsumed(new Set())
      failureKeys.current.clear()
    }
    setMode(next)
  }

  const perform = useCallback(async (kind: Action, work: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || operation.current) return
    if (kind !== 'replay') invalidatePolls()
    userSelected.current = true
    operation.current = kind
    setAction(kind)
    try {
      await work(signal)
    } catch (error) {
      if (!signal.aborted) notify(errorMessage(error), 'error')
    } finally {
      if (!signal.aborted) {
        operation.current = null
        setAction(null)
        refreshNow()
      }
    }
  }, [invalidatePolls, notify, refreshNow])

  const runAnalysis = useCallback(async (signal: AbortSignal, alertId?: string) => {
    invalidatePolls()
    const id = 'inc-' + crypto.getRandomValues(new Uint32Array(2)).join('-')
    setAction('analyze')
    startTrace({ ...idleTrace, id, mode, started: Date.now() })
    refreshNow()
    try {
      if (await followIncident(id, signal, { initial: { alert_id: alertId }, analysis: true })) await reconcileReplay(id, signal)
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
      await reconcileReplay(id, signal)
      if (!signal.aborted) notify('分析流已中断 · ' + errorMessage(error), 'error')
    }
  }, [followIncident, invalidatePolls, mode, notify, reconcileReplay, refreshNow, startTrace])

  function cancelAnalysis() {
    activeStream.current?.abort()
    setAnalysisRunning(false)
    setTrace((state) => state.stopped ? state : { ...state, stopped: Date.now() })
    notify('已停止接收分析流。')
  }

  const inject = useCallback((id: string, analyze = false) => {
    if (approvals.length || analysisRunning) return
    return perform('inject', async (signal) => {
      stopStream()
      const result = await transport.inject(id, signal)
      signal.throwIfAborted()
      if (!result.ok) throw new Error('故障注入未完成')
      const scenario = scenarios.find((item) => item.id === id)
      if (scenario) {
        setSelectedScenario(scenario.id)
        setSelection({ service: scenario.service, metric: scenario.metric })
      }
      startTrace(idleTrace)
      const read = ++snapshotReads.current
      const fresh = await transport.snapshot(signal)
      signal.throwIfAborted()
      commitSnapshot(fresh, read)
      if (analyze) await runAnalysis(signal, fresh.alerts.find((alert) => alert.status === 'firing')?.alert_id)
      else notify((scenario?.code ?? '') + ' · 故障已注入')
    })
  }, [analysisRunning, approvals.length, commitSnapshot, notify, perform, runAnalysis, startTrace, stopStream, transport])

  function analyze() {
    if (!approvals.length && !analysisRunning) return perform('analyze', (signal) => runAnalysis(signal, snapshot?.alerts.find((item) => item.status === 'firing')?.alert_id))
  }

  function reset() {
    return perform('reset', async (signal) => {
      stopStream()
      const result = await transport.reset(signal)
      signal.throwIfAborted()
      if (!result.ok) throw new Error('靶场重置失败')
      startTrace(idleTrace)
      setSelection(nominalSelection)
      setSelectedScenario(defaultScenario)
      setSeries(null)
      setSeriesError(false)
      setSnapshot(null)
      for (const id of knownTickets.current.keys()) consumeTicket(id)
      const read = ++snapshotReads.current
      const fresh = await transport.snapshot(signal)
      signal.throwIfAborted()
      const entries = new Map<string, number>()
      for (const audit of fresh.security_audits ?? []) {
        const key = auditKey(audit)
        entries.set(key, (entries.get(key) ?? 0) + 1)
      }
      resetAudits.current.set(transport, { count: fresh.security_audit_count, entries })
      commitSnapshot(fresh, read)
      notify('靶场已重置')
    })
  }

  const decide = useCallback((ticket: Approval, decision: Decision) => {
    if (analysisRunning || consumedTickets.current.has(ticket.approval_id) || (decision.decision === 'approve' && ticket.risk_level === 'BLOCKED')) return
    return perform(decision.decision, async (signal) => {
      const id = ticket.incident_id ?? activeIncident.current
      deciding.current = ticket.approval_id
      setStreamTickets((state) => new Map(state).set(ticket.approval_id, ticket))
      stopStream()
      if (id && activeIncident.current !== id) {
        const incident = incidents.find((item) => item.incident_id === id)
        startTrace({ ...idleTrace, id, mode: incident?.engine_mode ?? incident?.mode ?? mode,
          started: Date.parse(incident?.started_at ?? ticket.created_at ?? '') || Date.now() })
      }
      const followAbort = new AbortController()
      const live = id && decision.decision === 'approve'
        ? followIncident(id, signal, { approval: ticket, cancel: followAbort.signal }).catch(() => undefined)
        : undefined
      refreshNow()
      let decided = false
      try {
        const result = await transport.decide(ticket.approval_id, decision, signal)
        signal.throwIfAborted()
        decided = true
        consumeTicket(ticket.approval_id)
        setTrace((state) => state.id === id ? { ...state, outcome: result, stopped: Date.now() } : state)
        if (!result.ok) notify(result.message ?? result.reason ?? (formatDetail(result.detail) || result.status), 'error')
        else if (result.status === 'REJECTED') notify('审批已拒绝，靶场故障仍待处置。')
      } catch (error) {
        if (signal.aborted) return
        if (!(error instanceof ApiError) || ![404, 409, 410].includes(error.status)) throw error
        expireTicket({ ...ticket, incident_id: id }, (error.status === 410 ? '审批单已过期' : '审批单已处理或不存在') + ' · ' + error.message)
        refreshNow()
      } finally {
        deciding.current = ''
        if (!signal.aborted && live) {
          // Flush the last live batch before merging the authoritative replay.
          followAbort.abort()
          await live
          stopStream()
        }
      }
      if (decided && id && !signal.aborted) await reconcileReplay(id, signal)
    })
  }, [analysisRunning, consumeTicket, expireTicket, followIncident, incidents, mode, notify, perform, reconcileReplay, refreshNow, startTrace, stopStream, transport])

  const replayIncident = useCallback((incident: Incident | string) => {
    const id = typeof incident === 'string' ? incident : incident.incident_id
    if (analysisRunning || (approvals.length && id !== trace.id)) return
    if (typeof incident === 'string' && id !== activeIncident.current) return
    return perform('replay', async (signal) => {
      stopStream()
      const events = await readReplay(id, signal)
      signal.throwIfAborted()
      if (typeof incident === 'string') {
        setTrace((state) => state.id === id ? { ...state, events: mergeReplay(state.events, events) } : state)
      } else {
        startTrace({ ...idleTrace, id, mode: incident.engine_mode ?? incident.mode, events: appendEvents([], events), historical: true,
          started: Date.parse(incident.started_at) || 0, stopped: Date.parse(incident.resolved_at ?? '') || Date.now(),
          outcome: incidentOutcome(incident.status, events.findLast((event) => event.type === 'approval_required')?.data.approval_id) })
      }
      session.current.cursor = createCursor()
      for (const event of events) remember(session.current.cursor, event)
    })
  }, [analysisRunning, approvals.length, perform, readReplay, startTrace, stopStream, trace.id])

  function inspectApproval(ticket: Approval) {
    const id = ticket.incident_id
    if (!id || analysisRunning || (!trace.historical && id === trace.id)) return
    return perform('replay', async (signal) => {
      const events = await readReplay(id, signal)
      signal.throwIfAborted()
      stopStream()
      const incident = incidents.find((item) => item.incident_id === id)
      startTrace({ ...idleTrace, id, mode: incident?.engine_mode ?? incident?.mode ?? mode,
        events: appendEvents([], events), started: Date.parse(incident?.started_at ?? ticket.created_at ?? '') || Date.now() })
      for (const event of events) remember(session.current.cursor, event)
    })
  }

  const setService = useCallback((service: string) => setSelection((current) => current.service === service ? current : { ...current, service }), [])
  const setMetric = useCallback((metric: Metric) => setSelection((current) => current.metric === metric ? current : { ...current, metric }), [])
  const displayedMode = indexedIncident?.engine_mode ?? (indexedIncident?.mode === 'demo_fallback' ? 'demo_fallback' : trace.mode)
  const displayedTrace = useMemo(() => trace.mode === displayedMode ? trace : { ...trace, mode: displayedMode }, [trace, displayedMode])
  const sessionEngine = useMemo(() => resolveSessionEngine(mode, health, displayedTrace), [mode, health, displayedTrace])

  return {
    mode, health, snapshot, snapshotError, selection, quickScenario: activeScenario?.id ?? selectedScenario, audits,
    series: currentSeries, seriesError, documents, incidents, trace: displayedTrace, sessionEngine, approvals, action, analysisRunning, toast, transport,
    chooseMode, setService, setMetric, inject, analyze, cancelAnalysis, reset, decide, replayIncident, inspectApproval, refreshSnapshot: refreshNow,
    dismissToast: () => { setToast(null); setToastPaused(false) }, setToastPaused,
  }
}
