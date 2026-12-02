import { memo, useMemo, useRef, useState } from 'react'
import { ChartNoAxesCombined } from 'lucide-react'
import { useChartDraw, useCounter, useMeasure } from '../motion.ts'
import type { Metric, Series } from '../services/contract.ts'
import { metrics, serviceTabs } from '../services/scenarios.ts'
import { Segments } from './Controls.tsx'
import { Empty, metricValue, number, utc } from './shared.tsx'

const ticks = [0, .25, .5, .75, 1]
const serviceNames: Record<string, string> = { 'api-gateway': 'Gateway', 'order-service': 'Order', 'payment-service': 'Payment', 'inventory-service': 'Inventory', 'mysql-db': 'MySQL', 'redis-cache': 'Redis' }
const plotValue = (value: number, metric: Metric) => metric === 'error_rate' ? number(value * 100, value * 100 < 1 && value > 0 ? 2 : 0) + '%' : number(value, value < 10 && value % 1 !== 0 ? 1 : 0)

const Chart = memo(function Chart({ series, width, height }: { series: Series; width: number; height: number }) {
  const polyline = useRef<SVGPolylineElement>(null)
  const [focus, setFocus] = useState<number | null>(null)
  const [pointer, setPointer] = useState<number | null>(null)
  const left = 52, top = 12, right = width - 16, bottom = height - 24
  const points = useMemo(() => series.points.filter((point) => Number.isFinite(point.value) && Number.isFinite(Date.parse(point.ts)))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)), [series])
  const ready = Boolean(points.length && right > left && bottom > top)
  useChartDraw(polyline, series.service_id + series.metric, ready)
  if (!ready) return <Empty>{points.length ? '正在绘制指标…' : '暂无样本'}</Empty>
  const start = Date.parse(points[0].ts)
  const end = Date.parse(points.at(-1)!.ts)
  const elapsed = Math.max(1, end - start)
  const low = points.reduce((min, point) => Math.min(min, point.value), Math.min(0, series.threshold ?? 0))
  const high = points.reduce((max, point) => Math.max(max, point.value), Math.max(.001, series.threshold ?? 0))
  const raw = (high - low) * 1.12
  const step = 10 ** Math.floor(Math.log10(raw)) / 2
  const scale = Math.ceil(raw / step) * step
  const x = (fraction: number) => left + fraction * (right - left)
  const y = (value: number) => bottom - (value - low) / scale * (bottom - top)
  const coords = points.map((point) => [x((Date.parse(point.ts) - start) / elapsed), y(point.value)])
  const line = coords.map(([cx, cy]) => cx + ',' + cy).join(' ')
  const active = pointer ?? focus
  const index = active == null ? null : Math.min(points.length - 1, active)
  const selectedPoint = index == null ? null : points[index]
  const [hx, hy] = index == null ? [0, 0] : coords[index]
  const last = coords.at(-1)!
  return <>
    <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img"
      aria-label={metrics[series.metric].label + ' · 近 15 分钟 UTC · 方向键查看样本'} tabIndex={0}
      onFocus={() => setFocus(points.length - 1)} onBlur={() => setFocus(null)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        setPointer(null)
        setFocus((current) => Math.max(0, Math.min(points.length - 1, (current ?? points.length - 1) + (event.key === 'ArrowLeft' ? -1 : 1))))
      }}
      onPointerMove={(event) => {
        const bounds = event.currentTarget.getBoundingClientRect()
        const px = (event.clientX - bounds.left) / bounds.width * width
        setPointer(coords.reduce((best, point, i) => Math.abs(point[0] - px) < Math.abs(coords[best][0] - px) ? i : best, 0))
      }} onPointerLeave={() => setPointer(null)}>
      {ticks.map((tick) => <g key={tick}>
        <line x1={left} x2={right} y1={y(low + tick * scale)} y2={y(low + tick * scale)} className="chart-grid" />
        <text x={left - 8} y={y(low + tick * scale) + 4} textAnchor="end">{plotValue(low + tick * scale, series.metric)}</text>
      </g>)}
      {(width < 450 ? [0, .5, 1] : ticks).filter((tick) => end > start || tick === 0).map((tick) => <g key={tick}>
        <line x1={x(tick)} x2={x(tick)} y1={top} y2={bottom} className="chart-grid" />
        <text x={x(tick)} y={bottom + 17} textAnchor={tick === 0 ? 'start' : tick === 1 ? 'end' : 'middle'}>{utc(start + tick * elapsed)}</text>
      </g>)}
      <polygon points={coords[0][0] + ',' + bottom + ' ' + line + ' ' + last[0] + ',' + bottom} className="chart-area" />
      {series.threshold != null && <g className="chart-sla">
        <line x1={left} x2={right} y1={y(series.threshold)} y2={y(series.threshold)} />
        <text x={right - 5} y={Math.max(11, y(series.threshold) - 5)} textAnchor="end">SLA {metricValue(series.metric, series.threshold, series.unit)}</text>
      </g>}
      <polyline ref={polyline} points={line} className="chart-line" />
      <circle r="3" cx={last[0]} cy={last[1]} className="chart-point" />
      {selectedPoint && <g><line x1={hx} x2={hx} y1={top} y2={bottom} className="chart-crosshair" /><circle r="4" cx={hx} cy={hy} className="chart-point" /></g>}
    </svg>
    {selectedPoint && <div className="chart-tooltip" aria-hidden="true" style={{ left: Math.max(left, Math.min(right - 114, hx - 57)), top: hy < 48 ? bottom - 39 : top }}>
      <b>{metricValue(series.metric, selectedPoint.value, series.unit)}</b><time dateTime={selectedPoint.ts}>{utc(selectedPoint.ts)} UTC</time>
    </div>}
    <span className="sr-only" aria-live="polite">{focus != null && selectedPoint && (utc(selectedPoint.ts) + ' UTC · ' + metricValue(series.metric, selectedPoint.value, series.unit))}</span>
  </>
})

export const Telemetry = memo(function Telemetry({ service, metric, series, setService, setMetric, stale }: {
  service: string; metric: Metric; series: Series | null; setService: (service: string) => void; setMetric: (metric: Metric) => void; stale: boolean
}) {
  const plane = useRef<HTMLDivElement>(null)
  const { width, height } = useMeasure(plane)
  const latest = series?.points.reduce<(typeof series.points)[number] | undefined>((last, point) =>
    Number.isFinite(point.value) && Number.isFinite(Date.parse(point.ts)) && (!last || Date.parse(point.ts) >= Date.parse(last.ts)) ? point : last, undefined)
  const key = service + '/' + metric
  const format = (value?: number) => metricValue(metric, value, series?.unit ?? metrics[metric].unit)
  const readout = useCounter(latest?.value, key + '/' + series?.unit, format)
  const tabs = [...new Set<string>([...serviceTabs, service])]
  const staleSeries = latest && (stale || Date.now() - Date.parse(latest.ts) > 60_000)
  return <section className="panel telemetry-panel" data-boot aria-label="实时遥测">
    <header className="instrument-heading"><h2><ChartNoAxesCombined size={17} />实时遥测</h2>
      <div className="telemetry-readout"><small>{metrics[metric].label}</small><strong className="mono"><span ref={readout} aria-hidden="true" /><span className="sr-only">{format(latest?.value)}</span></strong></div>
      <span className="telemetry-window">靶场实时 · 近 15 分钟 · <code>UTC</code></span>
    </header>
    <div className="chart-controls">
      <Segments className="service-tabs" label="遥测服务" options={tabs.map((id) => ({ id, title: serviceNames[id] ?? id }))} value={service} onChange={setService} />
      <label className="service-select"><span className="sr-only">遥测服务</span><select value={service} onChange={(event) => setService(event.target.value)}>
        {tabs.map((id) => <option key={id} value={id}>{id}</option>)}
      </select></label>
      <label className="metric-select"><span className="sr-only">遥测指标</span><select value={metric} onChange={(event) => setMetric(event.target.value as Metric)}>
        {(Object.keys(metrics) as Metric[]).map((id) => <option key={id} value={id}>{metrics[id].label}</option>)}
      </select></label>
      {staleSeries && <span className="stale">样本暂未更新 · {utc(latest.ts)} UTC</span>}
    </div>
    <div className="telemetry-plot" ref={plane}>
      {series ? <Chart key={key} series={series} width={width} height={height} /> : <Empty>等待所选服务的指标样本…</Empty>}
    </div>
  </section>
})
