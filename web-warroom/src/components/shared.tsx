import { BookOpen, Check, ChevronDown, History, Radio } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { Hit, Kpis, Metric } from '../services/contract.ts'
import { asRecord, asText } from '../services/sse.ts'

export const utc = (input: string | number) => {
  const date = new Date(input)
  return Number.isNaN(date.getTime()) ? '—' : date.toISOString().slice(11, 19)
}
export const clamp = (value: number) => Math.max(0, Math.min(1, value))
export const number = (value?: number | null, digits = 0) => value == null || !Number.isFinite(value) ? '—' : value.toFixed(digits)
export const percent = (value?: number | null, digits = 1) => value == null || !Number.isFinite(value) ? '—' : number(value * 100, digits) + '%'
export const duration = (sec: number) => {
  const total = Math.max(0, Math.floor(sec))
  const minutes = Math.floor(total / 60)
  return String(minutes).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0')
}
export const metricValue = (metric: Metric, value: number | undefined, unit?: string) => {
  if (value == null) return '—'
  if (metric === 'error_rate') return percent(value, 2)
  const label = unit === 'conns' ? '连接' : (unit ?? '')
  return number(value, Number.isInteger(value) ? 0 : 1) + (label ? (label === '%' ? '' : ' ') + label : '')
}

export function BreakableCode({ value }: { value: string }) {
  const parts = value.split(/(?<=[_./-])|(?<=[a-z\d])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g)
  if (parts.length > 1 && parts.at(-1)?.length === 1) parts[parts.length - 2] += parts.pop()
  return <code className="breakable-code">{parts.map((part, index) => <span key={index}>{index > 0 && <wbr />}{part}</span>)}</code>
}

export function Tag({ children, tone = 'muted' }: { children: ReactNode; tone?: string }) {
  return <span className={'tag tone-' + tone}>{children}</span>
}

export function PanelTitle({ icon, title, label, trailing }: { icon: ReactNode; title: string; label: string; trailing?: ReactNode }) {
  return <header className="panel-title"><div className="panel-icon">{icon}</div><div className="panel-label"><h2>{title}</h2><span>{label}</span></div>{trailing && <div className="panel-trailing">{trailing}</div>}</header>
}

export function RawJson({ value, label = '原始 JSON' }: { value: unknown; label?: string }) {
  const [open, setOpen] = useState(false)
  const json = useMemo(() => {
    if (!open) return null
    try { return JSON.stringify(value, null, 2) ?? '—' } catch { return '无法显示原始数据' }
  }, [open, value])
  return <details className="raw-json" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{label}<ChevronDown size={13} /></summary>{open && <pre>{json}</pre>}
  </details>
}

export function Empty({ children, icon = <Radio size={20} /> }: { children: ReactNode; icon?: ReactNode }) {
  return <div className="empty"><div className="empty-icon">{icon}</div><div>{children}</div></div>
}

export function HitCard({ hit, open }: { hit: Hit; open?: () => void }) {
  const docId = asText(hit.doc_id)
  const reused = hit.source === 'postmortem' || docId.startsWith('PM-')
  const services = Array.isArray(hit.service_scope) ? hit.service_scope.filter((item) => typeof item === 'string').join(' · ') : ''
  return <div className={'hit-card' + (reused ? ' reused' : '')}>
    <div className="hit-meta"><Tag tone={reused ? 'gold' : 'blue'}>{reused ? <History size={12} /> : <BookOpen size={12} />}{reused ? 'Postmortem 复盘回流' : 'Runbook'}</Tag><BreakableCode value={docId} /></div>
    {open ? <button className="text-button hit-title" onClick={open}>{asText(hit.title, docId)}</button> : <strong className="hit-title">{asText(hit.title, docId)}</strong>}
    <div className="score"><span style={{ width: percent(clamp(hit.score)) }} /><code>{percent(hit.score, 0)}</code></div>
    <p>{asText(hit.snippet)}</p>
    {asText(hit.domain) && <small className="mono subtle">{asText(hit.domain)} {services}</small>}
  </div>
}

export function Deltas({ before, after, mttr }: { before?: Kpis | null; after?: Kpis | null; mttr: number }) {
  const startKpis = asRecord(before)
  const endKpis = asRecord(after)
  const metric = (record: Record<string, unknown>, key: keyof Kpis) => typeof record[key] === 'number' ? record[key] : undefined
  const values = [
    { name: '错误率', start: percent(metric(startKpis, 'error_rate'), 2), end: percent(metric(endKpis, 'error_rate'), 2) },
    { name: 'P99 延迟', start: metricValue('p99_latency_ms', metric(startKpis, 'p99_latency_ms'), 'ms'), end: metricValue('p99_latency_ms', metric(endKpis, 'p99_latency_ms'), 'ms') },
    { name: '内存 MB', start: number(metric(startKpis, 'memory_mb')), end: number(metric(endKpis, 'memory_mb')) },
  ]
  return <div className="delta-strip">
    {values.map(({ name, start, end }) => <div key={name}><small>{name}</small><code>{start} <span>→</span> <b>{end}</b></code></div>)}
    <div><small>MTTR</small><code><b>{number(mttr)}s</b> <Check size={12} /></code></div>
  </div>
}

function inline(text: string) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((token, index) => {
    if (token.startsWith('`') && token.endsWith('`')) return <BreakableCode key={index} value={token.slice(1, -1)} />
    if (token.startsWith('**') && token.endsWith('**')) return <strong key={index}>{token.slice(2, -2)}</strong>
    return token
  })
}

export const Markdown = memo(function Markdown({ content }: { content: string }) {
  const { meta, body } = splitFrontmatter(asText(content))
  const elements: ReactNode[] = []
  let items: string[] = []
  let fence: { marker: string; lines: string[] } | null = null
  function flushList() {
    if (!items.length) return
    elements.push(<ul key={elements.length}>{items.map((item, i) => <li key={i}>{inline(item)}</li>)}</ul>)
    items = []
  }
  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      if (/^ {0,3}\x60{3,}\s*$/.test(line) && line.trim().length >= fence.marker.length) {
        elements.push(<pre key={elements.length}><code>{fence.lines.join('\n')}</code></pre>)
        fence = null
      } else fence.lines.push(line)
      continue
    }
    const opening = line.match(/^ {0,3}(\x60{3,})[^\x60]*$/)
    if (opening) {
      flushList()
      fence = { marker: opening[1], lines: [] }
    } else if (/^[-*] /.test(line)) items.push(line.slice(2))
    else {
      flushList()
      if (/^# /.test(line)) elements.push(<h3 key={elements.length}>{inline(line.slice(2))}</h3>)
      else if (/^#{2,6} /.test(line)) elements.push(<h4 key={elements.length}>{inline(line.replace(/^#+ /, ''))}</h4>)
      else if (line.trim()) elements.push(<p key={elements.length}>{inline(line)}</p>)
    }
  }
  flushList()
  if (fence) elements.push(<pre key={elements.length}><code>{fence.lines.join('\n')}</code></pre>)
  return <div className="markdown">
    {meta.length > 0 && <div className="md-meta">{meta.map(([name, value]) => <Tag key={name} tone="blue">{name} · {value}</Tag>)}</div>}
    {elements}
  </div>
})

function splitFrontmatter(content: string): { meta: [string, string][]; body: string } {
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { meta: [], body: content }
  const meta = match[1].split(/\r?\n/).flatMap((line): [string, string][] => {
    const colon = line.indexOf(':')
    return colon > 0 ? [[line.slice(0, colon), line.slice(colon + 1).trim()]] : []
  })
  return { meta, body: content.slice(match[0].length) }
}
