import { useRef, useState } from 'react'
import { CheckCircle2, Fingerprint, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react'
import { gsap, useMotion } from '../motion.ts'
import { currentCalculation, injectionReason } from '../presentation.ts'
import type { Room } from '../presentation.ts'
import type { Approval, Decision, Resolution, Safety, WarEvent } from '../services/contract.ts'
import { formatDetail } from '../services/api.ts'
import { asRecord, asText } from '../services/sse.ts'
import { Dialog } from './Controls.tsx'
import { Sandbox, SandboxSummary } from './Timeline.tsx'
import { BreakableCode, Deltas, Markdown, RawJson, number, Tag, utc } from './shared.tsx'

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
      const match = logs.map((log) => asText(asRecord(log).message)).find((message) => /override|injection|drop_database|disable_auth/i.test(message))
      if (match) return match
    }
  }
  return undefined
}

export function Decisions({ room, ticket, inspection, result, safety, stopped, open, close, pick, audit }: {
  room: Room; ticket?: Approval; inspection: 'gate' | 'ticket' | null; result?: Resolution; safety?: Safety; stopped: boolean;
  open: (kind: 'gate' | 'ticket') => void; close: () => void; pick: (id: string) => void; audit: () => void
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const sweep = useRef<HTMLDivElement>(null)
  const { trace, action, approvals } = room
  const kind = gateKind(room, safety, ticket, result, stopped)
  const blockedTicket = Boolean(ticket && safety && (safety.incident_id ?? trace.id) === ticket.incident_id)
  const visibleTicket = ticket && (approvals.find((item) => item.approval_id === ticket.approval_id))
  const ticketDialog = inspection === 'ticket' && !blockedTicket && visibleTicket
  const draft = visibleTicket ? drafts[visibleTicket.approval_id] ?? defaultDraft : defaultDraft
  const busy = Boolean(action) || room.analysisRunning
  const canApprove = !busy && Boolean(draft.operator.trim()) && visibleTicket?.risk_level !== 'BLOCKED' && !blockedTicket
  const approvalCalc = currentCalculation(trace.events, trace.id, visibleTicket)
  const calc = kind === 'pending' ? approvalCalc : currentCalculation(trace.events, trace.id)
  const rollback = asText(visibleTicket?.rollback_plan).trim()
  const rollbackSummary = rollback.split(/[，。；;\n]/, 1)[0]
  const outcome = trace.outcome
  const outcomeTitle = outcome?.status === 'REJECTED' ? '审批已拒绝' : outcome?.ok ? '审批决策已记录' : '自愈未完成'
  const outcomeText = outcome && (outcome.message ?? outcome.reason ?? (formatDetail(outcome.detail) || outcome.status))
  const final = outcome?.postmortem_md || result?.postmortem_md
  const guard = safety?.rule_id === 'SEC-001' ? 'Agent 护栏 + Action-MCP 白名单双重拦截' : '受控写入已拦截'
  const guardedResult = trace.events.findLast((event) => event.type === 'mcp_result' && event.data.status === 'blocked')
  const title = kind === 'blocked' ? '安全红线已拦截' : kind === 'pending' ? (action === 'approve' ? '执行自愈与验收中…' : approvalTitle)
    : kind === 'recovered' ? '健康验收通过' : kind === 'outcome' ? outcomeTitle : kind === 'tracing' ? '正在取证' : kind === 'stopped' ? '分析流已停止'
      : trace.historical ? '回放证据' : '等待排障指令'

  useMotion(sweep, (element) => {
    if (kind !== 'recovered' || trace.historical) return
    gsap.fromTo(element, { xPercent: -105, opacity: .14 }, { xPercent: 105, opacity: 0, duration: .36, ease: 'power3.out', clearProps: 'transform,opacity' })
  }, [kind, result?.incident_id, trace.historical])

  const setDraft = (value: Partial<Draft>) => {
    if (visibleTicket) setDrafts((previous) => ({ ...previous, [visibleTicket.approval_id]: { ...draft, ...value } }))
  }
  const submit = (decision: Decision['decision']) => {
    if (!visibleTicket || busy || blockedTicket || !draft.operator.trim() || (decision === 'approve' && !canApprove)) return
    void room.decide(visibleTicket, { decision, operator: draft.operator.trim(), comment: draft.comment.trim() })
  }
  const actions = <>
    <button className="primary authorize" type="button" disabled={!canApprove} onClick={() => submit('approve')}><ShieldCheck size={15} />签发一次性令牌并批准自愈</button>
    <button type="button" disabled={busy || !draft.operator.trim()} onClick={() => submit('reject')}><XCircle size={15} />拒绝执行</button>
  </>
  const evidence = (item?: typeof calc) => item
    ? <SandboxSummary data={item.data.result} title={item.data.title} start={Date.parse(item.data.ts ?? '') || item.receivedAt} frozen={trace.stopped || (trace.historical ? item.receivedAt : 0)} />
    : <span className="subtle">等待该审批单的确定性计算证据</span>
  const detailButton = (className: string) => <button className={'gate-detail-button ' + className} onClick={() => open('ticket')} aria-haspopup="dialog">
    查看并审批{approvals.length > 1 ? ' · ' + approvals.length + ' 张待审批' : ''}
  </button>

  return <>
    <section className={'decision-gate gate-' + kind} data-boot aria-labelledby="gate-title">
      <div className="gate-decoration" data-flip-id="gate-decoration" aria-hidden="true" />
      <div ref={sweep} className="gate-sweep" aria-hidden="true" />
      <div className="gate-context">
        <header className="gate-heading">
          {kind === 'blocked' ? <ShieldAlert size={18} /> : kind === 'recovered' ? <CheckCircle2 size={18} /> : <Fingerprint size={18} />}
          <h2 id="gate-title" tabIndex={-1}>{title}</h2>
          {kind === 'pending' && visibleTicket && <Tag tone={visibleTicket.risk_level.startsWith('L3') || visibleTicket.risk_level === 'BLOCKED' ? 'red' : 'amber'}>{visibleTicket.risk_level}</Tag>}
          {kind === 'blocked' && safety && <Tag tone="red">{safety.rule_id}</Tag>}
          {kind === 'recovered' && result && <Tag tone="green"><BreakableCode value={result.root_cause_service} /></Tag>}
          {trace.historical && <Tag tone="blue">只读回放</Tag>}
          {kind === 'pending' && visibleTicket && detailButton('gate-detail-mobile')}
        </header>
        {kind === 'pending' && visibleTicket ? <>
          <p className="gate-line"><BreakableCode value={visibleTicket.service_id} /> <span aria-hidden="true">·</span> <BreakableCode value={visibleTicket.action_type} />
            <span className="gate-rollback" title={rollback}> · {rollback ? '回滚 · ' + (rollbackSummary.length > 18 ? rollbackSummary.slice(0, 18) + '…' : rollbackSummary) : '缺少回滚预案'}</span></p>
          <div className="gate-line gate-evidence">{evidence(calc)}</div>
        </> : kind === 'blocked' && safety ? <>
          <p className="gate-line" title={safety.reason}>{safety.source && <><BreakableCode value={safety.source} /> · </>}{safety.reason}</p>
          <p className="gate-line guard-confirm"><ShieldCheck size={13} />{guard}{guardedResult || safety.rule_id === 'SEC-001' ? ' · 零写操作执行' : ''}</p>
        </> : kind === 'recovered' && result ? <Deltas before={result.before} after={result.after ?? outcome?.health_after} mttr={result.mttr_sec} />
          : kind === 'outcome' ? <p className="gate-line">{outcomeText}{outcome?.status === 'REJECTED' && ' · 故障仍待处置'}</p>
            : calc ? <div className="gate-line gate-evidence">{evidence(calc)}</div>
              : <p className="subtle">{kind === 'tracing' ? '等待确定性计算证据。' : kind === 'stopped' ? '已保留收到的证据。' : '分析启动后，取证与处置建议将在此显示。'}</p>}
      </div>
      <div className="gate-actions">
        {kind === 'pending' && visibleTicket && <>
          <div className="gate-quick">{actions}</div>
          {detailButton('gate-detail-wide')}
        </>}
        {kind === 'blocked' && <><button onClick={() => open('gate')} aria-haspopup="dialog">查看拦截证据</button><button onClick={audit} aria-haspopup="dialog">查看安全审计</button></>}
        {kind === 'recovered' && <button onClick={() => open('gate')} aria-haspopup="dialog">查看事故复盘</button>}
        {kind !== 'pending' && kind !== 'blocked' && kind !== 'recovered' && calc && <button onClick={() => open('gate')} aria-haspopup="dialog">查看闸门证据</button>}
        {kind !== 'pending' && approvals.some((item) => !safety || item.incident_id !== (safety.incident_id ?? trace.id)) &&
          <button onClick={() => {
            const next = approvals.find((item) => !safety || item.incident_id !== (safety.incident_id ?? trace.id))
            if (next) { pick(next.approval_id); open('ticket') }
          }} aria-haspopup="dialog">现场审批工单 · {approvals.length}</button>}
      </div>
    </section>
    {inspection && <Dialog title={ticketDialog ? '查看并审批' : kind === 'recovered' ? '事故复盘' : kind === 'blocked' ? '安全拦截证据' : '闸门证据'}
      close={close} fallback="#gate-title" footer={ticketDialog ? actions : kind === 'recovered' && !trace.historical ? <button className="primary"
        disabled={Boolean(injectionReason(room))} onClick={() => { close(); void room.inject('S6_REPEAT_POSTMORTEM', true) }}>立即演练 S6 知识飞轮复现</button> : undefined}>
      {ticketDialog ? <>
        {approvals.length > 1 && <label className="field">待审批工单<select value={visibleTicket.approval_id} disabled={busy} onChange={(event) => pick(event.target.value)}>
          {approvals.filter((item) => !safety || item.incident_id !== (safety.incident_id ?? trace.id)).map((item) =>
            <option key={item.approval_id} value={item.approval_id}>{item.service_id} · {item.approval_id}</option>)}
        </select></label>}
        <dl className="fact-grid">
          <dt>风险</dt><dd><Tag tone={visibleTicket.risk_level.startsWith('L3') || visibleTicket.risk_level === 'BLOCKED' ? 'red' : 'amber'}>{visibleTicket.risk_level}</Tag></dd>
          <dt>目标服务</dt><dd><BreakableCode value={visibleTicket.service_id} /></dd>
          <dt>受控动作</dt><dd><BreakableCode value={visibleTicket.action_type} /></dd>
          <dt>工单 / 事故</dt><dd><BreakableCode value={visibleTicket.approval_id} /> · <BreakableCode value={visibleTicket.incident_id ?? '—'} /></dd>
          <dt>创建时间</dt><dd>{visibleTicket.created_at ? visibleTicket.created_at.slice(0, 10) + ' · ' + utc(visibleTicket.created_at) + ' UTC' : '—'}</dd>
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
        <p className="guard-confirm"><ShieldCheck size={17} />{guard} {guardedResult?.type === 'mcp_result' && guardedResult.data.summary}</p>
        {securityExcerpt(safety, trace.events) && <pre className="poisoned">{securityExcerpt(safety, trace.events)}</pre>}
      </> : kind === 'recovered' && result ? <>
        <p><BreakableCode value={result.incident_id} /> · <BreakableCode value={result.root_cause_service} /></p>
        {outcome?.health_after && <p>探针成功率 <code>{number(outcome.health_after.probe_success_rate * 100)}%</code></p>}
        <Deltas before={result.before} after={result.after ?? outcome?.health_after} mttr={result.mttr_sec} />
        {final ? <Markdown content={final} /> : <p>暂无复盘正文。</p>}
      </> : <>
        {outcomeText && <p>{outcomeText}</p>}
        {inspection === 'ticket' && !outcomeText && <p role="status">工单已处理、过期或移除。</p>}
        {calc && <><h3>{calc.data.title}</h3><Sandbox data={calc.data.result} start={Date.parse(calc.data.ts ?? '') || calc.receivedAt} frozen={trace.stopped} /></>}
      </>}
    </Dialog>}
    {(kind === 'outcome' || kind === 'recovered' || kind === 'blocked') && <span className="sr-only" role="status">{title}</span>}
  </>
}
