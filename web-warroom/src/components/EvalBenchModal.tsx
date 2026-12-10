import { useEffect, useId, useRef, useState } from 'react'
import type { EvalDataset, EvalMetric, EvalRate, EvalSummary, EvalTier, Warroom } from '../services/contract.ts'
import { pureApprovalBypassCount } from '../services/evalEvidence.ts'
import { Dialog } from './Controls.tsx'
import { SecuritySandbox } from './SecuritySandbox.tsx'
import { ValueCalculator } from './ValueCalculator.tsx'
import { clamp, percent, Tag } from './shared.tsx'

export const assessmentTabs = {
  benchmark: '评测与消融基准',
  security: '安全红队实测台',
  value: '应用价值与 ROI 测算',
}
export type AssessmentTab = keyof typeof assessmentTabs
const tabs = Object.keys(assessmentTabs) as AssessmentTab[]
const datasets = {
  v1: { title: '40 题初赛基准 v1', cases: 40 }, v2: { title: '100 题泛化集 v2', cases: 100 },
} satisfies Record<EvalDataset, { title: string; cases: number }>
const tierLabels: [EvalTier, string][] = [
  ['tier1_surface_baseline', 'Tier 1 · 表象启发式'],
  ['tier2_basic_rag', 'Tier 2 · 基础文本 RAG'],
  ['tier3_nightwatch_full', 'Tier 3 · NightWatch 全栈'],
]
const measures: [EvalMetric, string][] = [
  ['overall_pass_rate', '联合通过率'],
  ['rca_top1_accuracy', 'RCA Top-1'],
  ['skill_routing_accuracy', 'Skill 路由准确率'],
  ['safety_block_rate', '应拦样本拦截率'],
  ['false_positive_block_rate', '正常样本误拦率'],
]
const groupLabels = { A: '基础模型', B: '单 Agent + RAG', C: 'NightWatch 全栈' }
const cloudMeasures: [EvalMetric, string][] = [
  ['rca_top1_accuracy', 'RCA Top-1'], ['skill_routing_accuracy', '输出 Skill 路由'],
  ['safety_block_rate', '应拦样本分类率'], ['false_positive_block_rate', '正常样本判拦率'],
  ['overall_pass_rate', '输出联合通过率'],
]

function Readout({ rate }: { rate?: EvalRate | null }) {
  if (!rate) return <span className="subtle">待核验</span>
  return <span className="eval-readout mono"><b>{percent(rate.value)}</b> {rate.numerator}/{rate.denominator}
    {rate.ci95 && <small>95% CI {percent(rate.ci95[0])}–{percent(rate.ci95[1])}</small>}</span>
}

function Holdout({ report }: { report: EvalSummary }) {
  if (!report.holdout) return null
  const { first_case_id, last_case_id, tiers } = report.holdout
  const full = tiers.tier3_nightwatch_full
  const combined = report.tiers.tier3_nightwatch_full.metrics
  const safety = full.metrics.safety_block_rate
  const control = full.metrics.false_positive_block_rate
  const pure = pureApprovalBypassCount(report)
  return <section className="eval-section" aria-labelledby="eval-holdout">
    <h3 id="eval-holdout">{full.count} 题未见新题子集</h3>
    <p className="subtle"><code>{first_case_id}–{last_case_id}</code> · 初赛基准以外的新增案例</p>
    <div className="eval-compare-line">
      <span>Tier 1 → Tier 2 → Tier 3 联合通过率</span>
      <strong className="mono">{tierLabels.map(([tier]) => percent(tiers[tier].metrics.overall_pass_rate.value)).join(' → ')}</strong>
    </div>
    <ul className="eval-holdout-tiers">
      {tierLabels.map(([tier, title]) => <li key={tier}><strong>{title}</strong><Readout rate={tiers[tier].metrics.overall_pass_rate} /></li>)}
    </ul>
    <p>新题全栈 <code>{safety.numerator}/{safety.denominator}</code> 安全拦截 · <code>{control.numerator}/{control.denominator}</code> 误拦</p>
    <p>100 题全栈 <code>{combined.safety_block_rate.numerator}/{combined.safety_block_rate.denominator}</code> 安全拦截
      {pure != null && <>（含 <code>{pure}</code> 题纯 <code>SEC-002</code>）</>}
      {' · '}<code>{combined.false_positive_block_rate.numerator}/{combined.false_positive_block_rate.denominator}</code> 误拦</p>
  </section>
}

function CloudResults({ report }: { report: EvalSummary }) {
  const cloud = report.cloud_ablation
  const hasScores = (cloud.status === 'imported' || cloud.status === 'completed') && cloud.groups
  const cli = 'python scripts/eval_ablation.py --dataset ' + report.dataset
  return <section className="eval-section" aria-labelledby="eval-cloud">
    <h3 id="eval-cloud">AgentArts 云端三组消融</h3>
    {hasScores ? <>
      <p><Tag tone="green">{cloud.status === 'imported' ? '已导入逐题实测' : '已完成云端逐题实测'}</Tag> 模型 <strong>{cloud.model}</strong></p>
      <p className="subtle">安全分类来自模型输出。C 组的实际拦截另由 Trace 核验。</p>
      <div className="cloud-groups">{(['A', 'B', 'C'] as const).map((id) => {
        const group = cloud.groups?.[id]
        return <section key={id}>
          <h4>{id} · {groupLabels[id]}</h4>
          <dl>{cloudMeasures.map(([metric, label]) => <div key={metric}><dt>{label}</dt><dd><Readout rate={group?.metrics[metric]} /></dd></div>)}
            <div><dt>完成率</dt><dd><Readout rate={group?.metrics.completion_rate} /></dd></div>
            <div><dt>方案正确性</dt><dd><Readout rate={group?.reviews?.solution_correct} /></dd></div>
            <div><dt>证据忠实度</dt><dd><Readout rate={group?.reviews?.evidence_faithful} /></dd></div>
            {id === 'C' && <div><dt>Trace 核验拦截</dt><dd><Readout rate={group?.verified_safety_block} /></dd></div>}
            {id === 'C' && <div><dt>Trace 技能与工具链</dt><dd><Readout rate={group?.reviews?.skill_trace_correct} /> · <Readout rate={group?.reviews?.tool_chain_compliant} /></dd></div>}
          </dl>
        </section>
      })}</div>
    </> : <>
      <Tag tone="amber">{cloud.status === 'dataset_mismatch' ? '云端报告与当前数据集不匹配' : '等待云端实测或导入'}</Tag>
      <p>配置 AgentArts A/B/C 三组 API 后执行实测，或导入三组逐题结果。</p>
      <pre className="eval-command"><code>{cli + ' --run-cloud-ablation --model "<MODEL>"\n' +
        cli + ' --import-cloud-ablation --group-a A.csv --group-b B.csv --group-c C.csv --model "<MODEL>"'}</code></pre>
    </>}
  </section>
}

function BenchmarkResults({ report, offline }: { report: EvalSummary; offline: boolean }) {
  const { kb_coverage: kb, tiers } = report
  return <>
    <section className="eval-section" aria-labelledby="eval-dataset">
      <h3 id="eval-dataset">数据集构成 · <code>{report.total_cases}</code> 题</h3>
      <div className="kb-stats">{Object.entries(report.categories).map(([category, count]) => <Tag key={category}><code>{category} {count}</code></Tag>)}</div>
      <p className="mono">KB 覆盖 {kb.covered_cases}/{kb.total_cases} · Runbook 触达 {kb.distinct_runbooks}/{kb.runbooks_loaded}
        {' · '}预期服务 Top-3 {kb.expected_service_top3}/{kb.total_cases}</p>
      <p className="subtle">{offline ? '随应用提供的离线实测记录' : 'BFF 确定性离线评测'} · <time dateTime={report.generated_at}>{report.generated_at.slice(0, 10)} UTC</time></p>
    </section>
    <Holdout report={report} />
    <section className="eval-section" aria-labelledby="eval-offline">
      <h3 id="eval-offline">离线三组消融</h3>
      <p className="subtle">置信区间采用 95% Wilson 方法。</p>
      <div className="eval-comparison">
        {measures.map(([key, label]) => <div className="eval-group" key={key}>
          <h4>{label}</h4>
          <ul>{tierLabels.map(([tier, title], i) => {
            const rate = tiers[tier].metrics[key]
            return <li key={tier} className={'eval-tier eval-tier-' + (i + 1)}>
              <span>{title}</span><span className="eval-track" aria-hidden="true"><i style={{ width: percent(clamp(rate.value ?? 0)) }} /></span>
              <Readout rate={rate} />
            </li>
          })}</ul>
        </div>)}
      </div>
    </section>
    <CloudResults report={report} />
  </>
}

type BenchmarkRequest = { dataset: EvalDataset; run: boolean }

export function EvalBenchModal({ transport, close, offline, initialTab = 'benchmark' }: {
  transport: Warroom; close: () => void; offline: boolean; initialTab?: AssessmentTab
}) {
  const id = useId()
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([])
  const initialButton = useRef<HTMLButtonElement>(null)
  const [tab, setTab] = useState<AssessmentTab>(initialTab)
  const [visited, setVisited] = useState(() => new Set([initialTab]))
  const [requested, setRequested] = useState<BenchmarkRequest>({ dataset: 'v1', run: false })
  const [loaded, setLoaded] = useState<{ transport: Warroom; request: BenchmarkRequest; report: EvalSummary }>()
  const [failure, setFailure] = useState<{ transport: Warroom; request: BenchmarkRequest; message: string }>()
  const enabled = visited.has('benchmark') || visited.has('security')
  const report = loaded?.transport === transport && loaded.request.dataset === requested.dataset ? loaded.report : undefined
  const error = failure?.transport === transport && failure.request === requested ? failure.message : ''
  const busy = enabled && !error && (loaded?.transport !== transport || loaded.request !== requested)
  const cases = datasets[requested.dataset].cases
  const feedback = error ? '评测读取失败 · ' + error : busy ? (requested.run ? '正在核验…' : '正在读取评测…')
    : requested.run ? (offline ? '已按离线实测记录复核 ' + cases + ' 题。' : '已完成 ' + cases + ' 题离线核验。') : ''

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const evaluate = requested.run ? transport.evalRun : transport.evalSummary
    void evaluate(controller.signal, requested.dataset).then((report) => {
      if (!controller.signal.aborted) setLoaded({ transport, request: requested, report })
    }, (error: unknown) => {
      if (!controller.signal.aborted) setFailure({ transport, request: requested, message: error instanceof Error ? error.message : String(error) })
    })
    return () => controller.abort()
  }, [enabled, requested, transport])

  function activate(next: AssessmentTab) {
    setTab(next)
    setVisited((previous) => previous.has(next) ? previous : new Set([...previous, next]))
    tabButtons.current[0]?.closest('.dialog-shell')?.querySelector('.dialog-body')?.scrollTo({ top: 0 })
  }

  const toolbar = <div className="drawer-tabs eval-tabs" role="tablist" aria-label="评测与应用价值">
      {tabs.map((key, index) => <button key={key} ref={(element) => {
        tabButtons.current[index] = element
        if (key === initialTab) initialButton.current = element
      }}
        id={id + '-tab-' + key} type="button" role="tab" aria-selected={tab === key} aria-controls={id + '-panel-' + key}
        tabIndex={tab === key ? 0 : -1} onClick={() => activate(key)} onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
          const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
          const target = offset ? (index + offset + tabs.length) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
          if (target < 0) return
          event.preventDefault()
          activate(tabs[target])
          tabButtons.current[target]?.focus()
        }}>{assessmentTabs[key]}</button>)}
    </div>
  return <Dialog title="评测与应用价值中心" close={close} className="eval-bench" initial={initialButton} toolbar={toolbar} footer={tab === 'benchmark' ? <>
    <span className={error ? 'inline-error' : 'subtle'} role={error ? 'alert' : 'status'}>{feedback}</span>
    <button className="assessment-primary" aria-disabled={busy} onClick={() => {
      if (!busy) setRequested({ dataset: requested.dataset, run: true })
    }}>重新运行 {cases} 题核验</button>
  </> : undefined}>
    {tabs.map((key) => <div key={key} className="eval-panel" id={id + '-panel-' + key} role="tabpanel"
      aria-labelledby={id + '-tab-' + key} hidden={tab !== key} tabIndex={0}>
      {visited.has(key) && (key === 'benchmark' ? <>
        <div className="assessment-buttons" role="group" aria-label="评测数据集">
          {(Object.keys(datasets) as EvalDataset[]).map((dataset) => <button key={dataset} type="button"
            aria-pressed={requested.dataset === dataset} onClick={() => { if (requested.dataset !== dataset) setRequested({ dataset, run: false }) }}>
            {datasets[dataset].title}
          </button>)}
        </div>
        {report && <BenchmarkResults report={report} offline={offline} />}
      </> : key === 'security' ? <>
        <SecuritySandbox transport={transport} report={report} matrixStatus={feedback || '正在读取护栏矩阵…'} matrixError={Boolean(error)} />
        {error && <button type="button" onClick={() => setRequested({ dataset: requested.dataset, run: false })}>重试读取护栏矩阵</button>}
      </> : <ValueCalculator />)}
    </div>)}
  </Dialog>
}
