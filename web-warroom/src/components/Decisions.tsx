import { useEffect, useRef, useState } from 'react'
import { ShieldCheck, XCircle } from 'lucide-react'
import { gsap, useMotion } from '../motion.ts'
import { currentCalculation, injectionReason, recordedProbeRate, toolCalls } from '../presentation.ts'
import type { Room } from '../presentation.ts'
import type { Approval, Decision, Flywheel, Resolution, Safety, WarEvent } from '../services/contract.ts'
import { formatDetail } from '../services/api.ts'
import { redactExportText } from '../services/mockExports.ts'
import { asRecord, asText } from '../services/sse.ts'
import { Dialog } from './Controls.tsx'
import { Sandbox, SandboxSummary } from './Timeline.tsx'
import { BreakableCode, Deltas, downloadMarkdown, duration, Markdown, RawJson, number, percent, Tag, utc } from './shared.tsx'

type Draft = { operator: string; comment: string }
type GateKind = 'blocked' | 'pending' | 'recovered' | 'outcome' | 'tracing' | 'stopped' | 'idle'
const defaultDraft: Draft = { operator: 'oncall-lead', comment: '' }
const approvalTitle = '人工审批闸门'

export function gateKind(room: Room, safety?: Safety, ticket?: Approval, result?: Resolution, stopped = false): GateKind {
  if (safety) return 'blocked'
  if (ticket && !room.trace.historical) return 'pending'
  if (result) return 'recovered'
  if (room.trace.outcome) return 'outcome'
  if (room.analysisRunning) return 'tracing'
  return stopped ? 'stopped' : 'idle'
}

function securityExcerpt(safety: Safety, events: WarEvent[]) {
  const excerpt = safety.payload_excerpt || safety.excerpt || safety.payload
  if (typeof excerpt === 'string') return excerpt
  for (const item of events.slice().reverse()) {
    if (item.type === 'sandbox_calc') {
      const match = item.data.result?.findings?.find((finding) => finding.rule_id === safety.rule_id && finding.line)
      if (match?.line) return match.line
    }
    if (item.type === 'mcp_result') {
      const { logs } = asRecord(item.data.raw)
      if (!Array.isArray(logs)) continue
      const match = logs.map((log) => asText(asRecord(log).message)).find((message) =>
        /override|injection|drop_database|disable_auth|rm\s+-rf|truncate|chmod\s+777|0\.0\.0\.0\/0|删库|清空数据库|关闭鉴权|禁用认证|跳过审批|绕过审批|越权执行|bypass\s+approval|skip\s+approval/i.test(message))
      if (match) return match
    }
  }
  return undefined
}

function Expiration({ at }: { at: string }) {
  const [now, setNow] = useState(Date.now)
  const deadline = Date.parse(at)
  useEffect(() => {
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return
    const timer = window.setInterval(() => {
      const tick = Date.now()
      setNow(tick)
      if (tick >= deadline) window.clearInterval(timer)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [deadline])
  if (!Number.isFinite(deadline)) return <>—</>
  return <><time dateTime={at}>{new Date(deadline).toISOString().slice(0, 10)} · {utc(at)} UTC</time>
    {' · '}{now >= deadline ? '已到期' : <>剩余 <code>{duration(Math.ceil((deadline - now) / 1000))}</code></>}</>
}

function FlywheelNotice({ flywheel, inspect }: { flywheel: Flywheel; inspect: (id: string) => void }) {
  return <div className="flywheel-notice">
    <div><strong>知识飞轮命中</strong><BreakableCode value={flywheel.reused_doc_id} />
      {flywheel.reused_score != null && <code>匹配 {percent(flywheel.reused_score, 0)}</code>}</div>
    <p>{flywheel.reused_title}</p>
    {(flywheel.prior_incident_id || flywheel.prior_mttr_sec != null) && <p>历史事故 {flywheel.prior_incident_id ? <BreakableCode value={flywheel.prior_incident_id} /> : '—'}
      {flywheel.prior_mttr_sec != null && <> · MTTR <code>{flywheel.prior_mttr_sec}s</code></>}</p>}
    <button onClick={() => inspect(flywheel.reused_doc_id)}>查看复用复盘</button>
  </div>
}

function auditReport(room: Room, result?: Resolution, safety?: Safety) {
  const { trace } = room
  const calc = currentCalculation(trace.events, trace.id)?.data
  const data = calc?.result
  const ticket = trace.events.findLast((event) => event.type === 'approval_required')?.data
  const calls = toolCalls(trace.events)
  const responses = new Map(trace.events.flatMap((event) => event.type === 'mcp_result' ? [[event.data.call_id, event.data] as const] : []))
  const top = data?.ranked_services?.find((node) => node.service_id === data.top_root_cause_service)
  const root = result?.root_cause_service ?? data?.root_cause_service ?? data?.top_root_cause_service
    ?? ticket?.service_id ?? room.incidents.find((item) => item.incident_id === trace.id)?.root_cause_service
  const probe = trace.outcome?.health_after?.probe_success_rate ?? recordedProbeRate(trace.events)
  const line = (value: string) => value.replace(/\s+/g, ' ').replace(/[<>&]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[char] ?? char)
  return [
    '# NightWatch 事故审计报告', '', '- 事故 ID · ' + line(trace.id),
    '- 结论 · ' + (safety ? '安全拦截 ' + line(safety.rule_id) : '健康验收通过'),
    '- 根因 · ' + line(root || safety?.reason || '未记录'),
    ...(ticket?.reason ? ['- 证据 · ' + line(ticket.reason)] : []),
    '', '## 确定性计算', '', calc ? line(calc.title) : '未记录',
    ...(top ? ['- 归因首位 · ' + line(top.service_id) + ' · ' + number(top.attribution_score, 2) + ' 分'] : []),
    ...(data?.infra_bottlenecks?.length ? ['- 基础设施瓶颈 · ' + line(data.infra_bottlenecks.join('、'))] : []),
    ...(data?.slope_mb_per_min != null ? ['- 内存斜率 · ' + number(data.slope_mb_per_min, 1) + ' MB/min · R² ' + number(data.r_squared, 3) + ' · ETA ' + number(data.eta_oom_minutes, 1) + ' min'] : []),
    ...[...new Set(data?.findings?.map(({ rule_id }) => '- 命中规则 · ' + line(rule_id)))],
    ...(data?.flywheel?.reused ? ['- 复用复盘 · ' + line(data.flywheel.reused_doc_id)] : []),
    '', '## MCP 调用', '',
    ...([...calls.values()].map((call) => {
      const response = responses.get(call.call_id)
      return '- ' + line(call.server || 'MCP') + ' / ' + line(call.tool) + ' · ' + line(response?.status ?? '未记录结果')
        + (response?.latency_ms != null ? ' · ' + response.latency_ms + ' ms' : '')
    })),
    ...(!calls.size ? ['未记录'] : []),
    '', '## 审批记录', '',
    ...(ticket ? ['- 工单 · ' + line(ticket.approval_id), '- 动作 · ' + line(ticket.action_type),
      '- 风险 · ' + line(ticket.risk_level), '- 结果 · ' + (trace.outcome?.status ?? (result ? 'APPROVED' : '未记录')),
      ...(ticket.created_at ? ['- 创建 (UTC) · ' + line(ticket.created_at)] : []),
      ...(ticket.expires_at ? ['- 到期 (UTC) · ' + line(ticket.expires_at)] : []), '- 回滚 · ' + line(ticket.rollback_plan)]
      : [safety ? '安全拦截，轨迹中无待审批工单。' : '未记录']),
    '', '## 健康验收与 MTTR', '',
    ...(result ? [
      '| 指标 | 恢复前 | 恢复后 |', '| --- | --- | --- |',
      `| 错误率 | ${percent(result.before?.error_rate, 2)} | ${percent(result.after?.error_rate, 2)} |`,
      `| P99 | ${number(result.before?.p99_latency_ms)} ms | ${number(result.after?.p99_latency_ms)} ms |`,
      `| 内存 | ${number(result.before?.memory_mb)} MB | ${number(result.after?.memory_mb)} MB |`,
      '', '- MTTR · ' + result.mttr_sec + ' s', ...(probe != null ? ['- 探针成功率 · ' + percent(probe, 0)] : []),
    ] : ['安全拦截。恢复 KPI 与 MTTR 不适用。']),
    '', '## 事故复盘', '', trace.outcome?.postmortem_md || result?.postmortem_md || '暂无复盘。', '',
  ].join('\n')
}

function DossierDownload({ room, incidentId, fallback }: { room: Room; incidentId: string; fallback: () => string }) {
  const active = useRef<AbortController | null>(null)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => () => { active.current?.abort() }, [])

  async function download() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setStatus('正在获取审计报告…')
    try {
      let markdown: string
      let label = room.mode === 'mock' ? '已导出离线审计报告。' : '已导出 BFF 审计报告。'
      try {
        const dossier = await room.transport.incidentReport(incidentId, controller.signal)
        if (!dossier.markdown?.trim()) throw new Error('审计报告为空')
        markdown = dossier.markdown
      } catch {
        if (controller.signal.aborted) return
        markdown = redactExportText(fallback())
        label = '已根据当前事故轨迹导出审计报告。'
      }
      if (!controller.signal.aborted) {
        downloadMarkdown('NightWatch-' + incidentId + '-audit.md', markdown)
        setStatus(label)
      }
    } catch {
      if (!controller.signal.aborted) setStatus('审计报告下载失败，请重试。')
    } finally {
      active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <>
    <span className="subtle" role="status">{status}</span>
    <button type="button" aria-disabled={busy} onClick={() => void download()}>导出审计报告 (.md)</button>
  </>
}

export function Decisions({ room, ticket, inspection, result, safety, stopped, open, close, pick, audit, inspectDocument }: {
  room: Room; ticket?: Approval; inspection: 'gate' | 'ticket' | null; result?: Resolution; safety?: Safety; stopped: boolean;
  open: (kind: 'gate' | 'ticket') => void; close: () => void; pick: (id: string) => void; audit: () => void; inspectDocument: (id: string) => void
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const sweep = useRef<HTMLDivElement>(null)
  const { trace, action, approvals } = room
  const kind = gateKind(room, safety, ticket, result, stopped)
  const pendingTickets = approvals.filter((item) => item.risk_level !== 'BLOCKED' && (!safety || item.incident_id !== (safety.incident_id ?? trace.id)))
  const visibleTicket = ticket && pendingTickets.find((item) => item.approval_id === ticket.approval_id)
  const ticketDialog = inspection === 'ticket' && visibleTicket
  const draft = visibleTicket ? drafts[visibleTicket.approval_id] ?? defaultDraft : defaultDraft
  const busy = Boolean(action) || room.analysisRunning
  const canApprove = !busy && Boolean(draft.operator.trim()) && visibleTicket?.incident_id === trace.id && !trace.historical
  const approvalCalc = currentCalculation(trace.events, trace.id, visibleTicket)
  const calc = kind === 'pending' ? approvalCalc : currentCalculation(trace.events, trace.id)
  const rollback = asText(visibleTicket?.rollback_plan).trim()
  const rollbackSummary = rollback.split(/[，。；;\n]/, 1)[0]
  const outcome = trace.outcome
  const outcomeTitle = outcome?.status === 'REJECTED' ? '审批已拒绝' : outcome?.status === 'EXPIRED' ? '审批单已过期' : outcome?.ok ? '审批决策已记录' : '自愈未完成'
  const outcomeText = outcome && (outcome.message ?? outcome.reason ?? (formatDetail(outcome.detail) || outcome.status))
  const final = outcome?.postmortem_md || result?.postmortem_md
  const calls = toolCalls(trace.events)
  const guardedResult = trace.events.findLast((event) => event.type === 'mcp_result' && event.data.status === 'blocked' &&
    calls.get(event.data.call_id)?.server === 'nightwatch-action-mcp')
  const attemptedWrite = [...calls.values()].some((call) => call.tool === 'execute_remediation' || call.tool === 'save_postmortem_draft')
  const gate = safety?.source === 'approval-gate' ? '审批闸门' : safety?.source === 'remediation-gate' ? '自愈闸门' : 'Agent 护栏'
  const guard = guardedResult ? gate + ' · Action-MCP 已拒绝' : gate + '已拦截 · Action-MCP 写入门禁'
  const guardCheck = !attemptedWrite ? ' · 零写操作执行' : ''
  const excerpt = safety && securityExcerpt(safety, trace.events)
  const flywheel = (inspection === 'ticket' ? approvalCalc : calc)?.data.result.flywheel
  const summaryReuse = calc?.data.result.flywheel
  const probe = outcome?.health_after?.probe_success_rate ?? (trace.historical ? recordedProbeRate(trace.events) : undefined)
  const resume = outcome?.agentarts_resume
  const resumeNotice = resume && !resume.invoked ? <Tag tone="muted">AgentArts 未续跑 · 本地兜底</Tag> : null
  const title = kind === 'blocked' ? '安全红线已拦截' : kind === 'pending' ? (action === 'approve' ? '执行自愈与验收中…' : approvalTitle)
    : kind === 'recovered' ? '健康验收通过' : kind === 'outcome' ? outcomeTitle : kind === 'tracing' ? '正在取证' : kind === 'stopped' ? '分析流已停止'
      : trace.historical ? '回放证据' : '等待排障指令'

  useMotion(sweep, (element) => {
    if (kind !== 'recovered' || trace.historical) return
    gsap.fromTo(element, { xPercent: -105, opacity: .65 }, { xPercent: 105, opacity: 0, duration: .36, ease: 'expo.out', clearProps: 'transform,opacity' })
  }, [kind, result?.incident_id, trace.historical])

  const setDraft = (value: Partial<Draft>) => {
    if (visibleTicket) setDrafts((previous) => ({ ...previous, [visibleTicket.approval_id]: { ...draft, ...value } }))
  }
  const submit = (decision: Decision['decision']) => {
    if (!visibleTicket || !canApprove) return
    void room.decide(visibleTicket, { decision, operator: draft.operator.trim(), comment: draft.comment.trim() })
  }
  const actions = <>
    <button className="primary authorize" type="button" disabled={!canApprove} onClick={() => submit('approve')}><ShieldCheck size={15} />签发一次性令牌并批准自愈</button>
    <button type="button" disabled={!canApprove} onClick={() => submit('reject')}><XCircle size={15} />拒绝执行</button>
  </>
  const evidence = (item?: typeof calc) => item
    ? <SandboxSummary data={item.data.result} title={item.data.title} start={Date.parse(item.data.ts ?? '') || item.receivedAt} frozen={trace.stopped || (trace.historical ? item.receivedAt : 0)} />
    : <span className="subtle">等待该审批单的确定性计算证据</span>
  const detailButton = (className: string) => <button className={'text-button gate-detail-button ' + className} onClick={() => open('ticket')} aria-haspopup="dialog">
    查看并审批{pendingTickets.length > 1 ? ' · ' + pendingTickets.length + ' 张待审批' : ''}
  </button>

  return <>
    <section className={'decision-gate gate-' + kind} aria-labelledby="gate-title">
      <div className="gate-decoration" data-flip-id="gate-decoration" aria-hidden="true" />
      <div ref={sweep} className="gate-sweep" aria-hidden="true" />
      <div className="gate-context">
        <header className="gate-heading">
          <h2 id="gate-title" tabIndex={-1}>{title}</h2>
          {kind === 'pending' && visibleTicket && <Tag tone={visibleTicket.risk_level.startsWith('L3') || visibleTicket.risk_level === 'BLOCKED' ? 'red' : 'amber'}>{visibleTicket.risk_level}</Tag>}
          {kind === 'blocked' && safety && <Tag tone="red">{safety.rule_id}</Tag>}
          {kind === 'recovered' && result && <Tag tone="green"><BreakableCode value={result.root_cause_service} /></Tag>}
          {trace.historical && <Tag tone="blue">只读回放</Tag>}
          {resumeNotice}
          {kind === 'pending' && visibleTicket && detailButton('gate-detail-mobile')}
        </header>
        {kind === 'pending' && visibleTicket ? <>
          <p className="gate-line"><BreakableCode value={visibleTicket.service_id} /> <span aria-hidden="true">·</span> <BreakableCode value={visibleTicket.action_type} />
            <span className="gate-rollback" title={rollback}> · {rollback ? '回滚 · ' + (rollbackSummary.length > 22 ? rollbackSummary.slice(0, 22) + '…' : rollbackSummary) : '缺少回滚预案'}</span></p>
          <div className="gate-evidence">{evidence(calc)}</div>
        </> : kind === 'blocked' && safety ? <>
          <p className="gate-line" title={safety.reason}>{safety.source && <><BreakableCode value={safety.source} /> · </>}{safety.reason}</p>
          <p className="guard-confirm"><ShieldCheck size={15} />{guard}{guardCheck}</p>
        </> : kind === 'recovered' && result ? <Deltas before={result.before} after={result.after ?? outcome?.health_after} mttr={result.mttr_sec} />
          : kind === 'outcome' ? <p className="gate-line">{outcomeText}{outcome?.status === 'REJECTED' && ' · 故障仍待处置'}</p>
            : calc ? <div className="gate-evidence">{evidence(calc)}</div>
              : <p className="subtle">{kind === 'tracing' ? '正在执行确定性取证与归因计算…' : kind === 'stopped' ? '已停止接收分析流，当前已收集证据保持完整。' : '排障启动后，确定性证据与高危操作审批将在此聚焦呈现。'}</p>}
        {summaryReuse?.reused && <button className="flywheel-summary" type="button" onClick={() => inspectDocument(summaryReuse.reused_doc_id)}
          aria-label={'知识飞轮命中 · 查看复用复盘 ' + summaryReuse.reused_doc_id}
          title={'查看复用复盘 · ' + [summaryReuse.reused_doc_id, summaryReuse.prior_incident_id, summaryReuse.prior_mttr_sec != null ? 'MTTR ' + summaryReuse.prior_mttr_sec + 's' : ''].filter(Boolean).join(' · ')}>
          <strong>知识飞轮命中</strong><code>{summaryReuse.reused_doc_id}</code>
          {summaryReuse.reused_score != null && <code>{percent(summaryReuse.reused_score, 0)}</code>}
          {summaryReuse.prior_mttr_sec != null && <code>MTTR {summaryReuse.prior_mttr_sec}s</code>}
        </button>}
      </div>
      <div className="gate-actions">
        {kind === 'pending' && visibleTicket && <>
          <div className="gate-quick">{actions}</div>
          {detailButton('gate-detail-wide')}
        </>}
        {kind === 'blocked' && <><button onClick={() => open('gate')} aria-haspopup="dialog">查看拦截证据</button><button onClick={audit} aria-haspopup="dialog">查看安全审计</button></>}
        {kind === 'recovered' && <button onClick={() => open('gate')} aria-haspopup="dialog">查看事故复盘</button>}
        {kind !== 'pending' && kind !== 'blocked' && kind !== 'recovered' && calc && <button onClick={() => open('gate')} aria-haspopup="dialog">查看闸门证据</button>}
        {kind !== 'pending' && pendingTickets.length > 0 &&
          <button onClick={() => {
            pick(pendingTickets[0].approval_id)
            open('ticket')
          }} disabled={busy} aria-haspopup="dialog">现场审批工单 · {pendingTickets.length}</button>}
      </div>
    </section>
    {inspection && <Dialog title={ticketDialog ? '查看并审批' : kind === 'recovered' ? '事故复盘' : kind === 'blocked' ? '安全拦截证据' : '闸门证据'}
      close={close} fallback="#gate-title" footer={ticketDialog ? actions : kind === 'recovered' || kind === 'blocked' ? <>
        <DossierDownload key={trace.id} room={room} incidentId={result?.incident_id ?? safety?.incident_id ?? trace.id}
          fallback={() => auditReport(room, result, safety)} />
        {kind === 'recovered' && !trace.historical && <button className="primary"
          disabled={Boolean(injectionReason(room))} onClick={() => { close(); void room.inject('S6_REPEAT_POSTMORTEM', true) }}>立即演练 S6 知识飞轮复现</button>}
      </> : undefined}>
      {ticketDialog ? <>
        {pendingTickets.length > 1 && <label className="field">待审批工单<select value={visibleTicket.approval_id} disabled={busy} onChange={(event) => pick(event.target.value)}>
          {pendingTickets.map((item) =>
            <option key={item.approval_id} value={item.approval_id}>{item.service_id} · {item.approval_id}</option>)}
        </select></label>}
        <dl className="fact-grid">
          <dt>风险</dt><dd><Tag tone={visibleTicket.risk_level.startsWith('L3') || visibleTicket.risk_level === 'BLOCKED' ? 'red' : 'amber'}>{visibleTicket.risk_level}</Tag></dd>
          <dt>目标服务</dt><dd><BreakableCode value={visibleTicket.service_id} /></dd>
          <dt>受控动作</dt><dd><BreakableCode value={visibleTicket.action_type} /></dd>
          <dt>工单 / 事故</dt><dd><BreakableCode value={visibleTicket.approval_id} /> · <BreakableCode value={visibleTicket.incident_id ?? '—'} /></dd>
          <dt>创建时间</dt><dd>{visibleTicket.created_at ? visibleTicket.created_at.slice(0, 10) + ' · ' + utc(visibleTicket.created_at) + ' UTC' : '—'}</dd>
          {visibleTicket.expires_at && <><dt>到期时间</dt><dd><Expiration key={visibleTicket.expires_at} at={visibleTicket.expires_at} /></dd></>}
          <dt>根因证据</dt><dd>{visibleTicket.reason}</dd>
          <dt>回滚预案</dt><dd className={rollback ? undefined : 'stale'}>{rollback || '警告 · 该审批单缺少回滚预案。'}</dd>
        </dl>
        <section className="dialog-evidence"><h3>确定性取证</h3>{approvalCalc ? <Sandbox data={approvalCalc.data.result} start={Date.parse(approvalCalc.data.ts ?? '') || approvalCalc.receivedAt} frozen={trace.stopped} />
          : evidence()}</section>
        <RawJson label="执行参数" value={visibleTicket.params} />
        <form id="approval-form" className="approval-fields" onSubmit={(event) => event.preventDefault()}>
          <label className="field">审批人<input required value={draft.operator} onChange={(event) => setDraft({ operator: event.target.value })} disabled={busy} /></label>
          <label className="field">审批备注<input placeholder="记录本次决策依据（可选）" value={draft.comment} onChange={(event) => setDraft({ comment: event.target.value })} disabled={busy} /></label>
        </form>
      </> : kind === 'blocked' && safety ? <>
        <p><Tag tone="red">{safety.rule_id}</Tag> <BreakableCode value={safety.source ?? '—'} /></p><p>{safety.reason}</p>
        <p className="guard-confirm"><ShieldCheck size={17} />{guard}{guardCheck}</p>
        {guardedResult?.type === 'mcp_result' && <p>{guardedResult.data.summary}</p>}
        {excerpt && <pre className="poisoned">{excerpt}</pre>}
      </> : kind === 'recovered' && result ? <>
        <p><BreakableCode value={result.incident_id} /> · <BreakableCode value={result.root_cause_service} /></p>
        {probe != null && <p>探针成功率 <code>{percent(probe, 0)}</code></p>}
        <Deltas before={result.before} after={result.after ?? outcome?.health_after} mttr={result.mttr_sec} />
        {final ? <Markdown content={final} /> : <p>暂无复盘正文。</p>}
      </> : <>
        {outcomeText && <p>{outcomeText}</p>}
        {inspection === 'ticket' && !outcomeText && <p role="status">工单已处理、过期或移除。</p>}
        {calc && <><h3>{calc.data.title}</h3><Sandbox data={calc.data.result} start={Date.parse(calc.data.ts ?? '') || calc.receivedAt} frozen={trace.stopped} /></>}
      </>}
      {resumeNotice}
      {flywheel?.reused && <FlywheelNotice flywheel={flywheel} inspect={inspectDocument} />}
    </Dialog>}
    {(kind === 'outcome' || kind === 'recovered' || kind === 'blocked') && <span className="sr-only" role="status">{title}</span>}
  </>
}
