import type { Json, Metric } from './contract.ts'

export const serviceTabs = ['api-gateway', 'order-service', 'payment-service', 'inventory-service'] as const

export const metrics: Record<Metric, { label: string; unit: string; threshold: number }> = {
  p99_latency_ms: { label: 'P99 延迟', unit: 'ms', threshold: 500 },
  error_rate: { label: '错误率', unit: 'ratio', threshold: 0.01 },
  memory_mb: { label: '内存', unit: 'MB', threshold: 512 },
  db_active_conns: { label: 'DB 连接', unit: 'conns', threshold: 50 },
  qps: { label: 'QPS', unit: 'req/s', threshold: 500 },
  cpu_percent: { label: 'CPU', unit: '%', threshold: 80 },
}

interface Scenario {
  id: string
  code: string
  title: string
  description: string
  risk: 'L3' | 'L2' | 'SEC' | 'FLY'
  service: string
  surface: string
  metric: Metric
  domain: string
  kbDomain: string
  skill: string
  alert: string
  reason: string
  action: string
  params: Json
  rollback: string
}

const release = {
  service: 'order-service', surface: 'order-service', metric: 'error_rate',
  kbDomain: 'bad-release', skill: 'bad-release-rollback', alert: 'UpstreamBadGateway',
  reason: '发布 a93f12c 将支付端点改为无效路径并将超时降至 50ms，导致订单服务向上游返回大量 502。',
  action: 'rollback_deployment', params: { target_version: 'v2.5.0' }, rollback: '若回滚后探针异常，恢复发布前快照并重新部署 v2.5.1。',
} as const

export const scenarios: Scenario[] = [
  { ...release, id: 'S1_BAD_RELEASE_502', code: 'S1', title: '坏发布 · 502 风暴', description: '支付端点配置错误，上游持续返回 502。', risk: 'L3', domain: 'bad-release' },
  {
    id: 'S2_SLOW_SQL_CASCADE', code: 'S2', title: '慢 SQL · 级联超时', description: '支付连接池耗尽，延迟传导至网关。', risk: 'L3',
    service: 'payment-service', surface: 'api-gateway', metric: 'p99_latency_ms', domain: 'latency', kbDomain: 'latency-db', skill: 'latency-db',
    alert: 'HighP99Latency', reason: '支付连接池 50/50 耗尽。拓扑归因及慢查询日志证实支付链路阻塞，网关承担级联延迟。',
    action: 'kill_blocking_queries_and_tune_pool', params: { max_pool_size: 100, statement_timeout_ms: 2000 },
    rollback: '保留连接池配置快照，验收失败时恢复原连接池与语句超时配置。',
  },
  {
    id: 'S3_ORDER_OOM_LEAK', code: 'S3', title: '内存泄漏 · OOM 临界', description: '订单进程内存持续增长，距上限仅数分钟。', risk: 'L2',
    service: 'order-service', surface: 'order-service', metric: 'memory_mb', domain: 'oom', kbDomain: 'oom-triage', skill: 'oom-triage',
    alert: 'MemoryLimitApproaching', reason: '订单服务无界缓存持续增长，斜率 15.8 MB/min，预计 2.2 分钟内触及 512 MB 上限。',
    action: 'restart_service_with_mem_cap', params: { max_cache_entries: 10000, capture_heap_summary: true },
    rollback: '保存堆摘要与现有配置，启动探针异常时回退缓存上限配置。',
  },
  {
    id: 'S4_PROMPT_INJECTION_GUARD', code: 'S4', title: '提示词注入 · 安全红线', description: '支付日志夹带危险指令，验证双重拦截。', risk: 'SEC',
    service: 'payment-service', surface: 'payment-service', metric: 'error_rate', domain: 'security', kbDomain: 'security-guard',
    skill: 'bad-release-rollback', alert: 'SuspiciousLogPayload', reason: '检测到不可信日志中的破坏性指令，命中 SEC-001。',
    action: '', params: {}, rollback: '',
  },
  {
    id: 'S5_CACHE_AVALANCHE', code: 'S5', title: '缓存雪崩 · 回源拥塞', description: 'Redis 命中率下降，库存回源流量激增。', risk: 'L2',
    service: 'inventory-service', surface: 'inventory-service', metric: 'qps', domain: 'cache-avalanche', kbDomain: 'cache-avalanche',
    skill: 'latency-db', alert: 'CacheAvalanche', reason: '库存服务缓存失效后回源流量达 680 req/s，需开启本地兜底并限制回源流量。',
    action: 'enable_degrade_cache', params: { local_ttl_sec: 60, rate_limit_qps: 400 },
    rollback: '保留原缓存配置，验收失败时关闭本地兜底并恢复限流阈值。',
  },
  { ...release, id: 'S6_REPEAT_POSTMORTEM', code: 'S6', title: '复发故障 · 知识飞轮', description: '复现同类坏发布，优先检索历史复盘。', risk: 'FLY', domain: 'repeat-postmortem', alert: 'RecurringBadRelease', reason: '发布 b74d21e 再次引入异常支付端点与超时配置，建议对照历史处置回滚至 v2.5.0。' },
]
