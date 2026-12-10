import { useLayoutEffect, useRef, useState } from 'react'
import { AgentArtsModal } from './components/AgentArtsModal.tsx'
import type { AgentFocus } from './components/AgentArtsModal.tsx'
import { CommandPalette } from './components/CommandPalette.tsx'
import { Dialog } from './components/Controls.tsx'
import { Decisions, gateKind } from './components/Decisions.tsx'
import { DemoTour } from './components/DemoTour.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { EvalBenchModal } from './components/EvalBenchModal.tsx'
import type { AssessmentTab } from './components/EvalBenchModal.tsx'
import { Knowledge } from './components/Knowledge.tsx'
import { AlertBanner, AlertInspector, IncidentNarrative, MissionHeader, Stopwatch, Toast } from './components/Mission.tsx'
import { Telemetry } from './components/Telemetry.tsx'
import { ReplayControl, Sandbox, Timeline } from './components/Timeline.tsx'
import { Topology } from './components/Topology.tsx'
import { GateFlip, useBoot, useMeasure } from './motion.ts'
import { applyTheme, currentCalculation, firingAlerts, liveAudits, ownsKeys, readPreference, savePreference } from './presentation.ts'
import type { Condition, Theme } from './presentation.ts'
import type { Metric, WarEvent } from './services/contract.ts'
import { scenarios } from './services/scenarios.ts'
import { useWarroom } from './useWarroom.ts'

type Overlay = 'palette' | 'knowledge' | 'inspector' | 'reset' | 'alerts' | 'audits' | 'gate' | 'ticket' | 'replay' | 'evidence' | 'eval'
type Evidence = Extract<WarEvent, { type: 'sandbox_calc' }>

export default function App() {
  const room = useWarroom()
  const rootRef = useRef<HTMLDivElement>(null)
  const chrome = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const { height: chromeHeight } = useMeasure(chrome)
  const [theme, setTheme] = useState<Theme>(() => document.documentElement.dataset.theme === 'aerospace' ? 'aerospace' : 'daylight')
  const [digits, setDigits] = useState(() => readPreference('nightwatch.scenario-shortcuts') !== 'off')
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  const [agentFocus, setAgentFocus] = useState<AgentFocus>('overview')
  const [assessmentTab, setAssessmentTab] = useState<AssessmentTab>('benchmark')
  const [approvalFocus, setApprovalFocus] = useState('')
  const [knowledgeFocus, setKnowledgeFocus] = useState('')
  const [tour, setTour] = useState(false)
  const [evidence, setEvidence] = useState<Evidence>()
  const [resetEpoch, setResetEpoch] = useState(0)
  const [stoppedIncident, setStoppedIncident] = useState('')
  const { snapshot, trace, action, analysisRunning } = room
  const active = scenarios.find((item) => item.id === snapshot?.topology.active_scenario)
  const stageAuthority = room.mode + '/' + (active?.id ?? '') + '/' + room.quickScenario + '/' + resetEpoch
  const [staged, setStaged] = useState({ authority: stageAuthority, id: room.quickScenario })
  const choose = (id: string) => setStaged({ authority: stageAuthority, id })
  const stagedChoice = staged.authority === stageAuthority ? staged : { id: room.quickScenario }
  const metricMemory = useRef(new Map<string, Metric>())
  useLayoutEffect(() => { metricMemory.current.clear() }, [stageAuthority])

  const selectService = (id: string) => {
    if (id === room.selection.service) return
    const seed = active?.service === id ? active.metric : id === 'mysql-db' ? 'db_active_conns' : room.selection.metric
    const metric = metricMemory.current.get(id) ?? seed
    metricMemory.current.set(id, metric)
    room.setService(id)
    room.setMetric(metric)
  }
  const selectMetric = (metric: Metric) => {
    metricMemory.current.set(room.selection.service, metric)
    room.setMetric(metric)
  }
  const close = () => setOverlay(null)
  const cancelAnalysis = () => {
    setStoppedIncident(trace.id)
    room.cancelAnalysis()
  }
  const toggleTheme = () => {
    const next = theme === 'daylight' ? 'aerospace' : 'daylight'
    applyTheme(next)
    setTheme(next)
  }
  const toggleDigits = () => {
    savePreference('nightwatch.scenario-shortcuts', digits ? 'off' : 'on')
    setDigits(!digits)
  }
  const open = (kind: Overlay) => {
    if (kind === 'inspector') setAgentFocus('overview')
    if (kind === 'knowledge') setKnowledgeFocus('')
    if (kind === 'eval') setAssessmentTab('benchmark')
    setOverlay(kind)
  }
  const openAssessment = (tab: AssessmentTab) => { setAssessmentTab(tab); setOverlay('eval') }
  const inspectDocument = (id: string) => { setKnowledgeFocus(id); setOverlay('knowledge') }
  const openInspector = (focus: AgentFocus) => { setAgentFocus(focus); setOverlay('inspector') }
  useBoot(rootRef)

  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ownsKeys(event) || overlay || document.querySelector('dialog[open]')) return
      const menu = document.querySelector<HTMLDetailsElement>('[data-key-owner][open]')
      if (menu) {
        if (event.key === 'Escape') {
          event.preventDefault()
          menu.open = false
          menu.querySelector('summary')?.focus()
        }
        return
      }
      if (event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() === 'k' && event.metaKey !== event.ctrlKey) {
        event.preventDefault()
        setOverlay('palette')
      }
      if (digits && !event.metaKey && !event.ctrlKey && /^[1-6]$/.test(event.key)) {
        event.preventDefault()
        setStaged({ authority: stageAuthority, id: scenarios[Number(event.key) - 1].id })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [digits, overlay, stageAuthority])

  const firing = firingAlerts(room)
  const safetyEvent = trace.events.findLast((event) => event.type === 'safety_blocked')
  const safety = safetyEvent?.data
  const audits = liveAudits(room, safety)
  const liveSafety = !trace.historical && safety
  const result = trace.outcome?.incident_resolved ?? trace.events.findLast((event) => event.type === 'incident_resolved')?.data
  const activeTicket = room.approvals.find((ticket) => ticket.incident_id === trace.id)
  const ticket = (overlay === 'ticket' ? room.approvals.find((item) => item.approval_id === approvalFocus) : undefined) ?? activeTicket ?? room.approvals[0]
  const calc = currentCalculation(trace.events, trace.id, activeTicket)
  const root = activeTicket?.root_cause_service ?? activeTicket?.service_id ?? calc?.data.result.top_root_cause_service ?? calc?.data.result.root_cause_service
  const oom = !trace.historical && !result && active?.code === 'S3' && room.selection.service === active.service && room.selection.metric === 'memory_mb'
    ? calc?.data.result : undefined
  const surface = firing[0]?.service_id ?? active?.surface
  const condition: Condition = liveSafety ? 'blocked' : !snapshot ? 'sync'
    : snapshot.topology.nodes.some((node) => node.status === 'critical') ? 'critical'
      : snapshot.topology.nodes.some((node) => node.status === 'degraded') ? 'degraded' : 'nominal'
  const streamStopped = Boolean(trace.stopped && !trace.historical && trace.id && stoppedIncident === trace.id)
  const kind = gateKind(room, safety, ticket, result, streamStopped)
  const phase = trace.historical ? '只读' : liveSafety ? '已拦截' : action === 'approve' ? '执行与验收'
    : activeTicket ? '等待审批' : result ? '已恢复' : trace.outcome?.status === 'REJECTED' ? '已拒绝'
      : trace.outcome?.status === 'EXPIRED' ? '工单已过期' : trace.outcome && !trace.outcome.ok ? '处置失败' : analysisRunning ? '正在取证'
        : streamStopped ? '分析流已停止' : firing.length ? '告警触发' : ''
  const started = trace.started || (activeTicket ? Date.parse(room.incidents.find((item) => item.incident_id === activeTicket.incident_id)?.started_at ?? activeTicket.created_at ?? '') || 0 : 0)
  const clock = <Stopwatch started={started} stopped={trace.stopped} final={result?.mttr_sec} incident={trace.id} />
  const pickApproval = (id: string) => {
    setApprovalFocus(id)
    const requested = room.approvals.find((item) => item.approval_id === id)
    if (requested) void room.inspectApproval(requested)
  }
  const focusApproval = (id: string) => { pickApproval(id); setOverlay('ticket') }
  const toggleTour = () => setTour((value) => !value)
  const inspectEvidence = (item?: Evidence) => {
    if (ticket && !trace.historical && item && item === currentCalculation(trace.events, trace.id, ticket) && !safety) open('ticket')
    else if (item) { setEvidence(item); open('evidence') }
    else open('gate')
  }
  async function confirmReset() {
    close()
    setResetEpoch((value) => value + 1)
    setApprovalFocus('')
    await room.reset()
  }

  return <div className="mission" ref={rootRef} style={{ '--measured-chrome': chromeHeight ? chromeHeight + 'px' : undefined } as React.CSSProperties}>
    <div ref={chrome} className="chrome-wrap">
      <MissionHeader room={room} theme={theme} condition={condition} staged={stagedChoice} choose={choose} cancelAnalysis={cancelAnalysis}
        digits={digits} toggleDigits={toggleDigits} toggleTheme={toggleTheme} open={open} tour={tour} toggleTour={toggleTour} />
    </div>
    <main className="shell theatre">
      <div className="center-stage" ref={stage}>
        <IncidentNarrative room={room} condition={condition} phase={phase} root={result?.root_cause_service ?? root} surface={surface}
          recovered={Boolean(result)} stopwatch={clock} alertsCount={firing.length} auditsCount={audits.length} open={open} />
        <AlertBanner room={room} audits={audits} open={open} />
        <GateFlip scope={stage} layoutKey={kind + '/' + trace.id + '/' + (ticket?.approval_id ?? '') + '/' + (action === 'approve')}>
          <ErrorBoundary label="决策闸门" resetKey={trace.id}>
            <Decisions room={room} result={result} safety={safety} ticket={ticket} stopped={streamStopped} inspection={overlay === 'gate' || overlay === 'ticket' ? overlay : null}
              open={open} close={close} pick={pickApproval} audit={() => open('audits')} inspectDocument={inspectDocument} />
          </ErrorBoundary>
          <ErrorBoundary label="因果拓扑" resetKey={trace.id}>
            <Topology data={snapshot?.topology} root={trace.historical || result ? undefined : root} surface={surface}
              selected={room.selection.service} focus={selectService} failed={room.snapshotError} stopped={streamStopped}
              signal={trace.historical ? '' : trace.id + '/' + (calc?.id ?? calc?.receivedAt ?? '')} />
          </ErrorBoundary>
          <div className="telemetry-wrap" data-flip-id="telemetry-wrapper">
            <ErrorBoundary label="实时遥测" resetKey={room.selection.service + room.selection.metric}>
              <Telemetry service={room.selection.service} metric={room.selection.metric} series={room.series} setService={selectService} setMetric={selectMetric}
                stale={room.seriesError} oom={oom} />
            </ErrorBoundary>
          </div>
        </GateFlip>
      </div>
      <ErrorBoundary label="智能体执行轨迹" resetKey={trace.id}>
        <Timeline room={room} onApproval={focusApproval} onEvidence={inspectEvidence} onInspector={openInspector} />
      </ErrorBoundary>
    </main>
    {tour && <DemoTour key={room.mode} room={room} close={toggleTour} openEval={() => open('eval')}
      openApproval={() => { if (activeTicket) focusApproval(activeTicket.approval_id) }} />}
    {overlay === 'palette' && <CommandPalette room={room} close={close} choose={choose} cancelAnalysis={cancelAnalysis}
      changeTheme={toggleTheme} digits={digits} toggleDigits={toggleDigits} open={open} openAssessment={openAssessment} tour={tour} toggleTour={toggleTour} />}
    {overlay === 'knowledge' && <ErrorBoundary label="知识飞轮库" resetKey={room.mode}><Knowledge items={room.documents} transport={room.transport} close={close} initialId={knowledgeFocus} /></ErrorBoundary>}
    {overlay === 'inspector' && <ErrorBoundary label="AgentArts 平台检查器" resetKey={trace.id}><AgentArtsModal health={room.health} trace={trace} engine={room.sessionEngine}
      awaitingApproval={Boolean(activeTicket)} close={close} focus={agentFocus} transport={room.transport} openEval={() => open('eval')} /></ErrorBoundary>}
    {overlay === 'eval' && <ErrorBoundary label="评测与应用价值中心" resetKey={room.mode}><EvalBenchModal transport={room.transport} close={close}
      offline={room.mode === 'mock'} initialTab={assessmentTab} /></ErrorBoundary>}
    {(overlay === 'alerts' || overlay === 'audits') && <AlertInspector kind={overlay} room={room} audits={audits} select={selectService} close={close} />}
    {overlay === 'reset' && <Dialog title="重置靶场" close={close} footer={<><button onClick={close}>取消</button><button className="primary" disabled={Boolean(action) || analysisRunning} onClick={() => void confirmReset()}>确认重置</button></>}>
      <p>重置将清除当前故障、分析现场和待审批工单。已沉淀的复盘仍可在知识飞轮库查看。</p>
    </Dialog>}
    {overlay === 'replay' && <Dialog title="事故回放" close={close}><ReplayControl room={room} after={close} /></Dialog>}
    {overlay === 'evidence' && evidence && <Dialog title={evidence.data.title} close={close} fallback="#gate-title"><Sandbox data={evidence.data.result}
      start={Date.parse(evidence.data.ts ?? '') || evidence.receivedAt} frozen={trace.stopped} /></Dialog>}
    {room.toast && <Toast room={room} />}
  </div>
}
