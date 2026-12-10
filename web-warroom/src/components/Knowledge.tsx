import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, Database, FileText, Search, X } from 'lucide-react'
import type { Hit, KBDocument, Postmortem, SearchResult, Warroom } from '../services/contract.ts'
import { useDialog } from './Controls.tsx'
import { copyText, downloadJson, downloadMarkdown, Empty, HitCard, Markdown, Tag } from './shared.tsx'

const domains = ['bad-release', 'latency-db', 'oom-triage', 'cache-avalanche', 'security-guard']
const presets = [
  { label: '502 坏发布', domain: 'bad-release' },
  { label: '慢 SQL 级联', domain: 'latency-db' },
  { label: 'OOM 内存泄漏', domain: 'oom-triage' },
  { label: 'Prompt Injection 安全', domain: 'security-guard' },
]
const defaultQuery = '502'
type Tab = 'reports' | 'search'

function PostmortemView({ report }: { report: Postmortem }) {
  const [status, setStatus] = useState('')
  return <article className="report-view">
    <div className="reader-actions">
      <button onClick={() => { downloadMarkdown(report.filename || report.doc_id + '.md', report.markdown_content); setStatus('已生成 Markdown 下载。') }}>导出 .md</button>
      <button onClick={() => {
        void copyText(report.markdown_content).then(() => setStatus('Markdown 已复制。'), () => setStatus('复制失败，可导出 .md。'))
      }}>复制 Markdown</button>
      <span role="status" className="subtle">{status}</span>
    </div>
    <Markdown content={report.markdown_content} />
  </article>
}

type Reader = Pick<Hit, 'doc_id' | 'title' | 'source' | 'matched_section'>

export function Knowledge({ items, transport, close, initialId = '' }: { items: Postmortem[]; transport: Warroom; close: () => void; initialId?: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [tab, setTab] = useState<Tab>('reports')
  const [selected, setSelected] = useState(initialId)
  const [query, setQuery] = useState('')
  const [domain, setDomain] = useState('')
  const [prefer, setPrefer] = useState(false)
  const [result, setResult] = useState<SearchResult | null>(null)
  const [failure, setFailure] = useState('')
  const [reader, setReader] = useState<Reader | null>(() => initialId && !items.some((item) => item.doc_id === initialId)
    ? { doc_id: initialId, title: initialId, source: 'postmortem' } : null)
  const [loaded, setLoaded] = useState<KBDocument | null>(null)
  const [readerError, setReaderError] = useState('')
  const readerTop = useRef<HTMLButtonElement>(null)
  const exportRequest = useRef<AbortController | null>(null)
  const [exportBusy, setExportBusy] = useState(false)
  const [exportFeedback, setExportFeedback] = useState<{ text: string; error?: boolean }>()
  const document = items.find((item) => item.doc_id === selected) ?? items[0]
  const count = items.length

  const dismiss = useDialog(dialog, closeButton)
  const requestClose = () => dismiss(close)

  useEffect(() => () => { exportRequest.current?.abort() }, [])

  async function exportBundle() {
    if (exportRequest.current) return
    const controller = new AbortController()
    exportRequest.current = controller
    setExportBusy(true)
    setExportFeedback(undefined)
    try {
      const bundle = await transport.kbExport(controller.signal)
      if (controller.signal.aborted) return
      downloadJson('nightwatch-kb-export.json', bundle)
      setExportFeedback({ text: '已生成同步包 · ' + bundle.postmortems.length + ' 篇复盘。' })
    } catch (error) {
      if (!controller.signal.aborted) setExportFeedback({ text: '同步包导出失败 · ' + (error instanceof Error ? error.message : String(error)), error: true })
    } finally {
      exportRequest.current = null
      if (!controller.signal.aborted) setExportBusy(false)
    }
  }

  useEffect(() => {
    if (!reader) return
    const controller = new AbortController()
    void transport.kbDoc(reader.doc_id, controller.signal).then((doc) => {
      if (!controller.signal.aborted) setLoaded(doc)
    }, (error: unknown) => {
      if (!controller.signal.aborted) setReaderError(error instanceof Error ? error.message : String(error))
    })
    readerTop.current?.focus()
    return () => controller.abort()
  }, [reader, transport])

  function showReader(hit: Reader | null) {
    setReader(hit)
    setLoaded(null)
    setReaderError('')
  }

  function openHit(hit: Hit) {
    if (hit.source === 'postmortem' || hit.doc_id.startsWith('PM-')) {
      setSelected(hit.doc_id)
      setTab('reports')
      if (items.some((item) => item.doc_id === hit.doc_id)) { showReader(null); return }
    }
    showReader(hit)
  }

  useEffect(() => {
    if (tab !== 'search' || reader) return
    const abort = new AbortController()
    const q = query.trim() || (domain ? '' : defaultQuery)
    const timer = window.setTimeout(() => {
      void transport.search({ q, domain: domain || undefined, top_k: 10, prefer_postmortem: prefer }, abort.signal)
        .then((data) => { if (!abort.signal.aborted) { setResult(data); setFailure('') } })
        .catch((error: unknown) => { if (!abort.signal.aborted) setFailure(error instanceof Error ? error.message : String(error)) })
    }, query.trim() ? 270 : 0)
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [tab, query, domain, prefer, transport, count, reader])

  return <dialog ref={dialog} className="dialog knowledge-drawer" aria-labelledby="drawer-title"
    onKeyDown={(event) => { if (event.key === 'Escape' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault() }}
    onCancel={(event) => { event.preventDefault(); requestClose() }}
    onClick={(event) => { if (event.target === event.currentTarget) requestClose() }}>
    <div className="drawer-shell">
      <header className="drawer-header">
        <div className="drawer-icon"><Database size={25} /></div><div> <h2 id="drawer-title">知识飞轮库</h2></div>
        <button ref={closeButton} type="button" className="icon-button" onClick={requestClose} aria-label="关闭知识飞轮库"><X size={20} /></button>
      </header>
      <div className="drawer-tabs" role="group" aria-label="知识库视图">
        <button aria-pressed={tab === 'reports'} onClick={() => { showReader(null); setTab('reports') }}><FileText size={16} /> 沉淀复盘 <span className="mono">{items.length}</span></button>
        <button aria-pressed={tab === 'search'} onClick={() => { showReader(null); setTab('search') }}><Search size={16} /> 知识库检索</button>
      </div>
      <div className="drawer-content">
        {reader ? <>
          <button className="reader-back" ref={readerTop} onClick={() => { showReader(null); setTab('search') }}><ArrowLeft size={15} />返回检索结果</button>
          {readerError ? <p className="inline-error" role="alert">文档读取失败 · {readerError}</p>
            : loaded ? loaded.source === 'postmortem' ? <PostmortemView key={loaded.doc_id} report={loaded} />
              : <article className="report-view" aria-label={loaded.title}><Markdown content={loaded.markdown_content} matchedSection={reader.matched_section} /></article>
              : <p role="status">正在读取 {reader.doc_id}…</p>}
        </> : tab === 'reports' ? <>
          <div className="reader-actions">
            <button type="button" aria-disabled={exportBusy} onClick={() => void exportBundle()}>导出复盘同步包 (.json)</button>
            <span role={exportFeedback?.error ? 'alert' : 'status'} className={exportFeedback?.error ? 'inline-error' : 'subtle'}>
              {exportBusy ? '正在生成同步包…' : exportFeedback?.text}
            </span>
          </div>
          {items.length ? <>
            <div className="report-list">{items.map((item) => <button key={item.doc_id} aria-pressed={item.doc_id === document?.doc_id} onClick={() => setSelected(item.doc_id)}><div><Tag tone="gold">{item.doc_id}</Tag><span className="mono">{item.updated_at.slice(0, 10)}</span></div><strong>{item.title}</strong><small>{item.filename} · {item.domain}</small></button>)}</div>
            {document && <PostmortemView key={document.doc_id} report={document} />}
          </> : <Empty icon={<BookOpen size={22} />}>完成一次自愈与健康验收后，复盘会出现在这里。</Empty>}
        </> : <>
          <div className="kb-controls"><label className="query-input"><Search size={18} /><input type="search" aria-label="知识库查询" placeholder={domain ? '在当前故障域搜索关键词…' : `搜索关键词（默认 ${defaultQuery}）`} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            <select aria-label="故障域" value={domain} onChange={(event) => setDomain(event.target.value)}><option value="">全部故障域</option>{domains.map((item) => <option key={item}>{item}</option>)}</select>
            <div className="kb-presets" role="group" aria-label="预设检索">
              {presets.map((preset) => <button type="button" key={preset.domain} aria-pressed={domain === preset.domain && !query.trim()}
                onClick={() => { setQuery(''); setDomain(preset.domain) }}>{preset.label}</button>)}
            </div>
            <label className="prefer"><input type="checkbox" checked={prefer} onChange={(event) => setPrefer(event.target.checked)} />优先检索回流复盘</label></div>
          {failure ? <p className="inline-error" role="alert">检索失败 · {failure}</p> : result ? <>
            <div className="kb-stats"><Tag tone="blue">文档 {result.stats.total_docs}</Tag><Tag>Runbooks {result.stats.runbooks}</Tag><Tag tone="green">Postmortems {result.stats.postmortems}</Tag></div>
            {result.hits.length ? <div className="kb-hits">{result.hits.map((hit) => <HitCard key={hit.doc_id} hit={hit} open={() => openHit(hit)} />)}</div> : <Empty icon={<Search size={22} />}>没有匹配文档。请调整查询词或故障域。</Empty>}
          </> : <Empty icon={<Search size={22} />}>正在检索知识库…</Empty>}
        </>}
      </div>
    </div>
  </dialog>
}
