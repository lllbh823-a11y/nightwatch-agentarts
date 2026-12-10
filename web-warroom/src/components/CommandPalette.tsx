import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { firingAlerts, injectionReason, launchReason } from '../presentation.ts'
import type { Room } from '../presentation.ts'
import { scenarios } from '../services/scenarios.ts'
import { Dialog } from './Controls.tsx'
import { assessmentTabs } from './EvalBenchModal.tsx'
import type { AssessmentTab } from './EvalBenchModal.tsx'
import { modes } from './Mission.tsx'
import { BreakableCode } from './shared.tsx'

type Command = { id: string; title: string; detail?: string; search?: string; disabled?: string; run: () => void }

export function CommandPalette({ room, close, choose, cancelAnalysis, changeTheme, digits, toggleDigits, open, openAssessment, tour, toggleTour }: {
  room: Room; close: () => void; choose: (id: string) => void; cancelAnalysis: () => void; changeTheme: () => void; digits: boolean; toggleDigits: () => void;
  open: (dialog: 'alerts' | 'audits' | 'reset' | 'inspector' | 'knowledge' | 'replay' | 'eval') => void
  openAssessment: (tab: AssessmentTab) => void
  tour: boolean; toggleTour: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const id = useId()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const blocked = injectionReason(room)
  const busy = room.action || room.analysisRunning ? '正在处理靶场操作' : ''
  const drill = scenarios.flatMap((item) => {
    const search = [item.id, item.title, item.alert, item.action, item.service, item.surface].join(' ')
    return [{ id: 'select-' + item.code, title: '选择 ' + item.code + ' · ' + item.title, detail: item.description, search, run: () => choose(item.id) },
      { id: 'inject-' + item.code, title: '注入 ' + item.code + ' · ' + item.title, detail: item.id, search, disabled: blocked, run: () => void room.inject(item.id) },
      { id: 'analyze-' + item.code, title: '注入并排障 ' + item.code + ' · ' + item.title, detail: item.id, search, disabled: blocked, run: () => void room.inject(item.id, true) }]
  })
  const operations: Command[] = [
    { id: 'launch', title: room.analysisRunning ? '停止流' : '启动自治排障', disabled: room.analysisRunning ? '' : launchReason(room), run: room.analysisRunning ? cancelAnalysis : () => void room.analyze() },
    { id: 'alerts', title: '活跃告警', detail: String(firingAlerts(room).length), run: () => open('alerts') },
    { id: 'audits', title: '安全审计', run: () => open('audits') },
    { id: 'replay', title: '事故回放', disabled: busy || (room.incidents.length || room.approvals.length && room.trace.id ? '' : '暂无事故记录'), run: () => open('replay') },
    { id: 'inspector', title: 'AgentArts 1+4 检查器', run: () => open('inspector') },
    { id: 'knowledge', title: '知识飞轮库', run: () => open('knowledge') },
    { id: 'eval', title: '评测基准与安全护栏', run: () => open('eval') },
    { id: 'eval-security', title: assessmentTabs.security, search: 'SEC-001 SEC-002 SEC-003 SEC-004 SEC-005 SEC-006 SEC-007 guardrail', run: () => openAssessment('security') },
    { id: 'eval-roi', title: assessmentTabs.value, search: 'ROI MTTR 人时 收益', run: () => openAssessment('value') },
    { id: 'tour', title: '评委三幕演示导览', detail: tour ? '关闭' : '开启', run: toggleTour },
    { id: 'theme', title: '切换日间投影 / 夜航', run: changeTheme },
    ...modes.map((mode) => ({ id: mode.id, title: '切换编排模式 · ' + mode.title, disabled: blocked, run: () => room.chooseMode(mode.id) })),
    { id: 'digits', title: '数字键选择场景 · ' + (digits ? '关闭' : '开启'), run: toggleDigits },
    { id: 'reset', title: '重置靶场…', disabled: busy, run: () => open('reset') },
  ]
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const results: Command[] = terms.length
    ? [...drill, ...operations].filter((row) => terms.every((term) => [row.title, row.detail, row.search].join(' ').toLowerCase().includes(term)))
    : [...drill.filter((row) => row.id.startsWith('select')), ...operations, ...drill.filter((row) => !row.id.startsWith('select'))]
  const active = results[Math.min(index, results.length - 1)]
  useLayoutEffect(() => {
    const row = list.current?.querySelector('[aria-selected="true"]')
    row?.scrollIntoView({ block: 'nearest' })
  }, [active?.id])
  function run(command?: Command) {
    if (!command || command.disabled) return
    close()
    command.run()
  }
  return <Dialog title="指令面板" close={close} initial={input} className="palette">
    <label className="palette-search"><Search size={18} /><input ref={input} role="combobox" aria-label="搜索指令"
      aria-controls={id} aria-expanded="true" aria-activedescendant={active ? id + '-' + active.id : undefined} aria-autocomplete="list"
      placeholder="搜索场景、指令或技术编号…" value={query} onChange={(event) => { setQuery(event.target.value); setIndex(0) }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (results.length) setIndex((Math.min(index, results.length - 1) + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
        }
        if (event.key === 'Enter') { event.preventDefault(); run(active) }
      }} /></label>
    <ul ref={list} id={id} role="listbox" aria-label="匹配指令" className="command-list">
      {results.map((row, position) => <li id={id + '-' + row.id} key={row.id} role="option" aria-selected={row.id === active?.id}
        aria-disabled={Boolean(row.disabled)} onPointerMove={() => setIndex(position)} onClick={() => run(row)}>
        <strong>{row.title}</strong>{(row.disabled || row.detail) && <small><BreakableCode value={row.disabled || row.detail || ''} /></small>}
      </li>)}
    </ul>
    {!results.length && <p className="palette-empty" role="status">没有匹配的指令。</p>}
  </Dialog>
}
