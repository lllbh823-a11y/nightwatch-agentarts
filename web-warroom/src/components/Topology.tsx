import { memo, useRef, useState } from 'react'
import { gsap, useMeasure, useMotion, usePackets } from '../motion.ts'
import type { Edge, NodeStatus, ServiceNode, Topology as TopologyData } from '../services/contract.ts'
import { Dialog } from './Controls.tsx'
import { BreakableCode, Empty, number, percent, Tag, utc } from './shared.tsx'

const placements: Record<string, [number, number, number]> = {
  'api-gateway': [0, 0, 0], 'order-service': [1, 0, 0],
  'payment-service': [2, -1, -1], 'inventory-service': [2, 1, 1],
  'mysql-db': [3, -1, -1], 'redis-cache': [3, 1, 1],
}
const infraNames: Record<string, string> = { 'mysql-db': 'MySQL', 'redis-cache': 'Redis' }
const names: Record<NodeStatus, string> = { healthy: '健康', degraded: '降级', critical: '严重' }
const edgeTone = (edge: Edge) => edge.error_rate >= .25 ? 'critical' : edge.p99_latency_ms >= 500 || edge.error_rate >= .01 ? 'degraded' : 'healthy'
const latency = (value: number) => value > 9999 ? number(value / 1000, 1) + ' s' : Math.round(value).toLocaleString('en-US') + ' ms'
type Node = ServiceNode | { service_id: string; display_name: string; status: NodeStatus; inferred: true }

export const Topology = memo(function Topology({ data, selected, root, surface, focus, failed, signal, stopped }: {
  data?: TopologyData; selected: string; root?: string; surface?: string; focus: (id: string) => void; failed: boolean; signal: string; stopped: boolean
}) {
  const plane = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const [details, setDetails] = useState(false)
  const { width: w, height } = useMeasure(plane)
  const mobile = w < 630
  const h = mobile ? 264 : height
  const n = mobile ? Math.min(160, w / 2 - 12) : Math.floor((w - 28 - 3 * 78) / 4)
  const card = mobile ? 44 : 52
  const columns = (id: string) => {
    const [column, tier, side] = placements[id]
    return mobile ? [(w / 2 + side * w / 4) - n / 2, 8 + column * 64] :
      [14 + column * (n + 78), tier === 0 ? (h - card) / 2 : tier < 0 ? 12 : h - card - 28]
  }
  const visible = new Map<string, Node>()
  for (const node of data?.nodes ?? []) visible.set(node.service_id, node)
  for (const edge of data?.edges ?? []) {
    for (const id of [edge.target, edge.source]) {
      if (!infraNames[id]) continue
      const prior = visible.get(id)
      const status = edgeTone(edge)
      if (!prior || ('inferred' in prior && (status === 'critical' || prior.status === 'healthy'))) {
        visible.set(id, { service_id: id, display_name: infraNames[id], status, inferred: true })
      }
    }
  }
  const selectedNode = visible.get(selected)
  const edges = data?.edges ?? []
  const drawn = edges.filter((edge) => placements[edge.source] && placements[edge.target] && visible.has(edge.source) && visible.has(edge.target) &&
    placements[edge.target][0] === placements[edge.source][0] + 1 && (placements[edge.source][0] !== 2 || placements[edge.target][1] === placements[edge.source][1]))
  const locked = root && visible.get(root)?.status && visible.get(root)?.status !== 'healthy' ? root : undefined
  const shield = locked && surface !== locked && surface && visible.get(surface)?.status && visible.get(surface)?.status !== 'healthy' ? surface : undefined
  const signature = drawn.map((edge) => edge.source + edge.target + edgeTone(edge)).join('|')
  usePackets(svg, w + '/' + h, signature + signal, Boolean(signature && w && !stopped))
  useMotion(svg, (scope) => {
    const corners = scope.querySelectorAll<SVGPathElement>('.lock-corner')
    if (corners.length) gsap.from(corners, {
      x: (i: number) => i % 2 ? 6 : -6, y: (i: number) => i < 2 ? -6 : 6, duration: .2, ease: 'power3.out',
    })
  }, [locked, shield, mobile, Boolean(w)])
  function routes(showLabels: boolean) {
    return drawn.map((edge, index) => {
      const [sx, sy] = columns(edge.source), [tx, ty] = columns(edge.target)
      const x = sx + n
      const y = sy + card / 2
      const end = ty + card / 2
      const center = tx + n / 2
      const start = sx + n / 2
      const direction = Math.sign(center - start)
      const turn = 6 * Math.sign(end - y)
      const bend = x + 10
      const path = mobile
        ? direction === 0 ? `M${start},${sy + card} V${ty}` :
          `M${start},${sy + card} v4 q0,6 ${6 * direction},6 H${center - 6 * direction} q${6 * direction},0 ${6 * direction},6 V${ty}`
        : y === end ? `M${x},${y} H${tx}` :
          `M${x},${y} H${bend - 6} q6,0 6,${turn} V${end - turn} q0,${turn} 6,${turn} H${tx}`
      const tone = edgeTone(edge)
      if (showLabels) return mobile ? null : <g key={index} className={'edge edge-' + tone}>
        <rect className="edge-pill" x={x + 6} y={end - 25} width="66" height="20" rx="5" />
        <text x={x + 39} y={end - 11} textAnchor="middle">{latency(edge.p99_latency_ms)}</text>
      </g>
      return <g key={index} className={'edge edge-' + tone} data-packet={tone} aria-hidden="true">
        <path d={path} className="edge-route" />
        <path d={mobile ? `M${center - 3},${ty - 6} l3,5 3,-5` : `M${tx - 6},${end - 3} l5,3 -5,3`} className="edge-arrow" />
        <g className="edge-packet"><circle r="5" className="signal-halo" /><circle r="2" /></g>
      </g>
    })
  }
  return <section className={'panel topology-panel' + (mobile && w ? ' topology-vertical' : '')} aria-label="因果拓扑">
    <header className="instrument-heading">
      <h2>因果拓扑</h2>
      <div className="topology-status">
        <span className="legend"><span><i className="good" />健康</span><span><i className="warn" />降级</span><span><i className="critical" />严重</span></span>
        <span className="mono">{data ? utc(data.timestamp) + ' UTC' : '等待同步'}</span>
      </div>
    </header>
    <div ref={plane} className="topology-plane">
      {data && w > 0 ? <svg ref={svg} className="topology" viewBox={`0 0 ${w} ${h}`} role="group" aria-label="服务依赖图">
        {routes(false)}
        {[...visible.values()].filter((node) => placements[node.service_id]).map((node) => {
          const id = node.service_id
          const [x, y] = columns(id)
          const isLocked = id === locked
          const isSurface = id === shield
          const inferred = 'inferred' in node
          const p99 = inferred ? '—' : latency(node.p99_latency_ms)
          const longTitle = /^(Payment|Inventory) Service$/i.test(node.display_name)
          const standardTitle = longTitle || /^(API Gateway|Order Service)$/i.test(node.display_name)
          const long = n < (longTitle ? 136 : 114) && standardTitle
          const budget = Math.floor((n - 18) / 7.6)
          const label = !standardTitle && node.display_name.length > budget
            ? node.display_name.slice(0, Math.max(1, budget - 1)) + '…' : node.display_name
          const compact = n < 134
          const labelWidth = isLocked ? 98 : 132
          const left = placements[id][0] === 0 ? 4 : x - (compact ? 28 : 34)
          const right = Math.min(w - 4, x + n + (placements[id][0] === 0 ? 18 : 2))
          const badgeX = Math.max(left, Math.min(right - labelWidth, x + (n - labelWidth) / 2)) - x
          const badgeY = card + 5
          return <g key={id} transform={`translate(${x} ${y})`} role="button" tabIndex={0} aria-pressed={selected === id}
            aria-label={node.display_name + ' · ' + names[node.status] + ' · P99 ' + p99 + (isLocked ? ' · 根因锁定' : isSurface ? ' · 表象传导，拒绝误杀' : '')}
            className={`topo-node status-${node.status}${n < 134 ? ' compact-node' : ''}${selected === id ? ' selected' : ''}`}
            onClick={() => focus(id)} onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); focus(id) }
            }}>
            <title>{node.display_name} · {id}</title>
            <rect y={mobile ? -2 : 0} width={n} height={Math.max(44, card)} rx="8" fill="transparent" />
            <rect width={n} height={card} rx="8" className="node-box" />
            <text x="10" y={long ? 15 : 22} className={'node-title' + (long ? ' split-title' : '')}>
              {long ? <><tspan>{label.split(' ')[0]}</tspan><tspan x="10" dy="13">{label.split(' ')[1]}</tspan></> : label}
            </text>
            <circle cx="13" cy={card - 12} r="5" className="signal-halo" />
            <circle cx="13" cy={card - 12} r="2.75" fill="currentColor" />
            <text x="22" y={card - 8} className="node-state">{names[node.status]}</text>
            <text x={n - 10} y={card - 8} textAnchor="end" className="node-value">{p99}</text>
            {isLocked && <g className="target-lock" aria-hidden="true">
              <path className="lock-corner" d="M-3 8V-3H9" /><path className="lock-corner" d={`M${n - 9} -3H${n + 3}V8`} />
              <path className="lock-corner" d={`M-3 ${card - 8}V${card + 3}H9`} /><path className="lock-corner" d={`M${n - 9} ${card + 3}H${n + 3}V${card - 8}`} />
            </g>}
            {!mobile && (isLocked || isSurface) && <g className={isLocked ? 'root-badge' : 'surface-badge'}>
              <rect x={badgeX} y={badgeY} width={labelWidth} height="20" rx="4" />
              <text x={badgeX + labelWidth / 2} y={badgeY + 14} textAnchor="middle">{isLocked ? '⊕ 根因锁定' : '表象传导 · 拒绝误杀'}</text>
            </g>}
            {mobile && (isLocked || isSurface) && <text x={n - 8} y="16" textAnchor="end" className={isLocked ? 'node-lock-icon' : 'node-surface-icon'}>{isLocked ? '⊕' : '◇'}</text>}
          </g>
        })}
        {routes(true)}
      </svg> : <Empty>{failed ? '拓扑读取失败，正在重试。' : '正在同步服务拓扑…'}</Empty>}
    </div>
    <footer className="topology-footer">
      <div className="mobile-annotations">
        {locked && <Tag tone="amber">⊕ 根因锁定 · <BreakableCode value={locked} /></Tag>}
        {shield && <Tag tone="blue">表象传导 · 拒绝误杀 · <BreakableCode value={shield} /></Tag>}
      </div>
      <button type="button" className="text-button" onClick={() => setDetails(true)} aria-haspopup="dialog" disabled={!data}>
        查看节点与链路详情 · {selectedNode?.display_name ?? selected}
      </button>
    </footer>
    {details && <Dialog title="节点与链路详情" close={() => setDetails(false)}>
      <label>遥测服务 <select value={selected} onChange={(event) => focus(event.target.value)}>
        {!selectedNode && <option value={selected}>{selected}</option>}
        {[...visible.values()].map((node) => <option key={node.service_id} value={node.service_id}>{node.display_name} · {node.service_id}</option>)}
      </select></label>
      <dl className="fact-grid">
        <dt>状态</dt><dd>{selectedNode ? names[selectedNode.status] : '—'} {selectedNode && 'inferred' in selectedNode && '· 由链路推断'}</dd>
        <dt>版本</dt><dd>{selectedNode && 'version' in selectedNode ? selectedNode.version : '—'}</dd>
        <dt>错误率</dt><dd>{selectedNode && 'error_rate' in selectedNode ? percent(selectedNode.error_rate) : '—'}</dd>
        <dt>内存</dt><dd>{selectedNode && 'memory_mb' in selectedNode ? number(selectedNode.memory_mb) + ' / ' + number(selectedNode.memory_limit_mb) + ' MB' : '—'}</dd>
      </dl>
      <ul className="inspection-list">{edges.map((edge, index) => <li key={index} className={edge.source === selected || edge.target === selected ? 'related-link' : undefined}>
        <BreakableCode value={edge.source} /> → <BreakableCode value={edge.target} /> · <code>{number(edge.p99_latency_ms)} ms · {percent(edge.error_rate)}</code>
      </li>)}</ul>
    </Dialog>}
  </section>
})
