import { useEffect, useRef, useState } from 'react'
import { BookOpen, ChevronDown, Command, Moon, Play, RotateCcw, Square, Sun, Zap } from 'lucide-react'
import { gsap, useCounter, useMotion } from '../motion.ts'
import { firingAlerts, injectionReason, launchReason } from '../presentation.ts'
import type { Condition, Room, Theme } from '../presentation.ts'
import type { Safety } from '../services/contract.ts'
import { ApiError } from '../services/api.ts'
import { scenarios } from '../services/scenarios.ts'
import { webhookDrillPayload, webhookDrills, webhookProviders } from '../services/webhook.ts'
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

type StageChoice = { id: string }

export function MissionHeader({ room, theme, condition, staged, choose, cancelAnalysis, digits, toggleDigits, toggleTheme, open, tour, toggleTour }: {
  room: Room; theme: Theme; condition: Condition; staged: StageChoice; choose: (id: string) => void; cancelAnalysis: () => void; digits: boolean;
  toggleTheme: () => void; toggleDigits: () => void; open: (dialog: 'palette' | 'knowledge' | 'inspector' | 'reset' | 'eval') => void
  tour: boolean; toggleTour: () => void
}) {
  const picker = useRef<HTMLDetailsElement>(null)
  const more = useRef<HTMLDetailsElement>(null)
  const closePicker = () => { if (picker.current) picker.current.open = false }
  const closeMore = () => { if (more.current) more.current.open = false }

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const path = event.composedPath()
      if (picker.current?.open && !path.includes(picker.current)) picker.current.open = false
      if (more.current?.open && !path.includes(more.current)) more.current.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])

  const activeScenario = room.snapshot?.topology.active_scenario
  const selected = scenarios.find((item) => item.id === staged.id) ?? scenarios[0]
  const blocked = injectionReason(room)
  const noLaunch = launchReason(room)
  const canLaunchDirectly = !room.analysisRunning && !noLaunch
  const shortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl+K'
  const destination = theme === 'daylight' ? '切换夜航主题' : '切换日间主题'
  const modePicker = <Segments options={[...modes]} value={room.mode} onChange={room.chooseMode} label="编排模式" disabled={Boolean(blocked)} />

  return <header className="masthead">
    <div className="shell masthead-inner">
      <div className="brand-group">
        <div className="brand">
          <img src="/nightwatch.svg" alt="" width="26" height="26" />
          <span>守夜人</span>
          <span className="brand-en">NightWatch</span>
        </div>
        <div className={'condition-badge condition-' + condition} role="status">
          <i aria-hidden="true" />
          <span>{conditions[condition]}</span>
        </div>
      </div>

      <div className="command-group" aria-describedby="command-reason">
        <details ref={picker} className="scenario-picker" data-key-owner onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229 && picker.current?.open) {
            event.preventDefault()
            closePicker()
            picker.current.querySelector('summary')?.focus()
          }
        }}>
          <summary aria-label={'选择演练场景，当前：' + selected.code + ' ' + selected.title}>
            <span className={'picker-code mono' + (activeScenario === selected.id ? ' injected' : '')}>{selected.code}</span>
            <span className="picker-label">{selected.title}</span>
            <ChevronDown size={15} className="picker-chevron" aria-hidden="true" />
          </summary>
          <div className="picker-panel">
            <div className="picker-head">
              <span>演练场景 · 数字键 1–6 快选</span>
              <button type="button" className="picker-inject-only" disabled={Boolean(blocked)} title={blocked || '仅注入故障，暂不自动排障'}
                onClick={() => { closePicker(); void room.inject(staged.id) }}>仅注入 {selected.code}</button>
            </div>
            <ul className="picker-list" role="group" aria-label="选择待注入场景">
              {scenarios.map((item) => {
                const isInjected = activeScenario === item.id
                const riskTone = item.risk === 'SEC' || item.risk === 'L3' ? 'red' : item.risk === 'L2' ? 'amber' : 'blue'
                return <li key={item.id}>
                  <button type="button" className="scenario-option" aria-pressed={staged.id === item.id}
                    onClick={() => { choose(item.id); closePicker() }}>
                    <div className="scenario-option-top">
                      <span className={'picker-code mono' + (isInjected ? ' injected' : '')}>{item.code}</span>
                      <strong>{item.title}</strong>
                      {isInjected && <Tag tone="green">运行中</Tag>}
                      <Tag tone={riskTone}>{item.risk}</Tag>
                    </div>
                    <span className="scenario-option-desc">{item.description}</span>
                  </button>
                </li>
              })}
            </ul>
          </div>
        </details>

        {room.analysisRunning ? (
          <button type="button" className="danger-cta mission-cta" onClick={cancelAnalysis}>
            <Square size={14} />停止流
          </button>
        ) : canLaunchDirectly ? (
          <button type="button" className="primary mission-cta" onClick={() => void room.analyze()}>
            <Zap size={15} />启动自治排障
          </button>
        ) : (
          <button type="button" className="primary mission-cta" disabled={Boolean(blocked)} title={blocked || selected.title}
            onClick={() => void room.inject(staged.id, true)}>
            <Play size={14} />注入并排障
          </button>
        )}
        <span id="command-reason" className="sr-only">{room.analysisRunning ? blocked : noLaunch}</span>
      </div>

      <div className="masthead-actions">
        <button type="button" className="ghost-button masthead-knowledge" onClick={() => open('knowledge')} aria-haspopup="dialog">
          <BookOpen size={15} /><span>知识库</span>
        </button>
        <button type="button" id="command-trigger" className="command-trigger" onClick={() => open('palette')} aria-haspopup="dialog" aria-label={'指令面板（' + shortcut + '）'}>
          <Command size={14} /><kbd>{shortcut}</kbd>
        </button>
        <button type="button" className="icon-button" onClick={toggleTheme} aria-label={destination} title={destination}>
          {theme === 'daylight' ? <Moon size={16} /> : <Sun size={16} />}
        </button>
        <details ref={more} className="more-menu" data-key-owner onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229 && more.current?.open) {
            event.preventDefault()
            closeMore()
            more.current.querySelector('summary')?.focus()
          }
        }}>
          <summary aria-label="更多操作" title="更多操作"><span>更多</span><ChevronDown size={14} /></summary>
          <div className="more-body">
            <span className="more-section-label">编排运行模式</span>
            {modePicker}
            <div className="more-divider" />
            <button type="button" onClick={() => { closeMore(); open('eval') }} aria-haspopup="dialog">评测与应用价值中心</button>
            <button type="button" onClick={() => { closeMore(); open('inspector') }} aria-haspopup="dialog">AgentArts 1+4 检查器</button>
            <button type="button" role="switch" aria-checked={tour} onClick={() => { closeMore(); toggleTour() }}>
              <span>评委三幕导览</span><Tag tone={tour ? 'blue' : 'muted'}>{tour ? '开启' : '关闭'}</Tag>
            </button>
            <button type="button" role="switch" aria-checked={digits} onClick={toggleDigits}>
              <span>数字键 1–6 切场景</span><Tag tone={digits ? 'blue' : 'muted'}>{digits ? '开启' : '关闭'}</Tag>
            </button>
            <div className="more-divider" />
            <button type="button" className="more-danger" disabled={Boolean(room.action) || room.analysisRunning}
              onClick={() => { closeMore(); open('reset') }} aria-haspopup="dialog">
              <span>重置靶场现场</span><RotateCcw size={14} />
            </button>
          </div>
        </details>
      </div>
    </div>
  </header>
}

export function IncidentNarrative({ room, condition, phase, root, surface, recovered, stopwatch, alertsCount, auditsCount, open }: {
  room: Room; condition: Condition; phase: string; root?: string; surface?: string; recovered: boolean; stopwatch: React.ReactNode;
  alertsCount: number; auditsCount: number; open: (kind: 'alerts' | 'audits') => void
}) {
  const { trace, snapshot } = room
  const active = scenarios.find((item) => item.id === snapshot?.topology.active_scenario)
  const quiet = alertsCount === 0 && auditsCount === 0
  const heading = trace.historical ? '事故回放' : active?.title ?? (recovered ? '自愈验收完成' : '靶场待命')
  const subtitle = active?.description ?? (recovered
    ? '根因服务已完成受控处置并通过健康验收，复盘已同步至知识飞轮库。'
    : '从顶栏选择演练场景或按数字键 1–6，即可注入故障并观察多智能体自治排障。')
  return <section className="incident" aria-label="事故概况">
    <div className="incident-head">
      <div className="incident-title">
        {active && !trace.historical && <Tag tone="blue">{active.code}</Tag>}
        <h1>{heading}</h1>
        {phase && <Tag tone={condition === 'blocked' || condition === 'critical' ? 'red' : condition === 'degraded' ? 'amber' : 'green'}>{phase}</Tag>}
      </div>
      <div className="incident-right">
        {quiet && (
          <div className="quiet-inspectors">
            <button type="button" onClick={() => open('alerts')} aria-haspopup="dialog">告警 <code>0</code></button>
            <button type="button" onClick={() => open('audits')} aria-haspopup="dialog">审计 <code>0</code></button>
          </div>
        )}
        {stopwatch}
      </div>
    </div>
    <div className="incident-meta">
      {trace.historical
        ? <span className="incident-meta-item">回放记录 <BreakableCode value={trace.id} /></span>
        : <span>{subtitle}</span>}
      {!trace.historical && root && <span className="incident-meta-item">根因 <BreakableCode value={root} /></span>}
      {!trace.historical && surface && surface !== root && <span className="incident-meta-item">表象 <BreakableCode value={surface} /></span>}
      {room.snapshotError && snapshot && <span className="stale">数据暂未更新 · {utc(snapshot.topology.timestamp)} UTC</span>}
    </div>
  </section>
}

export function AlertBanner({ room, audits, open }: { room: Room; audits: Safety[]; open: (kind: 'alerts' | 'audits') => void }) {
  const alerts = firingAlerts(room)
  if (!alerts.length && !audits.length) return null
  const first = alerts[0]
  const hasCritical = first?.severity === 'P1' || audits.length > 0
  return <section className="alert-banner" aria-label="靶场实时告警与安全拦截">
    <div className={'alert-bar' + (hasCritical ? ' alert-critical' : '')}>
      <div className="alert-bar-main">
        {audits[0] && <>
          <Tag tone="red">{audits[0].rule_id}</Tag>
          <strong>安全红线已拦截</strong>
        </>}
        {first && <>
          <Tag tone={first.severity === 'P1' ? 'red' : 'amber'}>{first.severity}</Tag>
          <strong>活跃告警 {alerts.length}</strong>
          <span className="alert-preview" title={first.summary}>{first.summary || first.service_id}</span>
        </>}
      </div>
      <div className="alert-bar-actions">
        <button type="button" onClick={() => open('alerts')} aria-haspopup="dialog">告警详情 ({alerts.length})</button>
        <button type="button" onClick={() => open('audits')} aria-haspopup="dialog">安全审计 ({audits.length})</button>
      </div>
    </div>
  </section>
}

export function AlertInspector({ kind, room, audits, select, close }: { kind: 'alerts' | 'audits'; room: Room; audits: Safety[]; select: (id: string) => void; close: () => void }) {
  const alerts = firingAlerts(room)
  const active = useRef(false)
  const drillControl = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean; rule?: string }>()
  async function changeWebhook(action: () => Promise<string>, focusAfter?: HTMLElement) {
    if (active.current) return
    active.current = true
    setBusy(true)
    setFeedback(undefined)
    try {
      const message = await action()
      if (focusAfter && document.activeElement === focusAfter) drillControl.current?.focus()
      setFeedback({ text: message })
    } catch (error) {
      if (error instanceof ApiError && error.webhookBlock) {
        const result = error.webhookBlock
        setFeedback({ text: 'HTTP 422 · ' + result.status + ' · ' + result.reason + ' 已记录至安全审计。', rule: result.rule_id })
      } else setFeedback({ text: error instanceof Error ? error.message : String(error), error: true })
    } finally {
      room.refreshSnapshot()
      active.current = false
      setBusy(false)
    }
  }

  return <Dialog title={kind === 'alerts' ? '活跃告警' : '安全审计'} close={close}>
    {kind === 'alerts' ? <>
      <details className="webhook-drill">
        <summary ref={drillControl}>生产告警 Webhook 演练 <ChevronDown size={15} aria-hidden="true" /></summary>
        <div className="assessment-buttons">
          {webhookDrills.map(({ id, label }) => <button key={id} type="button" aria-disabled={busy}
            onClick={() => void changeWebhook(async () => {
              const result = await room.transport.sendWebhookAlert(webhookDrillPayload(id))
              return '已接收 ' + result.alerts.length + ' 条 Webhook 告警。'
            })}>{label}</button>)}
        </div>
      </details>
      <div role={feedback?.error ? 'alert' : 'status'} className={feedback?.error ? 'inline-error' : 'webhook-status'}>
        {feedback?.rule && <Tag tone="red">{feedback.rule}</Tag>}{busy ? '正在处理 Webhook…' : feedback?.text}
      </div>
      {alerts.length ? <ul className="inspection-list">{alerts.map((alert) => {
        const external = alert.labels?.source === 'webhook'
        const provider = alert.labels?.provider
        return <li key={alert.alert_id}>
          <div className="detail-meta"><Tag tone={alert.severity === 'P1' ? 'red' : 'amber'}>{alert.severity}</Tag>
            {external && <Tag tone="blue">Webhook · {(provider && webhookProviders[provider]) || '外部告警'}</Tag>}
            <time dateTime={alert.started_at}>{utc(alert.started_at)} UTC</time><span>{alert.labels?.domain}</span>
          </div>
          <h3><BreakableCode value={alert.title} /></h3><p>{alert.summary}</p><BreakableCode value={alert.alert_id} />
          <div className="assessment-buttons alert-actions">
            <button type="button" onClick={() => { select(alert.service_id); close() }}>查看 <BreakableCode value={alert.service_id} /> 遥测</button>
            {external && <button type="button" aria-disabled={busy} onClick={(event) => void changeWebhook(async () => {
              await room.transport.deleteWebhookAlert(alert.alert_id)
              return '已解除外部告警 · ' + alert.alert_id
            }, event.currentTarget)}>解除外部告警<span className="sr-only"> · {alert.title}</span></button>}
          </div>
        </li>
      })}</ul> : <Empty>{room.snapshot ? '当前无活跃告警' : '等待同步'}</Empty>}
    </>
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
