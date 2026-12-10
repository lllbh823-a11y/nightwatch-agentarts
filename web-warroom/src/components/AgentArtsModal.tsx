import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Network, X } from 'lucide-react'
import type { Health, PreflightReport, Stage, Warroom } from '../services/contract.ts'
import { asText } from '../services/sse.ts'
import type { useWarroom } from '../useWarroom.ts'
import { useDialog } from './Controls.tsx'
import { BreakableCode, copyText, Tag, utc } from './shared.tsx'

type Trace = ReturnType<typeof useWarroom>['trace']
type StageStatus = 'running' | 'done' | 'waiting' | 'blocked' | 'failed'

const engineShort = { cloud: 'AgentArts 云端', unconfigured: 'AgentArts 未配置 · 兜底', fallback: 'AgentArts 降级 · 兜底', demo: '本地工具编排', mock: '离线演示 · Mock' }
const engineLabels = {
  cloud: '华为云 AgentArts 云端直连',
  unconfigured: 'AgentArts 未回填 API · 自动演练兜底',
  fallback: 'AgentArts 云端调用降级 · 本地演练兜底',
  demo: '本地真工具编排 (Demo)',
  mock: '前端离线演示 (Mock)',
}

export function EngineBadge({ status, full = false }: { status: keyof typeof engineLabels; full?: boolean }) {
  return <span className={'engine-badge engine-' + status} title={engineLabels[status]}><i className="plain-dot" aria-hidden="true" />{full ? engineLabels[status] : engineShort[status]}</span>
}

export const agentStages: { stage: Stage; name: string; label: string; short: string }[] = [
  { stage: 'triage', name: 'Triage Agent', label: '分诊', short: 'Triage' },
  { stage: 'rca', name: 'RCA Detective Agent', label: '根因', short: 'RCA' },
  { stage: 'remediation', name: 'Remediation & Safety Gate Agent', label: '自愈', short: 'Safety Gate' },
  { stage: 'postmortem', name: 'Postmortem Evolution Agent', label: '复盘', short: 'Postmortem' },
]
export type AgentFocus = Stage | 'overview' | 'commander'

export function stageModel(trace: Trace, awaitingApproval: boolean, engine: keyof typeof engineLabels) {
  const stages: Partial<Record<Stage, StageStatus>> = {}
  const loaded = new Set<string>()
  let commander: StageStatus | undefined
  let blocked = false
  for (const event of trace.events) {
    if (event.type === 'agent_stage') {
      const { agent_name, stage, status } = event.data
      if (asText(agent_name).startsWith('Incident Commander')) commander = status
      else stages[stage] = status
    }
    if (event.type === 'skill_loaded') loaded.add(asText(event.data.skill_name))
    if (event.type === 'safety_blocked') blocked = true
    if (event.type === 'incident_resolved') {
      if (commander) commander = 'done'
      stages.remediation = 'done'
      if (event.data.postmortem_md) stages.postmortem = 'done'
    }
  }
  if (blocked) stages.remediation = 'blocked'
  else if (trace.outcome && !trace.outcome.ok) stages.remediation = 'failed'
  else if (awaitingApproval && !trace.historical) stages.remediation = 'waiting'
  const local = engine !== 'cloud' && !commander
  if (local) {
    const progress = Object.values(stages)
    if (blocked || awaitingApproval || stages.postmortem === 'done' || (trace.stopped && progress.some((status) => status === 'done' || status === 'failed'))) commander = 'done'
    else if (!trace.stopped && progress.length) commander = 'running'
  }
  return { stages, loaded, commander, local }
}
export function commanderLabel(model: ReturnType<typeof stageModel>, trace: Trace) {
  return model.local ? '本地编排路由 · ' + (model.commander === 'done' ? '已完成' : model.commander === 'running' ? '进行中' : '待命') : stageLabel(model.commander, trace)
}
export function stageLabel(status: StageStatus | undefined, trace: Trace) {
  if (!status) return trace.id ? '未记录' : '待命'
  if (status === 'running') return trace.stopped ? '未完成' : '进行中'
  return { done: '已完成', waiting: '等待审批', blocked: '已拦截', failed: '执行失败' }[status]
}

const skills = [
  { name: 'oom-triage', script: 'predict_oom.py' },
  { name: 'latency-db', script: 'attribution_score.py' },
  { name: 'bad-release-rollback', script: 'diff_risk_scanner.py' },
]

const mcpTemplate = {
  mcpServers: {
    'nightwatch-observe-mcp': { url: 'http://<ECS_PUBLIC_IP>:8201/mcp', type: 'streamableHttp', headers: { Authorization: 'Bearer <MCP_OBSERVE_TOKEN>' } },
    'nightwatch-action-mcp': { url: 'http://<ECS_PUBLIC_IP>:8202/mcp', type: 'streamableHttp', headers: { Authorization: 'Bearer <MCP_ACTION_TOKEN>' } },
  },
}
const mcpLabels: Record<string, string> = { ok: '在线', unreachable: '不可达', unconfigured: '未配置探针', simulated: '本地模拟' }

export function AgentArtsModal({ health, trace, engine, awaitingApproval, close, transport, openEval, focus = 'overview' }: {
  health: Health | null | undefined
  trace: Trace
  engine: keyof typeof engineLabels
  awaitingApproval: boolean
  close: () => void
  transport: Warroom
  openEval: () => void
  focus?: AgentFocus
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const targeted = useRef<HTMLElement>(null)
  const composing = useRef(false)
  const [report, setReport] = useState<PreflightReport>()
  const [latency, setLatency] = useState(0)
  const [failure, setFailure] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const dismiss = useDialog(dialog, focus === 'overview' ? closeButton : targeted)
  const requestClose = () => dismiss(close)
  useEffect(() => {
    const abort = new AbortController()
    const start = performance.now()
    void transport.preflight(abort.signal).then((value) => {
      if (!abort.signal.aborted) { setLatency(Math.round(performance.now() - start)); setReport(value); setFailure('') }
    }, (error: unknown) => {
      if (!abort.signal.aborted) setFailure(error instanceof Error ? error.message : String(error))
    })
    return () => abort.abort()
  }, [transport])
  const model = stageModel(trace, awaitingApproval, engine)
  const { stages, loaded, commander } = model
  const stats = report?.kb ?? health?.kb_stats
  const showStage = (status?: StageStatus) => <Tag tone={status === 'done' ? 'green' : status === 'waiting' ? 'amber'
    : status === 'blocked' || status === 'failed' ? 'red' : status === 'running' && !trace.stopped ? 'blue' : 'muted'}>{stageLabel(status, trace)}</Tag>

  return <dialog ref={dialog} className="dialog agentarts-inspector" aria-labelledby="agentarts-title"
    onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
    onKeyDown={(event) => { if (event.key === 'Escape' && (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current)) event.preventDefault() }}
    onCancel={(event) => { event.preventDefault(); if (!composing.current) requestClose() }}
    onClick={(event) => { if (event.target === event.currentTarget) requestClose() }}>
    <div className="inspector-shell">
      <header className="drawer-header">
        <div className="drawer-icon"><Network size={23} /></div>
        <div><h2 id="agentarts-title">AgentArts 平台检查器</h2></div>
        <button ref={closeButton} type="button" className="icon-button" onClick={requestClose} aria-label="关闭 AgentArts Platform Inspector"><X size={20} /></button>
      </header>
      <div className="inspector-content">
        <section className="inspector-section inspector-topology" aria-labelledby="agentarts-topology">
          <h3 id="agentarts-topology">多智能体编排拓扑 <code>1 + 4</code></h3>
          <div className="inspector-commander" ref={focus === 'commander' ? (node) => { targeted.current = node } : undefined} tabIndex={-1}><strong>Incident Commander</strong>
            {model.local ? <Tag tone={commander === 'done' ? 'green' : 'muted'}>{commanderLabel(model, trace)}</Tag> : showStage(commander)}</div>
          <div className="inspector-branch" aria-hidden="true"><ChevronDown size={15} /></div>
          <ul className="inspector-agents">
            {agentStages.map(({ stage, name }) => <li key={stage} ref={focus === stage ? (node) => { targeted.current = node } : undefined} tabIndex={-1}><strong>{name}</strong>{showStage(stages[stage])}</li>)}
          </ul>
        </section>
        <section className="inspector-section inspector-preflight" aria-labelledby="preflight-title">
          <h3 id="preflight-title">连接与就绪检查</h3>
          {failure ? <p role="alert" className="inline-error">检查失败 · {failure}</p> : report ? <>
            <dl className="inspector-session">
              <dt>BFF 请求</dt><dd><Tag tone={report.bff.status === 'ok' ? 'green' : 'muted'}>{report.bff.status === 'ok' ? '在线' : '离线演示'}</Tag>
                {report.bff.version && <code> {report.bff.version} · 检查往返 {latency} ms</code>}</dd>
              <dt>Chaos Arena</dt><dd><Tag tone={report.arena.reachable ? 'green' : 'red'}>{report.arena.reachable ? '可达' : '不可达'}</Tag>
                <code> {report.arena.mode} · {report.arena.latency_ms} ms · {report.arena.node_count} 节点</code></dd>
              <dt>SQLite</dt><dd><Tag tone={report.bff.sqlite_persistent ? 'green' : 'muted'}>{report.bff.sqlite_persistent ? '持久化已启用' : report.bff.status === 'offline' ? '离线浏览器归档' : '内存存储'}</Tag></dd>
              <dt>AgentArts API</dt><dd><Tag tone={report.agentarts.configured ? 'green' : 'muted'}>{report.agentarts.configured ? '已配置' : '未配置'}</Tag>
                {report.agentarts.configured && <code> {report.agentarts.payload_style}{report.agentarts.stream ? ' · SSE' : ''}</code>}</dd>
              <dt>检查时间</dt><dd><code>{utc(report.checked_at)} UTC</code></dd>
            </dl>
          </> : <p role="status">正在检查平台连接…</p>}
        </section>
        <section className="inspector-section" aria-labelledby="agentarts-skills">
          <h3 id="agentarts-skills">自定义 AgentArts Skill 包 <code>03</code></h3>
          <ul className="inspector-stack">
            {skills.map(({ name, script }) => <li key={name}>
              <div><strong>{name}</strong><code>{script}</code></div>
              {loaded.has(name) && <Tag tone="cyan">已加载</Tag>}
            </li>)}
          </ul>
        </section>
        <section className="inspector-section" aria-labelledby="agentarts-mcp">
          <h3 id="agentarts-mcp">读写隔离双远程 MCP</h3>
          <p className="inspector-detail">Streamable HTTP</p>
          <ul className="inspector-stack">
            <li><div><strong>nightwatch-observe-mcp</strong><code>:8201/mcp</code></div><Tag tone="cyan">只读 {report?.mcp.observe_tools ?? 6} 工具</Tag>
              {report && <Tag tone={report.mcp.observe_status === 'ok' ? 'green' : report.mcp.observe_status === 'unreachable' ? 'red' : 'muted'}>{mcpLabels[report.mcp.observe_status] ?? report.mcp.observe_status}</Tag>}</li>
            <li><div><strong>nightwatch-action-mcp</strong><code>:8202/mcp</code></div><Tag tone="amber">受控写 {report?.mcp.action_tools ?? 5} 工具</Tag>
              {report && <Tag tone={report.mcp.action_status === 'ok' ? 'green' : report.mcp.action_status === 'unreachable' ? 'red' : 'muted'}>{mcpLabels[report.mcp.action_status] ?? report.mcp.action_status}</Tag>}</li>
          </ul>
          <p className="inspector-detail inspector-rules"><code>SEC-001~007</code> 安全红线</p>
          <button onClick={() => void copyText(JSON.stringify(mcpTemplate, null, 2)).then(() => setCopyStatus('已复制配置模板。'), () => setCopyStatus('剪贴板不可用。'))}>复制 MCP 配置模板</button>
          <p role="status" className="subtle">{copyStatus}</p>
        </section>
        <section className="inspector-section" aria-labelledby="agentarts-kb">
          <h3 id="agentarts-kb">结构化知识库与评估</h3>
          <strong>nightwatch-ops-runbooks</strong>
          <p className="inspector-detail"><code>pangu_embedding</code> · <code>pangu_rerank</code></p>
          <p className="inspector-detail"><code>##</code> 分段 · 复盘回流</p>
          <p className="inspector-kb-count">{stats ? <>已加载 <b>{stats.total_docs}</b> 篇 · Runbook {stats.runbooks} / 复盘 {stats.postmortems}</> : '暂未获取知识库加载篇数'}</p>
          {report && <div className="kb-stats">{Object.entries(report.kb.by_domain).map(([domain, count]) => <Tag key={domain}>{domain} {count}</Tag>)}</div>}
          <button onClick={openEval}>查看 40 题评测与安全矩阵</button>
        </section>
        <section className="inspector-section" aria-labelledby="agentarts-session">
          <h3 id="agentarts-session">{trace.historical ? '回放会话' : '当前会话'}</h3>
          <dl className="inspector-session">
            <dt>Session / Incident ID</dt>
            <dd><BreakableCode value={trace.id || '暂无会话'} /></dd>
            <dt>BFF 状态</dt><dd>{health ? '在线 · ' + health.arena_mode + ' · ' + health.version : health === null ? '离线' : '正在连接'}</dd>
            <dt>AgentArts 云端 API</dt>
            <dd>{health ? (health.agentarts_configured ? '已配置' : '未配置') : '配置状态未知'}</dd>
            <dt>{trace.id ? '会话引擎' : '当前引擎'}</dt>
            <dd><EngineBadge status={engine} full /></dd>
          </dl>
        </section>
      </div>
    </div>
  </dialog>
}
