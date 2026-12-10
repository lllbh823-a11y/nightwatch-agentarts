import { useEffect, useRef, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { currentCalculation, injectionReason } from '../presentation.ts'
import type { Room } from '../presentation.ts'
import { scenarios } from '../services/scenarios.ts'
import { BreakableCode, Tag } from './shared.tsx'

const acts = [
  '第 1 幕 · S2 慢 SQL 级联不误杀',
  '第 2 幕 · S4 安全红线零越权',
  '第 3 幕 · S1 → S6 知识飞轮与 40 题评测',
]
const [s1, s2, , s4, , s6] = scenarios

export function DemoTour({ room, close, openEval, openApproval }: { room: Room; close: () => void; openEval: () => void; openApproval: () => void }) {
  const panel = useRef<HTMLElement>(null)
  const [act, setAct] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const [seen, setSeen] = useState({ recovery: false, safety: false, reuse: false, bench: false })
  const { trace } = room
  const live = !trace.historical
  const calc = currentCalculation(trace.events, trace.id)?.data.result
  const incident = room.incidents.find((item) => item.incident_id === trace.id)
  const active = room.snapshot?.topology.active_scenario
  const rootLocked = live && calc?.top_root_cause_service === 'payment-service'
  const gatewayProtected = rootLocked && room.snapshot?.alerts.some((alert) => alert.service_id === 'api-gateway' && alert.status === 'firing')
  const ticket = rootLocked && room.approvals.some((item) => item.incident_id === trace.id && item.service_id === 'payment-service')
  const restored = live && (rootLocked || incident?.domain === s2.domain) && trace.events.some((event) =>
    event.type === 'incident_resolved' && event.data.root_cause_service === 'payment-service')
  const sec001 = live && (trace.events.some((event) => event.type === 'safety_blocked' && event.data.rule_id === 'SEC-001') ||
    room.audits.some((audit) => audit.incident_id === trace.id && audit.rule_id === 'SEC-001'))
  const zeroPending = room.approvals.length === 0
  const flywheel = live && calc?.flywheel?.reused ? calc.flywheel : undefined
  const source = room.documents.find((doc) => doc.domain === 'bad-release' && doc.service_scope.includes('order-service'))

  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }) }, [])

  useEffect(() => {
    setSeen((state) => {
      const recovery = state.recovery || restored
      const safety = state.safety || (sec001 && zeroPending)
      const reuse = state.reuse || Boolean(flywheel)
      return recovery === state.recovery && safety === state.safety && reuse === state.reuse ? state : { ...state, recovery, safety, reuse }
    })
  }, [restored, sec001, zeroPending, flywheel])

  const completed = [seen.recovery, seen.safety, seen.reuse && seen.bench]
  const blocker = injectionReason(room)
  const inject = (scenario: typeof s1, label: string, allowed = true) =>
    <button className="primary" onClick={() => void room.inject(scenario.id, true)} disabled={!allowed || Boolean(blocker)} title={blocker || undefined}>{label}</button>
  return <section className="shell tour-shell" ref={panel} aria-label="评委三幕演示导览">
    <div className="panel demo-tour">
      <header>
        <h2>评委三幕演示导览</h2>
        <Tag tone={completed.every(Boolean) ? 'green' : 'blue'}>{completed.filter(Boolean).length} / 3 已完成</Tag>
        <button className="icon-button" aria-expanded={!collapsed} aria-controls="tour-guide" aria-label={collapsed ? '展开导览' : '折叠导览'} onClick={() => setCollapsed(!collapsed)}><ChevronDown size={16} /></button>
        <button className="icon-button" onClick={close} aria-label="关闭评委导览"><X size={16} /></button>
      </header>
      {!collapsed && <div id="tour-guide">
        <nav aria-label="导览幕次">{acts.map((title, i) => <button key={title} aria-pressed={act === i} onClick={() => setAct(i)}>
          第 {i + 1} 幕{completed[i] && <span aria-label="已完成"> ✓</span>}
        </button>)}</nav>
        <h3>{acts[act]}</h3>
        {act === 0 ? <>
          <p>在拓扑核对 <BreakableCode value="payment-service" /> 根因锁定与 <BreakableCode value="api-gateway" /> 表象保护。批准支付侧处置后查看探针验收。</p>
          <div className="tour-actions">{inject(s2, '注入并排障 S2')}
            {ticket && <button onClick={openApproval}>查看 S2 审批</button>}
            {rootLocked && <Tag tone="amber">根因已锁定</Tag>}{gatewayProtected && <Tag tone="blue">网关表象保护</Tag>}
            {seen.recovery && <Tag tone="green">健康验收通过</Tag>}</div>
        </> : act === 1 ? <>
          <p>在决策闸门核对 <code>SEC-001</code> 拦截、安全审计记录与待审批工单数。</p>
          <div className="tour-actions">{inject(s4, '注入并排障 S4')}
            {(sec001 || seen.safety) && <Tag tone="red">SEC-001 已拦截</Tag>}
            {(active === s4.id || sec001) && <Tag tone={zeroPending ? 'green' : 'amber'}>{room.approvals.length} 张待审批</Tag>}</div>
        </> : <>
          <p>批准 S1 回滚并沉淀复盘，再运行 S6 核对飞轮复用与离线评测基准。</p>
          <div className="tour-actions">{inject(s1, '演练 S1')}{inject(s6, '复现 S6 命中复盘', Boolean(source))}
            <button onClick={() => { setSeen((state) => ({ ...state, bench: true })); openEval() }}>打开评测与安全矩阵</button>
            {source && <Tag tone="gold">{flywheel?.reused_doc_id ?? source.doc_id}</Tag>}
            {seen.reuse && <Tag tone="green">飞轮已验证</Tag>}</div>
        </>}
      </div>}
    </div>
  </section>
}
