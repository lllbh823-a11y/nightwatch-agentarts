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
  const Card = open ? 'button' : 'div'
  return <Card className={'hit-card' + (reused ? ' reused' : '')} onClick={open} type={open ? 'button' : undefined}
    aria-label={open ? docId + ' · ' + asText(hit.title, docId) : undefined}>
    <span className="hit-meta"><Tag tone={reused ? 'gold' : 'blue'}>{reused ? <History size={12} /> : <BookOpen size={12} />}{reused ? 'Postmortem 复盘回流' : 'Runbook'}</Tag><BreakableCode value={docId} /></span>
    <strong className="hit-title">{asText(hit.title, docId)}</strong>
    <span className="score"><span style={{ width: percent(clamp(hit.score)) }} /><code>{percent(hit.score, 0)}</code></span>
    <span className="hit-snippet">{asText(hit.snippet)}</span>
    {asText(hit.domain) && <small className="mono subtle">{asText(hit.domain)} {services}</small>}
  </Card>
}

export function Deltas({ before, after, mttr }: { before?: Kpis | null; after?: Kpis | null; mttr: number }) {
  const startKpis = asRecord(before)
  const endKpis = asRecord(after)
  const metric = (record: Record<string, unknown>, key: keyof Kpis) => typeof record[key] === 'number' ? record[key] : undefined
  const values = [
    ['error_rate', '错误率', (value?: number) => percent(value, 2)],
    ['p99_latency_ms', 'P99 延迟', (value?: number) => metricValue('p99_latency_ms', value, 'ms')],
    ['memory_mb', '内存 MB', number],
  ] as const
  return <div className="delta-strip">
    {values.map(([key, name, format]) => {
      const start = metric(startKpis, key)
      const end = metric(endKpis, key)
      const reduction = key !== 'memory_mb' && start != null && end != null && start > end && end >= 0 ? (start - end) / start : 0
      return <div key={key}><small>{name}{reduction > 0 && <span className="delta-reduction mono" title="相对恢复前的降幅">−{percent(reduction, reduction >= .01 ? 0 : 2)}</span>}</small>
        <code>{format(start)} <span>→</span> <b>{format(end)}</b></code></div>
    })}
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

export const Markdown = memo(function Markdown({ content, matchedSection }: { content: string; matchedSection?: string }) {
  const { meta, body } = splitFrontmatter(asText(content))
  const elements: ReactNode[] = []
  const lines = body.split(/\r?\n/)
  const listItem = /^ {0,3}(\d+[.)]|[-*+])\s+(.*)$/
  const cells = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'))
  for (let cursor = 0; cursor < lines.length;) {
    const line = lines[cursor++]
    const key = elements.length
    const opening = line.match(/^ {0,3}(\x60{3,})[^\x60]*$/)
    if (opening) {
      const code: string[] = []
      while (cursor < lines.length) {
        const row = lines[cursor++]
        if (/^ {0,3}\x60{3,}\s*$/.test(row) && row.trim().length >= opening[1].length) break
        code.push(row)
      }
      elements.push(<pre key={key}><code>{code.join('\n')}</code></pre>)
      continue
    }
    const item = line.match(listItem)
    if (item) {
      const ordered = /^\d/.test(item[1])
      const TagName = ordered ? 'ol' : 'ul'
      const items = [item[2]]
      for (let next = lines[cursor]?.match(listItem); next && /^\d/.test(next[1]) === ordered; next = lines[++cursor]?.match(listItem)) items.push(next[2])
      elements.push(<TagName key={key} start={ordered ? parseInt(item[1], 10) : undefined}>{items.map((text, i) => <li key={i}>{inline(text)}</li>)}</TagName>)
      continue
    }
    const delimiter = lines[cursor]
    if (line.includes('|') && delimiter?.includes('|') && cells(delimiter).every((cell) => /^:?-{3,}:?$/.test(cell))) {
      const headers = cells(line)
      const rows: string[][] = []
      cursor++
      while (lines[cursor]?.includes('|') && !/^\s*[#>`]/.test(lines[cursor])) rows.push(cells(lines[cursor++]))
      elements.push(<div key={key} className="md-table"><table><thead><tr>{headers.map((cell, i) => <th key={i} scope="col">{inline(cell)}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{headers.map((_, j) => <td key={j}>{inline(row[j] ?? '')}</td>)}</tr>)}</tbody></table></div>)
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      const stripQuote = (text: string) => text.replace(/^ {0,3}>\s?/, '')
      const quote = [stripQuote(line)]
      while (/^ {0,3}>/.test(lines[cursor] ?? '')) quote.push(stripQuote(lines[cursor++]))
      elements.push(<blockquote key={key}>{quote.map((text, i) => <p key={i}>{inline(text)}</p>)}</blockquote>)
    } else if (/^# /.test(line)) elements.push(<h3 key={key}>{inline(line.slice(2))}</h3>)
    else if (/^#{2,6} /.test(line)) {
      const heading = line.replace(/^#+ /, '').trim()
      elements.push(<h4 key={key} className={heading === matchedSection ? 'md-matched' : undefined}>{inline(heading)}
        {heading === matchedSection && <Tag tone="blue">检索命中</Tag>}</h4>)
    } else if (line.trim()) elements.push(<p key={key}>{inline(line)}</p>)
  }
  return <div className="markdown">
    {meta.length > 0 && <div className="md-meta">{meta.map(([name, value]) => <Tag key={name} tone="blue">{name} · {value}</Tag>)}</div>}
    {elements}
  </div>
})

function downloadFile(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename.replace(/[^\p{L}\p{N}._-]/gu, '_')
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const downloadMarkdown = (filename: string, content: string) => downloadFile(filename, content, 'text/markdown;charset=utf-8')
export const downloadJson = (filename: string, content: unknown) => downloadFile(filename, JSON.stringify(content, null, 2) + '\n', 'application/json;charset=utf-8')

export async function copyText(text: string) {
  try {
    if (navigator.clipboard) { await navigator.clipboard.writeText(text); return }
  } catch { /* HTTP demo deployments may need the legacy clipboard command. */ }
  const focused = document.activeElement
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.className = 'sr-only'
  const container = document.querySelector('dialog[open]') ?? document.body
  container.append(field)
  try {
    field.select()
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable')
  } finally {
    field.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

function splitFrontmatter(content: string): { meta: [string, string][]; body: string } {
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { meta: [], body: content }
  const meta = match[1].split(/\r?\n/).flatMap((line): [string, string][] => {
    const colon = line.indexOf(':')
    return colon > 0 ? [[line.slice(0, colon), line.slice(colon + 1).trim()]] : []
  })
  return { meta, body: content.slice(match[0].length) }
}
