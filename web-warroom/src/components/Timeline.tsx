import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { gsap, useMotion } from '../motion.ts'
import { curatedEvents, toolCalls } from '../presentation.ts'
import type { Room } from '../presentation.ts'
import type { Calculation, Finding, Incident, ToolCall, WarEvent } from '../services/contract.ts'
import { asText } from '../services/sse.ts'
import { agentStages, EngineBadge, stageModel, stageLabel } from './AgentArtsModal.tsx'
import type { AgentFocus } from './AgentArtsModal.tsx'
import { BreakableCode, clamp, Deltas, duration, Empty, HitCard, number, percent, RawJson, Tag, utc } from './shared.tsx'

function useEta(data: Calculation, start: number, frozen: number) {
  const [now, setNow] = useState(Date.now)
  const eta = data.eta_oom_minutes == null ? null : data.eta_oom_minutes * 60
  useEffect(() => {
    if (frozen || eta == null) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [frozen, eta])
  const remaining = eta == null ? null : Math.max(0, eta - Math.max(0, (frozen || now) - start) / 1000)
  return { remaining, fraction: remaining == null || !eta ? 0 : clamp(remaining / eta) }
}
function EtaSummary({ data, start, frozen }: { data: Calculation; start: number; frozen: number }) {
  const { remaining } = useEta(data, start, frozen)
  return <>OOM 预计 <code>{remaining == null ? '—' : duration(remaining)}</code> · <code>{number(data.slope_mb_per_min, 1)} MB/min · R² {number(data.r_squared, 3)}</code></>
}
export function SandboxSummary({ data, title, start, frozen }: { data: Calculation; title: string; start: number; frozen: number }) {
  if ('eta_oom_minutes' in data || 'slope_mb_per_min' in data) return <EtaSummary data={data} start={start} frozen={frozen} />
  const top = data.ranked_services?.find((item) => item.service_id === data.top_root_cause_service) ?? data.ranked_services?.[0]
  if (top) return <>归因首位 <BreakableCode value={top.service_id} /> · <code>{number(top.attribution_score, 1)}</code> 分 · 自耗时 <code>{number(top.self_latency_ms)} ms</code></>
  if (data.findings) {
    const severity = ['critical', 'high', 'medium', 'low']
    const rank = (finding: Finding) => { const index = severity.indexOf(asText(finding.severity).toLowerCase()); return index < 0 ? severity.length : index }
    const first = data.findings.reduce<Finding | undefined>((highest, item) => highest && rank(highest) <= rank(item) ? highest : item, undefined)
    return first ? <>命中 <BreakableCode value={first.rule_id} /> · <code>{data.findings.length}</code> 项</> : <>规则扫描通过</>
  }
  return <>{title}</>
}

function Oom({ data, start, frozen }: { data: Calculation; start: number; frozen: number }) {
  const { remaining, fraction } = useEta(data, start, frozen)
  const slope = data.slope_mb_per_min ?? 0
  const current = data.current_mb ?? 0
  const limit = data.memory_limit_mb ?? 0
  const floor = Math.max(0, current - 5 * slope)
  const y = (value: number) => 28 - 24 * clamp((value - floor) / Math.max(1, limit - floor))
  const latest = 4 + 104 * clamp((current - floor) / Math.max(1, limit - floor))
  const rise = current > 0 && limit > current && slope > .5
  return <div className="oom-widget">
    <div className="oom-gauge">
      <svg viewBox="0 0 100 58" aria-hidden="true"><path d="M8 52a42 42 0 0 1 84 0" pathLength="100" className="gauge-base" /><path d="M8 52a42 42 0 0 1 84 0" pathLength="100" strokeDasharray={(fraction * 100) + ' 100'} className="gauge-value" /></svg>
      <div><strong className="mono">{remaining == null ? '—' : duration(remaining)}</strong><small>距 OOM</small></div>
    </div>
    <dl><div><dt>增长斜率</dt><dd>{number(data.slope_mb_per_min, 1)} MB/min</dd></div><div><dt>拟合 R²</dt><dd>{number(data.r_squared, 3)}</dd></div><div><dt>内存利用</dt><dd>{data.utilization_pct == null ? '—' : number(data.utilization_pct, 1) + '%'}</dd></div></dl>
    {rise && <svg className="oom-sparkline" viewBox="0 0 112 36" role="img" aria-label={`OLS 线性拟合 · 当前 ${current} MB · 内存上限 ${limit} MB`}>
      <path d="M4 4H108" className="oom-limit" />
      <path d={`M4 28L${latest} ${y(current)}`} className="oom-fitted" />
      <path d={`M${latest} ${y(current)}L108 4`} className="oom-projection" />
      <circle cx={latest} cy={y(current)} r="2.5" />
    </svg>}
  </div>
}

function Findings({ items }: { items: Finding[] }) {
  const groups = new Map<string, { item: Finding; lines: Set<number>; count: number }>()
  for (const item of items) {
    const key = [item.rule_id, item.severity, item.file, item.line ?? item.reason].join('\u0000')
    const group = groups.get(key) ?? { item, lines: new Set<number>(), count: 0 }
    if (item.line_no != null) group.lines.add(item.line_no)
    group.count += 1
    groups.set(key, group)
  }

  return <table className="finding-table"><caption>规则与命中证据</caption><tbody>
    {[...groups].map(([key, { item, lines, count }]) => {
      const ranges: [number, number][] = []
      for (const line of [...lines].sort((a, b) => a - b)) {
        const previous = ranges.at(-1)
        if (previous && line === previous[1] + 1) previous[1] = line
        else ranges.push([line, line])
      }
      const locations = ranges.map(([first, last]) => first === last ? `L${first}` : `L${first}–L${last}`)
      const summary = locations.slice(0, 2).join(', ') + (locations.length > 2 ? '…' : '')
      const location = [summary, count > 1 ? `(×${count})` : ''].filter(Boolean).join(' ')
      return <tr key={key}><th scope="row"><Tag tone={asText(item.rule_id).startsWith('SEC') ? 'red' : 'amber'}>{asText(item.rule_id)}</Tag><small className="mono">{item.severity}</small></th>
        <td>{(item.file || location) && <small className="finding-source mono" title={[item.file, ...locations].filter(Boolean).join(' · ')}>
          {item.file && <BreakableCode value={item.file} />}{location && <span className="finding-location"> {location}</span>}
        </small>}<BreakableCode value={item.line ?? item.reason ?? '—'} /></td></tr>
    })}
  </tbody></table>
}

export function Sandbox({ data, start, frozen }: { data: Calculation; start: number; frozen: number }) {
  if ('eta_oom_minutes' in data || 'slope_mb_per_min' in data) return <Oom data={data} start={start} frozen={frozen} />
  if (data.ranked_services?.length) {
    return <div className="attribution">
      <div className="rank-legend"><span>自身耗时</span><span>下游传导</span></div>
      {data.ranked_services.map((item) => {
        const share = item.self_latency_share ?? (item.self_latency_ms != null && item.p99_latency_ms ? item.self_latency_ms / item.p99_latency_ms : undefined)
        const infra = data.infra_bottlenecks?.includes(item.service_id)
        const propagated = !item.is_infra && (item.p99_latency_ms ?? 0) >= 500 && share != null && share <= .25
        return <div className={'rank-row' + (item.service_id === data.top_root_cause_service ? ' rank-root' : '')} key={item.service_id}>
          <div><BreakableCode value={item.service_id} />{infra && <Tag tone="amber">基础设施瓶颈</Tag>}{propagated && <Tag tone="blue">表象传导</Tag>}<b>{number(item.attribution_score, 1)}</b></div>
          {share != null && <div className="rank-track" role="img" aria-label={`自身耗时 ${percent(share)}，下游传导 ${percent(1 - share)}`}><i style={{ width: percent(clamp(share)) }} /></div>}
          <small className="mono">P99 {number(item.p99_latency_ms)} ms · 自耗时 {number(item.self_latency_ms)} ms{share != null && ' / ' + percent(share)} · 错误率 {percent(item.error_rate)}</small>
        </div>
      })}
    </div>
  }
  if (data.findings) return data.findings.length ? <Findings items={data.findings} /> : <p>规则扫描通过。</p>
  return <RawJson value={data} />
}

function TraceRow({ tone, time, title, children }: { tone: string; time: number | string; title: ReactNode; children?: ReactNode }) {
  return <li className={'trace-row trace-' + tone}>
    <span className="trace-node" aria-hidden="true" />
    <article className="trace-card"><header><strong>{title}</strong><time>{utc(time)}</time></header>{children}</article>
  </li>
}

function toolLabel(call?: ToolCall) {
  if (!call) return ''
  return asText(call.server).includes('action') ? 'Action-MCP 受控写' : 'Observe-MCP 只读'
}

const EventCard = memo(function EventCard({ item, call, activeApproval, onApproval, onEvidence, curated, frozen }: { item: WarEvent; call?: ToolCall; activeApproval: boolean; onApproval: (id: string) => void; onEvidence: (item?: Extract<WarEvent, { type: 'sandbox_calc' }>) => void; curated: boolean; frozen: number }) {
  const time = 'ts' in item.data && item.data.ts ? item.data.ts : item.receivedAt
  const { data } = item
  switch (item.type) {
    case 'agent_stage':
      return <TraceRow time={time} tone={item.data.status === 'done' ? 'green' : 'cyan'} title={asText(item.data.agent_name)}>
        <div className="trace-meta">
          <Tag tone={item.data.status === 'done' ? 'green' : 'blue'}>{item.data.status === 'done' ? '已完成' : '执行中'}</Tag>
          <code>{asText(item.data.stage).toUpperCase()}</code>
        </div>
      </TraceRow>
    case 'skill_loaded':
      return <TraceRow time={time} tone="cyan" title={<>加载技能 <BreakableCode value={item.data.skill_name} /></>}>
        {item.data.reason && <p>{item.data.reason}</p>}
      </TraceRow>
    case 'mcp_call':
      return <TraceRow time={time} tone={asText(item.data.server).includes('action') ? 'amber' : 'cyan'} title={<BreakableCode value={item.data.tool} />}>
        <div className="trace-meta"><span>{toolLabel(item.data)}</span><BreakableCode value={item.data.call_id} /></div>
        <RawJson value={item.data.args} />
      </TraceRow>
    case 'mcp_result': {
      const tool = call
      const isBlocked = item.data.status !== 'ok'
      const serverName = toolLabel(tool)
      return <TraceRow time={time} tone={isBlocked ? 'red' : 'muted'} title={<BreakableCode value={tool?.tool ?? item.data.call_id} />}>
        <div className="trace-meta">
          {isBlocked ? <Tag tone="red">{item.data.status}</Tag> : serverName && <span>{serverName}</span>}
          {item.data.latency_ms != null && <code>{item.data.latency_ms} ms</code>}
        </div>
        {item.data.summary && <p>{item.data.summary}</p>}
        {item.data.raw !== undefined && <RawJson value={item.data.raw} />}
      </TraceRow>
    }
    case 'rag_hit':
      return <TraceRow time={time} tone={item.data.source === 'postmortem' ? 'gold' : 'blue'} title="知识检索命中"><HitCard hit={item.data} /></TraceRow>
    case 'sandbox_calc':
      return <TraceRow time={time} tone="cyan" title={item.data.title}>
        {curated ? <p><SandboxSummary data={item.data.result} title={item.data.title} start={typeof time === 'string' ? Date.parse(time) || item.receivedAt : time} frozen={frozen} /></p>
          : <Sandbox data={item.data.result} start={typeof time === 'string' ? Date.parse(time) || item.receivedAt : time} frozen={frozen} />}
        <button type="button" className="text-button jump" onClick={() => onEvidence(item)}>查看闸门证据 <ArrowUpRight size={14} /></button>
      </TraceRow>
    case 'safety_blocked':
      return <TraceRow time={time} tone="red" title="安全红线已拦截">
        <div className="trace-meta"><Tag tone="red">{item.data.rule_id}</Tag><BreakableCode value={item.data.source ?? '—'} /></div>
        <p>{item.data.reason}</p>
      </TraceRow>
    case 'approval_required':
      return <TraceRow time={time} tone={item.data.risk_level === 'L3_HIGH_RISK' ? 'red' : 'amber'} title="请求人工审批">
        <div className="trace-meta"><Tag tone={item.data.risk_level === 'L3_HIGH_RISK' ? 'red' : 'amber'}>{item.data.risk_level}</Tag><BreakableCode value={item.data.service_id} /></div>
        <p>{item.data.reason}</p>
        {activeApproval && <button type="button" className="text-button jump" onClick={() => onApproval(item.data.approval_id)}>定位审批闸门 <ArrowUpRight size={14} /></button>}
      </TraceRow>
    case 'thought_delta':
      return <TraceRow time={time} tone="muted" title="研判记录"><blockquote>{asText(item.data.text) || '研判记录为空'}</blockquote></TraceRow>
    case 'incident_resolved':
      return <TraceRow time={time} tone="green" title="事故闭环">
        <div className="trace-meta"><Tag tone="green">已恢复</Tag><BreakableCode value={item.data.root_cause_service} /></div>
        <Deltas before={item.data.before} after={item.data.after} mttr={item.data.mttr_sec} />
      </TraceRow>
    default:
      return <TraceRow time={time} tone="muted" title="AgentArts 遥测"><RawJson value={data} /></TraceRow>
  }
})

function Orchestration({ room, onInspector }: { room: Room; onInspector: (focus: AgentFocus) => void }) {
  const { trace } = room
  const states = stageModel(trace, room.approvals.some((ticket) => ticket.incident_id === trace.id), room.sessionEngine)
  const root = useRef<HTMLDivElement>(null)
  const active = Object.entries(states.stages).filter(([, state]) => state === 'running').map(([id]) => id).join('/')
  useMotion(root, (element) => {
    if (trace.historical || trace.stopped) return
    const indicators = element.querySelectorAll('[data-running] .stage-indicator')
    if (indicators.length) gsap.from(indicators, { scale: .75, opacity: .4, duration: .24, ease: 'power3.out' })
  }, [active, states.commander, trace.historical, trace.stopped])

  return <div className="orchestration" ref={root}>
    <header className="orchestration-head">
      <button type="button" className="orchestration-trigger" onClick={() => onInspector('overview')} aria-haspopup="dialog">
        <h2>AgentArts <code>1 + 4</code></h2>
      </button>
      <EngineBadge status={room.sessionEngine} />
    </header>
    <div className="stage-pipeline" role="group" aria-label="多智能体编排阶段">
      {agentStages.map(({ stage, name, label }) => {
        const status = states.stages[stage]
        const stateText = stageLabel(status, trace)
        return <button key={stage} type="button" onClick={() => onInspector(stage)}
          aria-label={name + ' · ' + stateText} title={name + ' · ' + stateText}
          data-running={status === 'running' && !trace.stopped ? '' : undefined}
          className={'pipeline-step stage-' + (status ?? 'idle')}>
          <i className={'stage-indicator stage-' + (status ?? 'idle')} aria-hidden="true" />
          <span>{label}</span>
        </button>
      })}
    </div>
  </div>
}

export function ReplayControl({ room, after }: { room: Room; after?: () => void }) {
  const { trace, incidents, approvals, action, analysisRunning } = room
  const busy = Boolean(action) || analysisRunning
  if (approvals.length && trace.id) return <button type="button" disabled={busy} onClick={() => { after?.(); void room.replayIncident(trace.id) }}>回放当前事故</button>
  return <select aria-label="回放历史事故" value={trace.historical ? trace.id : ''} disabled={busy || Boolean(approvals.length) || !incidents.length}
    onChange={(event) => {
      const incident = incidents.find((item) => item.incident_id === event.target.value)
      if (incident) { after?.(); void room.replayIncident(incident) }
    }}>
    <option value="">事故回放</option>{incidents.map((item: Incident) => <option value={item.incident_id} key={item.incident_id}>
      {utc(item.started_at)} · {item.status} · {item.incident_id.slice(0, 14)}
    </option>)}
  </select>
}

const filters = [{ id: 'key', title: '关键证据' }, { id: 'all', title: '全部事件' }] as const
type Filter = typeof filters[number]['id']

export const Timeline = memo(function Timeline({ room, onApproval, onEvidence, onInspector }: {
  room: Room; onApproval: (id: string) => void; onEvidence: (event?: Extract<WarEvent, { type: 'sandbox_calc' }>) => void;
  onInspector: (focus: AgentFocus) => void
}) {
  const [filter, setFilter] = useState<Filter>('key')
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [fresh, setFresh] = useState(0)
  const { trace, approvals } = room
  const { events, id: current, historical } = trace
  const calls = useMemo(() => toolCalls(events), [events])
  const receiving = room.analysisRunning || room.action === 'approve'
  const cloud = room.sessionEngine === 'cloud'
  const shown = useMemo(() => filter === 'all' ? events : curatedEvents(events, calls, cloud, receiving), [filter, events, calls, cloud, receiving])
  const prior = useRef({ length: shown.length, current, filter })
  const busy = receiving || room.action === 'replay'

  useLayoutEffect(() => {
    const el = feed.current
    if (!el) return
    const changed = prior.current.current !== current
    const filterChanged = prior.current.filter !== filter
    const added = changed || filterChanged ? 0 : Math.max(0, shown.length - prior.current.length)
    prior.current = { length: shown.length, current, filter }
    if (changed) { el.scrollTop = 0; follow.current = true }
    if (changed || filterChanged) setFresh(0)
    if (historical) return
    const desktop = matchMedia('(min-width: 1080px)').matches
    const inspecting = document.activeElement?.closest('details[open]') && el.contains(document.activeElement)
    if (desktop && follow.current && !inspecting) { el.scrollTop = el.scrollHeight; setFresh(0) }
    else if (added) setFresh((count) => count + added)
  }, [shown, current, historical, filter])

  const goLatest = () => {
    const el = feed.current
    if (el) {
      if (matchMedia('(min-width: 1080px)').matches) el.scrollTop = el.scrollHeight
      else el.querySelector('ol > :last-child')?.scrollIntoView({ block: 'nearest' })
    }
    follow.current = true
    setFresh(0)
  }

  return <aside className="panel intelligence" aria-label="AgentArts 执行轨迹">
    <Orchestration room={room} onInspector={onInspector} />
    <div className="trace-toolbar">
      <div className="trace-tabs" role="group" aria-label="轨迹事件筛选">
        {filters.map((option) => (
          <button key={option.id} type="button" className="trace-tab" aria-pressed={filter === option.id}
            onClick={() => setFilter(option.id)}>
            {option.title}
            {events.length > 0 && option.id === filter && <span className="trace-tab-count mono">{shown.length}</span>}
          </button>
        ))}
      </div>
      <div className="trace-replay"><ReplayControl room={room} /></div>
    </div>
    <div ref={feed} className="trace-feed" onScroll={(event) => {
      const el = event.currentTarget
      follow.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 80
      if (follow.current) setFresh(0)
    }}>
      {shown.length ? <ol>{shown.map((item) => <EventCard key={current + '-' + (item.id ?? 'legacy-' + events.indexOf(item))} item={item}
        call={item.type === 'mcp_result' ? calls.get(item.data.call_id) : undefined}
        activeApproval={item.type === 'approval_required' && approvals.some((ticket) => ticket.approval_id === item.data.approval_id)}
        onApproval={onApproval} onEvidence={onEvidence} curated={filter === 'key'} frozen={item.type === 'sandbox_calc' ? trace.stopped : 0} />)}</ol>
        : <div className="trace-idle"><Empty icon={null}>{busy ? '正在取证 · 等待关键证据…' : '执行轨迹将在故障分析启动后实时呈现'}</Empty></div>}
    </div>
    <footer className="trace-footer">
      {fresh ? <button type="button" className="text-button" onClick={goLatest}>查看 {fresh} 条新事件</button> :
        <span><i className={'stage-indicator ' + (busy ? 'stage-running' : '')} />{historical ? '事故回放' : busy ? '接收事件中' : trace.stopped ? '轨迹已记录' : '轨迹就绪'}</span>}
      {current && <code title={current}>{current}</code>}
    </footer>
  </aside>
})
