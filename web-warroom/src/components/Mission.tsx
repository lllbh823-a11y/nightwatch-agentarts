import { useEffect, useRef, useState } from 'react'
import { Activity, BookOpen, ChevronDown, CircleAlert, Moon, Network, RotateCcw, ShieldAlert, Square, Sun, Zap } from 'lucide-react'
import { gsap, useCounter, useMotion } from '../motion.ts'
import { firingAlerts, injectionReason, launchReason } from '../presentation.ts'
import type { Condition, Room, Theme } from '../presentation.ts'
import type { Safety } from '../services/contract.ts'
import { scenarios } from '../services/scenarios.ts'
import { EngineBadge } from './AgentArtsModal.tsx'
import { Dialog, Segments } from './Controls.tsx'
import { BreakableCode, Empty, Tag, duration, utc } from './shared.tsx'

export const modes = [{ id: 'demo', title: 'demo' }, { id: 'agentarts', title: 'agentarts' }, { id: 'mock', title: 'mock' }] as const
const conditions: Record<Condition, string> = { sync: '等待同步', nominal: '运行正常', degraded: '服务降级', critical: '严重异常', blocked: '安全拦截' }

export function Stopwatch({ started, stopped, final, incident }: { started: number; stopped: number; final?: number; incident: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!started || stopped || final != null) return
    const timer = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(timer)
  }, [started, stopped, final])
  const seconds = final ?? (started ? Math.max(0, ((stopped || Math.max(now, started)) - started) / 1000) : 0)
  const format = (value?: number) => duration(value ?? 0)
  const ref = useCounter(seconds, incident, format, .24, final != null)
  return <div className="stopwatch"><span>MTTR</span><strong className="mono"><span ref={ref} aria-hidden="true" /><span className="sr-only">{format(seconds)}</span></strong></div>
}

export function MissionHeader({ room, theme, condition, stopwatch, digits, toggleDigits, toggleTheme, open }: {
  room: Room; theme: Theme; condition: Condition; stopwatch: React.ReactNode; digits: boolean;
  toggleTheme: () => void; toggleDigits: () => void; open: (dialog: 'palette' | 'knowledge' | 'inspector' | 'reset') => void
}) {
  const more = useRef<HTMLDetailsElement>(null)
  const closeMore = () => { if (more.current) more.current.open = false }
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const element = more.current
      if (element?.open && !event.composedPath().includes(element)) element.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])
  const modePicker = <Segments options={[...modes]} value={room.mode} onChange={room.chooseMode} label="编排模式" disabled={Boolean(injectionReason(room))} />
  const knowledge = <button onClick={() => open('knowledge')} aria-haspopup="dialog"><BookOpen size={15} />知识飞轮库</button>
  const reset = <button onClick={() => open('reset')} aria-haspopup="dialog" disabled={Boolean(room.action) || room.analysisRunning}><RotateCcw size={14} />重置</button>
  return <header className="masthead"><div className="shell masthead-inner">
    <div className="brand" data-boot-mark><img src="/nightwatch.svg" alt="" width="32" height="32" /><span>守夜人 <b>NightWatch</b></span></div>
    <div className={'condition-pill condition-' + condition} role="status"><Activity size={15} /><span>{conditions[condition]}</span></div>
    <div className="masthead-clock">{stopwatch}</div>
    <div className="desktop-mode">{modePicker}</div>
    <div className="masthead-actions">
      <button id="command-trigger" className="command-trigger" onClick={() => open('palette')} aria-haspopup="dialog" aria-label="指令面板（⌘K 或 Ctrl+K）"><kbd>⌘K</kbd><span>指令面板</span></button>
      <button className="theme-toggle" onClick={toggleTheme} aria-label={theme === 'daylight' ? '切换夜航' : '切换日间'} title={theme === 'daylight' ? '切换夜航' : '切换日间'}>
        {theme === 'daylight' ? <Sun size={15} /> : <Moon size={15} />}<span>{theme === 'daylight' ? '日间投影' : '夜航'}</span>
      </button>
      <button className="masthead-inspector" onClick={() => open('inspector')} aria-haspopup="dialog"><Network size={15} />AgentArts 1+4</button>
      <div className="desktop-actions">{knowledge}{reset}</div>
    </div>
    <details ref={more} className="more-menu" data-key-owner onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229 && more.current?.open) {
        event.preventDefault()
        closeMore()
        more.current.querySelector('summary')?.focus()
      }
    }}>
      <summary aria-label="更多操作" title="更多操作"><span>更多操作</span><ChevronDown size={13} /></summary>
      <div className="more-body">{modePicker}{knowledge}{reset}
        <button role="switch" aria-checked={digits} onClick={toggleDigits}>数字键选择场景 <Tag>{digits ? '开启' : '关闭'}</Tag></button>
      </div>
    </details>
  </div></header>
}

type StageChoice = { id: string }
export function ScenarioRibbon({ room, staged, choose, cancelAnalysis }: { room: Room; staged: StageChoice; choose: (id: string) => void; cancelAnalysis: () => void }) {
  const active = room.snapshot?.topology.active_scenario
  const blocked = injectionReason(room)
  const noLaunch = launchReason(room)
  const selected = scenarios.find((item) => item.id === staged.id)
  return <nav className="ribbon" aria-label="场景指令"><div className="shell ribbon-inner">
    <div className="scenario-chips" role="group" aria-label="选择待注入场景">
      {scenarios.map((item) => <button key={item.id} className={'scenario-chip' + (active === item.id ? ' injected' : '')}
        aria-pressed={staged.id === item.id} aria-label={item.code + ' ' + item.title + ' · ' + item.description + (active === item.id ? ' · 已注入' : '')}
        title={item.title + ' · ' + item.description + (active === item.id ? ' · 已注入' : '')} onClick={() => choose(item.id)}>
        <b className="mono">{item.code}</b><Tag tone={item.risk === 'SEC' || item.risk === 'L3' ? 'red' : item.risk === 'L2' ? 'amber' : 'blue'}>{item.risk}</Tag>
      </button>)}
    </div>
    <div className="ribbon-actions" aria-describedby="ribbon-reason">
      <button disabled={Boolean(blocked)} title={blocked || selected?.title} onClick={() => void room.inject(staged.id)}>注入</button>
      <button disabled={Boolean(blocked)} title={blocked || selected?.title} onClick={() => void room.inject(staged.id, true)}>注入并排障</button>
      <button className="primary launch" disabled={!room.analysisRunning && Boolean(noLaunch)} title={room.analysisRunning ? undefined : noLaunch}
        onClick={() => room.analysisRunning ? cancelAnalysis() : void room.analyze()}>
        {room.analysisRunning ? <Square size={14} /> : <Zap size={15} />}{room.analysisRunning ? '停止流' : '启动自治排障'}
      </button>
      <span id="ribbon-reason" className="sr-only">{room.analysisRunning ? blocked : noLaunch}</span>
    </div>
  </div></nav>
}

export function IncidentNarrative({ room, condition, phase, root, surface, stopwatch }: {
  room: Room; condition: Condition; phase: string; root?: string; surface?: string; stopwatch: React.ReactNode
}) {
  const { trace, snapshot } = room
  const active = scenarios.find((item) => item.id === snapshot?.topology.active_scenario)
  return <section className="incident" data-boot aria-label="事故概况">
    <div className="incident-head">
      <div className="incident-title">
        {active && !trace.historical && <Tag tone="blue">{active.code}</Tag>}
        <h1>{trace.historical ? '事故回放' : active?.title ?? '靶场待命'}</h1>
        <Tag tone={condition === 'blocked' || condition === 'critical' ? 'red' : condition === 'degraded' ? 'amber' : 'green'}>{phase || conditions[condition]}</Tag>
      </div>
      <div className="incident-clock">{stopwatch}</div>
      <div className="incident-engine"><EngineBadge status={room.sessionEngine} /></div>
    </div>
    <div className="incident-meta">
      {trace.historical ? <BreakableCode value={trace.id} /> : <span className={root || surface ? 'incident-summary' : undefined}>{active?.description ?? '等待活跃告警或场景注入。'}</span>}
      {!trace.historical && root && <span>根因 <BreakableCode value={root} /></span>}
      {!trace.historical && surface && surface !== root && <span>表象 <BreakableCode value={surface} /></span>}
      {room.snapshotError && snapshot && <span className="stale">数据暂未更新 · {utc(snapshot.topology.timestamp)} UTC</span>}
    </div>
  </section>
}

export function AlertStrip({ room, audits, open }: { room: Room; audits: Safety[]; open: (kind: 'alerts' | 'audits') => void }) {
  const alerts = firingAlerts(room)
  const first = alerts[0]
  return <div className="alert-strip" aria-label="靶场实时告警与审计">
    <button onClick={() => open('alerts')} aria-haspopup="dialog"><CircleAlert size={16} /><strong>活跃告警 <code>{alerts.length}</code></strong>
      {first ? <><Tag tone={first.severity === 'P1' ? 'red' : 'amber'}>{first.severity}</Tag><span className="alert-preview" title={first.summary}>{first.summary || first.service_id}</span></>
        : <span className="subtle">{room.snapshot ? '当前无告警' : '等待同步'}</span>}<ChevronDown size={14} className="strip-chevron" />
    </button>
    <button onClick={() => open('audits')} aria-haspopup="dialog"><ShieldAlert size={16} /><strong>安全审计 <code>{audits.length}</code></strong>
      {audits[0] ? <><Tag tone="red">{audits[0].rule_id}</Tag><span>已拦截</span></> : <span className="subtle">{room.snapshot ? '无拦截' : '等待同步'}</span>}<ChevronDown size={14} className="strip-chevron" />
    </button>
  </div>
}

export function AlertInspector({ kind, room, audits, select, close }: { kind: 'alerts' | 'audits'; room: Room; audits: Safety[]; select: (id: string) => void; close: () => void }) {
  const alerts = firingAlerts(room)
  return <Dialog title={kind === 'alerts' ? '活跃告警' : '安全审计'} close={close}>
    {kind === 'alerts' ? alerts.length ? <ul className="inspection-list">{alerts.map((alert) => <li key={alert.alert_id}>
      <div className="detail-meta"><Tag tone={alert.severity === 'P1' ? 'red' : 'amber'}>{alert.severity}</Tag><time dateTime={alert.started_at}>{utc(alert.started_at)} UTC</time><span>{alert.labels?.domain}</span></div>
      <h3><BreakableCode value={alert.title} /></h3><p>{alert.summary}</p><BreakableCode value={alert.alert_id} />
      <button onClick={() => { select(alert.service_id); close() }}>查看 <BreakableCode value={alert.service_id} /> 遥测</button>
    </li>)}</ul> : <Empty>{room.snapshot ? '当前无活跃告警' : '等待同步'}</Empty>
      : audits.length ? <ul className="inspection-list">{audits.map((audit, index) => <li key={audit.id ?? audit.rule_id + index}>
        <div className="detail-meta"><Tag tone="red">{audit.rule_id}</Tag><BreakableCode value={audit.source ?? audit.incident_id ?? '—'} />
          <time dateTime={audit.ts ?? audit.blocked_at}>{utc(audit.ts ?? audit.blocked_at ?? '')} UTC</time></div>
        <p>{audit.reason}</p>
      </li>)}</ul> : <Empty>{room.snapshot ? '当前无安全拦截记录' : '等待同步'}</Empty>}
  </Dialog>
}

export function Toast({ room }: { room: Room }) {
  const hover = useRef(false)
  const focus = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  useMotion(root, (scope) => { gsap.from(scope, { y: 4, opacity: .8, duration: .16 }) }, [])
  if (!room.toast) return null
  const sync = () => room.setToastPaused(hover.current || focus.current)
  return <div ref={root} className={'toast toast-' + room.toast.tone} role={room.toast.tone === 'error' ? 'alert' : 'status'}
    onPointerEnter={() => { hover.current = true; sync() }} onPointerLeave={() => { hover.current = false; sync() }}
    onFocus={() => { focus.current = true; sync() }} onBlur={(event) => { focus.current = event.currentTarget.contains(event.relatedTarget); sync() }}>
    <span>{room.toast.text}</span><button className="icon-button" onClick={() => { hover.current = focus.current = false; room.dismissToast() }} aria-label="关闭提示">×</button>
  </div>
}
