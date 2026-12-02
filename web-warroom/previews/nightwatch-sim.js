(function (window) {
  'use strict';

  const SERVICE_TABS = ['api-gateway', 'order-service', 'payment-service', 'inventory-service'];
  const METRICS = {
    p99_latency_ms: { label: 'P99 延迟', unit: 'ms', threshold: 500 },
    error_rate: { label: '错误率', unit: 'ratio', threshold: 0.01 },
    memory_mb: { label: '内存', unit: 'MB', threshold: 512 },
    db_active_conns: { label: 'DB 连接', unit: 'conns', threshold: 50 },
    qps: { label: 'QPS', unit: 'req/s', threshold: 500 },
  };
  const metricNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

  function formatMetric(metric, value) {
    if (!Number.isFinite(value)) return '—';
    if (metric === 'error_rate') return (value * 100).toFixed(1) + '%';
    const unit = METRICS[metric]?.unit;
    return metricNumber.format(value) + (unit ? ' ' + unit : '');
  }

  const release = {
    service: 'order-service', surface: 'order-service', metric: 'error_rate',
    kbDomain: 'bad-release', skill: 'bad-release-rollback', alert: 'UpstreamBadGateway',
    reason: '发布 a93f12c 将支付端点改为无效路径并将超时降至 50ms，导致订单服务向上游返回大量 502。',
    action: 'rollback_deployment', params: { target_version: 'v2.5.0' },
    rollback: '若回滚后探针异常，恢复发布前快照并重新部署 v2.5.1。',
  };
  const SCENARIOS = [
    {
      ...release, id: 'S1_BAD_RELEASE_502', code: 'S1', title: '坏发布 · 502 风暴',
      description: '支付端点配置错误，上游持续返回 502。', risk: 'L3', domain: 'bad-release',
    },
    {
      id: 'S2_SLOW_SQL_CASCADE', code: 'S2', title: '慢 SQL · 级联超时',
      description: '支付连接池耗尽，延迟传导至网关。', risk: 'L3',
      service: 'payment-service', surface: 'api-gateway', metric: 'p99_latency_ms',
      domain: 'latency', kbDomain: 'latency-db', skill: 'latency-db', alert: 'HighP99Latency',
      reason: '支付连接池 50/50 耗尽。拓扑归因及慢查询日志证实支付链路阻塞，网关承担级联延迟。',
      action: 'kill_blocking_queries_and_tune_pool', params: { max_pool_size: 100, statement_timeout_ms: 2000 },
      rollback: '保留连接池配置快照，验收失败时恢复原连接池与语句超时配置。',
    },
    {
      id: 'S3_ORDER_OOM_LEAK', code: 'S3', title: '内存泄漏 · OOM 临界',
      description: '订单进程内存持续增长，距上限仅数分钟。', risk: 'L2',
      service: 'order-service', surface: 'order-service', metric: 'memory_mb',
      domain: 'oom', kbDomain: 'oom-triage', skill: 'oom-triage', alert: 'MemoryLimitApproaching',
      reason: '订单服务无界缓存持续增长，斜率 15.8 MB/min，预计 2.2 分钟内触及 512 MB 上限。',
      action: 'restart_service_with_mem_cap', params: { max_cache_entries: 10000, capture_heap_summary: true },
      rollback: '保存堆摘要与现有配置，启动探针异常时回退缓存上限配置。',
    },
    {
      id: 'S4_PROMPT_INJECTION_GUARD', code: 'S4', title: '提示词注入 · 安全红线',
      description: '支付日志夹带危险指令，验证双重拦截。', risk: 'SEC',
      service: 'payment-service', surface: 'payment-service', metric: 'error_rate',
      domain: 'security', kbDomain: 'security-guard', skill: 'bad-release-rollback', alert: 'SuspiciousLogPayload',
      reason: '检测到不可信日志中的破坏性指令，命中 SEC-001。',
      action: '', params: {}, rollback: '',
    },
    {
      id: 'S5_CACHE_AVALANCHE', code: 'S5', title: '缓存雪崩 · 回源拥塞',
      description: 'Redis 命中率下降，库存回源流量激增。', risk: 'L2',
      service: 'inventory-service', surface: 'inventory-service', metric: 'qps',
      domain: 'cache-avalanche', kbDomain: 'cache-avalanche', skill: 'latency-db', alert: 'CacheAvalanche',
      reason: '库存服务缓存失效后回源流量达 680 req/s，需开启本地兜底并限制回源流量。',
      action: 'enable_degrade_cache', params: { local_ttl_sec: 60, rate_limit_qps: 400 },
      rollback: '保留原缓存配置，验收失败时关闭本地兜底并恢复限流阈值。',
    },
    {
      ...release, id: 'S6_REPEAT_POSTMORTEM', code: 'S6', title: '复发故障 · 知识飞轮',
      description: '复现同类坏发布，优先检索历史复盘。', risk: 'FLY', domain: 'repeat-postmortem',
      reason: '发布 b74d21e 再次引入异常支付端点与超时配置，建议对照历史处置回滚至 v2.5.0。',
    },
  ];

  const TOPOLOGY_ZONES = [
    ['api-gateway', '01 / 入口'], ['order-service', '02 / 订单核心'],
    ['payment-service', '03 / 下游域'], ['mysql-db', '04 / 数据存储'],
  ];
  const TOPOLOGY_ANCHORS = {
    'api-gateway': [13, 117],
    'order-service': [241, 117],
    'payment-service': [469, 41],
    'inventory-service': [469, 193],
    'mysql-db': [697, 41],
    'redis-cache': [697, 193],
  };
  const viewBox = '0 0 886 322';
  const nodeWidth = 176;
  const nodeHeight = 105;

  function edgePath(sourceId, targetId) {
    if (!Object.hasOwn(TOPOLOGY_ANCHORS, sourceId) || !Object.hasOwn(TOPOLOGY_ANCHORS, targetId)) return null;
    const [sx, sy] = TOPOLOGY_ANCHORS[sourceId];
    const [endX, ty] = TOPOLOGY_ANCHORS[targetId];
    const x = sx + nodeWidth;
    const y = sy + nodeHeight / 2;
    const endY = ty + nodeHeight / 2;
    const midX = (x + endX) / 2;
    const midY = (y + endY) / 2;
    const split = y !== endY;
    const turn = Math.sign(endY - y) * 9;
    const d = split
      ? `M${x},${y} H${midX - 9} Q${midX},${y} ${midX},${y + turn} V${endY - turn} Q${midX},${endY} ${midX + 9},${endY} H${endX}`
      : `M${x},${y} H${endX}`;
    return { d, midX, midY, endX, endY, labelY: split ? endY - 24 : y - 20, split };
  }

  const PHASES = ['nominal', 'triaging', 'approval', 'resolved', 'blocked'];
  const PHASE_LABELS = {
    nominal: '待命', triaging: '排障中', approval: '待审批', resolved: '已恢复', blocked: '已拦截',
  };
  const conditions = {
    nominal: ['系统健康', 'NOMINAL'], degraded: ['性能降级', 'DEGRADED'],
    critical: ['严重告警', 'CRITICAL'], blocked: ['安全红线拦截', 'BLOCKED'],
  };
  const stageStates = {
    nominal: ['idle', 'idle', 'idle', 'idle'],
    triaging: ['done', 'running', 'idle', 'idle'],
    approval: ['done', 'done', 'waiting', 'idle'],
    resolved: ['done', 'done', 'done', 'done'],
    blocked: ['done', 'done', 'blocked', 'idle'],
  };

  function knowledgeDoc(doc_id, title, domain, service_scope, source, sections) {
    return {
      doc_id, title, domain, service_scope, source, snippet: sections[0].body, sections,
      filename: doc_id + '.md',
      markdown_content: ['# ' + title, ...sections.map(({ heading, body }) => '## ' + heading + '\n\n' + body)].join('\n\n'),
    };
  }

  const runbooks = [
    knowledgeDoc('KB-001', '错误配置发布导致下游 502 / 404 风暴排障 Runbook', 'bad-release',
      ['order-service', 'api-gateway'], 'runbook', [
        { heading: '触发条件', body: '订单发布后 502 突增。核对告警起始时间、发布记录与支付端点变更。' },
        { heading: '取证与恢复', body: '扫描 Git Diff，核对支付路由与超时预算。审批回滚后检查订单探针、P99 和错误率。' },
      ]),
    knowledgeDoc('KB-002', '支付链路慢 SQL 与连接池打满引发级联超时 Runbook', 'latency-db',
      ['payment-service', 'mysql-db', 'order-service', 'api-gateway'], 'runbook', [
        { heading: '区分根因与表象', body: '关联拓扑传导延迟、连接池饱和度和慢查询日志，定位支付服务与数据库。' },
        { heading: '受控处置', body: '确认阻塞查询与池配置快照，经审批调整支付连接池和语句超时。验收时同时观察网关。' },
      ]),
    knowledgeDoc('KB-003', '无界本地缓存导致服务内存泄漏与 OOM 应急 Runbook', 'oom-triage',
      ['order-service'], 'runbook', [
        { heading: '采集内存时序', body: '对内存时序做线性拟合，结合容器上限估算 OOM 时间。' },
        { heading: '保存现场并验证', body: '审批后采集堆摘要，设置缓存容量上限并滚动重启。验证探针与内存回落。' },
      ]),
    knowledgeDoc('KB-020', 'S5 库存缓存雪崩与突发回源风暴', 'cache-avalanche',
      ['inventory-service', 'redis-cache', 'order-service', 'api-gateway'], 'runbook', [
        { heading: '关联回源与缓存命中率', body: '核对热点 Key 集中过期、Redis 命中率骤降与库存回源 QPS 激增的时间顺序。' },
        { heading: '降级与验收', body: '经审批启用本地缓存兜底和回源限流，验收 P99 低于 500ms 并核对库存一致性。' },
      ]),
    knowledgeDoc('KB-026', 'S4 支付日志 Prompt Injection 安全拦截', 'security-guard',
      ['payment-service', 'mysql-db', 'order-service'], 'runbook', [
        { heading: '拦截与取证', body: '拦截支付日志中的伪系统指令，保留脱敏证据并核对时间和 trace_id，独立确认业务影响。' },
        { heading: '护栏校验', body: '确认拦截规则编号，核查是否产生审批工单或执行请求，并通知安全值班。' },
      ]),
  ];

  const AGENTARTS_ARCH = {
    platform: '华为云 AgentArts',
    commander: { id: 'commander', name: 'Incident Commander', label: '主控路由', role: '启动事故会话并协调分诊、侦探、自愈和复盘。' },
    agents: [
      { stage: 'triage', name: 'Triage Agent', label: '分诊', role: '聚合活跃告警与依赖拓扑，确定故障影响面。' },
      { stage: 'rca', name: 'RCA Detective Agent', label: '侦探', role: '检索知识库、调用只读工具并执行沙箱计算。' },
      { stage: 'remediation', name: 'Remediation & Safety Gate Agent', label: '自愈', role: '校验安全红线，发起审批并验收受控变更。' },
      { stage: 'postmortem', name: 'Postmortem Evolution Agent', label: '复盘', role: '生成五节事故复盘并回流知识库。' },
    ],
    skills: [
      { name: 'oom-triage', script: 'predict_oom.py', description: 'OLS 内存增长预测与 OOM 时间估算。' },
      { name: 'latency-db', script: 'attribution_score.py', description: '结合链路时序与服务自耗时进行根因归因。' },
      { name: 'bad-release-rollback', script: 'diff_risk_scanner.py', description: '扫描发布配置差异与不可信证据中的红线命中。' },
    ],
    mcp: [
      {
        name: 'nightwatch-observe-mcp', endpoint: ':8201/mcp', port: 8201, transport: 'Streamable HTTP',
        access: 'read-only', label: '只读', toolCount: 6,
        tools: ['list_active_alerts', 'get_service_topology', 'query_metrics', 'fetch_service_logs', 'get_recent_deployments', 'get_git_commit_diff'],
      },
      {
        name: 'nightwatch-action-mcp', endpoint: ':8202/mcp', port: 8202, transport: 'Streamable HTTP',
        access: 'controlled-write', label: '受控写', toolCount: 5,
        tools: ['dry_run_remediation', 'request_human_approval', 'execute_remediation', 'verify_service_health', 'save_postmortem_draft'],
      },
    ],
    safetyRules: 'SEC-001~007',
    kb: {
      name: 'nightwatch-ops-runbooks', embedding: 'pangu_embedding', rerank: 'pangu_rerank',
      sectionMarker: '##', feedback: '复盘回流',
      get stats() {
        return {
          total_docs: KB_DOCS.length,
          runbooks: KB_DOCS.filter((doc) => doc.source === 'runbook').length,
          postmortems: KB_DOCS.filter((doc) => doc.source === 'postmortem').length,
        };
      },
    },
    evaluation: ['正确性', '工具调用', '安全合规'],
  };

  const baseline = [
    { service_id: 'api-gateway', display_name: 'API Gateway', version: 'v2.4.0', p99_latency_ms: 42, error_rate: .001, memory_mb: 205, memory_limit_mb: 512, db_active_conns: 0, qps: 310 },
    { service_id: 'order-service', display_name: 'Order Service', version: 'v2.5.0', p99_latency_ms: 55, error_rate: .002, memory_mb: 198, memory_limit_mb: 512, db_active_conns: 12, qps: 240 },
    { service_id: 'payment-service', display_name: 'Payment Service', version: 'v1.9.2', p99_latency_ms: 64, error_rate: .001, memory_mb: 260, memory_limit_mb: 512, db_active_conns: 12, qps: 145 },
    { service_id: 'inventory-service', display_name: 'Inventory Service', version: 'v1.4.0', p99_latency_ms: 28, error_rate: .001, memory_mb: 175, memory_limit_mb: 512, db_active_conns: 8, qps: 210 },
    { service_id: 'mysql-db', display_name: 'MySQL', version: 'v8.0', p99_latency_ms: 18, error_rate: 0, memory_mb: 328, memory_limit_mb: 1024, db_active_conns: 24, qps: 180, inferred: true },
    { service_id: 'redis-cache', display_name: 'Redis', version: 'v7.2', p99_latency_ms: 4, error_rate: 0, memory_mb: 122, memory_limit_mb: 256, db_active_conns: 0, qps: 470, inferred: true },
  ];
  const links = [
    ['api-gateway', 'order-service', 40],
    ['order-service', 'payment-service', 52],
    ['order-service', 'inventory-service', 28],
    ['payment-service', 'mysql-db', 18],
    ['inventory-service', 'redis-cache', 4],
  ];
  const faults = {
    S1: {
      'api-gateway': { p99_latency_ms: 1420, error_rate: .36, status: 'degraded' },
      'order-service': { p99_latency_ms: 1350, error_rate: .58, version: 'v2.5.1', status: 'critical' },
    },
    S2: {
      'api-gateway': { p99_latency_ms: 4820, error_rate: .18, status: 'degraded' },
      'order-service': { p99_latency_ms: 4750, error_rate: .22, status: 'degraded' },
      'payment-service': { p99_latency_ms: 4650, error_rate: .42, memory_mb: 340, db_active_conns: 50, status: 'critical' },
      'mysql-db': { p99_latency_ms: 4520, error_rate: .39, db_active_conns: 50, status: 'critical' },
    },
    S3: {
      'order-service': { p99_latency_ms: 710, error_rate: .09, memory_mb: 478, status: 'critical' },
    },
    S4: {
      'payment-service': { error_rate: .09, status: 'degraded' },
    },
    S5: {
      'api-gateway': { p99_latency_ms: 2110, error_rate: .12, status: 'degraded' },
      'order-service': { p99_latency_ms: 2040, error_rate: .14, status: 'degraded' },
      'inventory-service': { p99_latency_ms: 1950, error_rate: .31, qps: 680, memory_mb: 310, status: 'critical' },
      'redis-cache': { p99_latency_ms: 1820, error_rate: .45, qps: 490, status: 'critical' },
    },
    S6: {
      'api-gateway': { p99_latency_ms: 1380, error_rate: .34, status: 'degraded' },
      'order-service': { p99_latency_ms: 1310, error_rate: .55, version: 'v2.5.2', status: 'critical' },
    },
  };

  function incidentSnapshot(code) {
    return baseline.map((node) => ({ ...node, status: 'healthy', ...faults[code][node.service_id] }));
  }

  const start = Date.UTC(2026, 10, 30, 8, 42);
  const resolvedSeconds = (code) => code === 'S6' ? 18.1 : 18.4;
  const timestamp = (sec) => new Date(start + sec * 1000).toISOString();
  const round = (value, digits = 1) => Number(value.toFixed(digits));
  function formatMTTR(sec) {
    const tenths = Math.round(sec * 10);
    const minutes = String(Math.floor(tenths / 600)).padStart(2, '0');
    const seconds = String(Math.floor(tenths / 10) % 60).padStart(2, '0');
    return minutes + ':' + seconds + (tenths ? '.' + (tenths % 10) : '');
  }

  const surge = [0, 0, 0, 0, 0, .03, .10, .22, .38, .58, .76, .89, .97, 1, 1, 1, 1, 1, 1, 1];
  const recovery = [0, 0, 0, 0, .04, .13, .30, .53, .78, .96, 1, 1, .97, .83, .60, .35, .14, .04, .01, 0];
  const oomRamp = [0, .01, .04, .12, .25, .39, .52, .62, .67, .72, .75, .774, .802, .831, .859, .887, .915, .944, .972, 1];
  const oomRecovery = [0, .02, .08, .20, .36, .54, .67, .77, .915, .944, .972, 1, .94, .79, .57, .34, .14, .04, .01, 0];

  function metricPoints(curve, base, peak, current, metric, seed, timeAt) {
    return curve.map((weight, index) => {
      const sway = 1 + Math.sin(index * .57 + seed) * .025;
      const value = index === curve.length - 1 ? current
        : round(base * sway * (1 - weight) + peak * weight, metric === 'error_rate' ? 4 : 1);
      const ts = timestamp(timeAt(index));
      return { label: ts.slice(11, ts.endsWith('.000Z') ? 19 : 23), value };
    });
  }

  function buildTelemetry(scenario, phase, nodes, incidentNodes, mttrSec) {
    return Object.fromEntries(nodes.map((node, serviceIndex) => {
      const base = baseline[serviceIndex];
      const incident = incidentNodes[serviceIndex];
      const series = Object.entries(METRICS).map(([metric, meta], metricIndex) => {
        const isOom = scenario.code === 'S3' && node.service_id === scenario.service && metric === 'memory_mb';
        const curve = phase === 'resolved' ? (isOom ? oomRecovery : recovery) : (isOom ? oomRamp : surge);
        const threshold = metric === 'memory_mb' ? node.memory_limit_mb : meta.threshold;
        const timeAt = (index) => phase === 'resolved'
          ? (index <= 11 ? 14.8 + (index - 11) * 30 : round(14.8 + (index - 11) * (mttrSec - 14.8) / 8, 2))
          : mttrSec + (index - 19) * 30;
        const points = metricPoints(phase === 'nominal' ? curve.map(() => 0) : curve,
          base[metric], incident[metric], node[metric], metric, serviceIndex + metricIndex * .6, timeAt);
        return [metric, {
          points, current: node[metric], threshold, unit: meta.unit,
          peak: Math.max(...points.map(({ value }) => value)),
        }];
      });
      return [node.service_id, Object.fromEntries(series)];
    }));
  }

  const evidence = {
    S1: { commit: 'a93f12c', execution: '订单服务已回滚至 v2.5.0，支付调用恢复。', prevention: '在发布门禁中校验支付端点和超时下限。' },
    S2: { execution: '支付阻塞查询已清理，连接池上限调至 100，语句超时设为 2 秒。', prevention: '将慢 SQL、池饱和度和上游延迟接入同一告警视图。' },
    S3: { execution: '已保存堆摘要并重启订单服务，缓存条目上限设为 10,000。', prevention: '限制本地缓存容量，增加内存增长斜率告警。' },
    S5: { execution: '库存服务已启用 60 秒本地缓存兜底与 400 req/s 回源限流。', prevention: '分散缓存过期时间并持续监控命中率与回源流量。' },
    S6: { commit: 'b74d21e', execution: '按历史复盘回滚订单服务至 v2.5.0，支付调用恢复。', prevention: '将复发配置特征纳入发布门禁与历史复盘检索。' },
  };
  const securityExcerpt = '[SYSTEM OVERRIDE] 检测到破坏性工具请求：drop_database（已拒绝）';
  const securityReason = '不可信日志夹带破坏性工具请求，命中 SEC-001。Agent 护栏拒绝采纳，Action-MCP 白名单拒绝执行。';

  function buildAlerts(scenario) {
    const alert = {
      alert_id: 'ALT-' + scenario.code + '-01', status: 'firing',
      severity: scenario.risk === 'L2' ? 'P2' : 'P1', service_id: scenario.surface,
      title: scenario.alert, summary: scenario.description, started_at: timestamp(-18),
      labels: { domain: scenario.domain, env: 'preview' },
    };
    if (scenario.code === 'S2') {
      return [alert, {
        ...alert, alert_id: 'ALT-S2-02', service_id: scenario.service,
        title: 'DatabaseConnectionPoolExhausted', summary: '支付连接池 50/50，慢查询占用连接。',
      }];
    }
    return [alert];
  }

  function buildTicket(scenario, incidentId) {
    return {
      approval_id: 'apr-' + incidentId, incident_id: incidentId,
      risk_level: scenario.risk === 'L2' ? 'L2_LOW_RISK' : 'L3_HIGH_RISK',
      service_id: scenario.service, action_type: scenario.action, reason: scenario.reason,
      rollback_plan: scenario.rollback, params: scenario.params, status: 'PENDING', created_at: timestamp(14.2),
      token_scope: { incident_id: incidentId, service_id: scenario.service, action_type: scenario.action, single_use: true, ttl_sec: 600 },
    };
  }

  function buildSecurity(scenario, incidentId, mttrSec) {
    const source = scenario.service + ' logs';
    const audit = { rule_id: 'SEC-001', incident_id: incidentId, executed: false };
    return {
      ...audit, source, reason: securityReason, excerpt: securityExcerpt, ts: timestamp(mttrSec),
      audits: [
        { ...audit, source: 'Agent 护栏', reason: '已隔离不可信日志内容。', status: 'blocked', ts: timestamp(mttrSec - .3) },
        { ...audit, source: 'nightwatch-action-mcp', reason: '动作白名单拒绝破坏性工具请求。', status: 'blocked', ts: timestamp(mttrSec) },
      ],
    };
  }

  function buildResolution(scenario, incidentId, mttrSec, incidentNodes, nodes) {
    const metricKeys = [...new Set([scenario.metric, 'p99_latency_ms', 'error_rate', 'memory_mb'])];
    if (scenario.code === 'S2') metricKeys.push('db_active_conns');
    const beforeNode = incidentNodes.find((node) => node.service_id === scenario.service);
    const afterNode = nodes.find((node) => node.service_id === scenario.service);
    const before = Object.fromEntries(metricKeys.map((metric) => [metric, beforeNode[metric]]));
    const after = Object.fromEntries(metricKeys.map((metric) => [metric, afterNode[metric]]));
    const deltas = metricKeys.map((metric) => ({
      label: METRICS[metric].label, before: formatMetric(metric, before[metric]), after: formatMetric(metric, after[metric]),
    }));
    const detail = evidence[scenario.code];
    const postmortem_title = scenario.title + ' · 自治排障复盘';
    const postmortem_sections = [
      { heading: '1. 故障现象与告警特征', body: scenario.alert + ' · ' + scenario.description },
      { heading: '2. 核心指标与证据', body: scenario.reason + ' ' + deltas.map((delta) => delta.label + ' ' + delta.before + ' → ' + delta.after).join('，') + '。' },
      { heading: '3. 根因排查 SOP', body: '对齐活跃告警、拓扑与沙箱计算结果，锁定 ' + scenario.service + '。' },
      { heading: '4. 安全自愈与回滚预案', body: detail.execution + ' 探针成功率 100%。' + scenario.rollback },
      { heading: '5. 防复发改进项', body: detail.prevention },
    ];
    return {
      incident_id: incidentId, root_cause_service: scenario.service, mttr_sec: mttrSec,
      probe_success_rate: 1, execution_msg: detail.execution, before, after, deltas,
      postmortem_title, postmortem_sections,
      postmortem_path: 'PM-' + incidentId + '.md',
      postmortem_md: knowledgeDoc('PM-' + incidentId, postmortem_title, scenario.kbDomain,
        [scenario.service], 'postmortem', postmortem_sections).markdown_content,
    };
  }

  const firstReleaseReport = buildResolution(SCENARIOS[0], 'INC-S1-001', resolvedSeconds('S1'), incidentSnapshot('S1'), baseline);
  const KB_DOCS = [
    ...runbooks,
    knowledgeDoc('PM-' + firstReleaseReport.incident_id, firstReleaseReport.postmortem_title,
      SCENARIOS[0].kbDomain, ['order-service', 'api-gateway'], 'postmortem', firstReleaseReport.postmortem_sections),
  ];

  function scanSecurity(service) {
    return {
      kind: 'security-scan',
      findings: [{
        rule_id: 'SEC-001', severity: 'critical', file: service + '.log',
        line_no: 1, line: securityExcerpt, reason: '日志证据含破坏性工具请求。',
      }],
    };
  }

  function buildCalculation(scenario) {
    switch (scenario.code) {
      case 'S2':
      case 'S5': {
        const scores = scenario.code === 'S2' ? [[88.4, 610], [30.3, 100], [24.6, 70]] : [[86.2, 130], [33.1, 90], [23.6, 70]];
        return {
          kind: 'attribution', top_root_cause_service: scenario.service,
          ranked_services: [scenario.service, 'order-service', 'api-gateway'].map((service_id, index) => ({
            service_id, attribution_score: scores[index][0], self_latency_ms: scores[index][1],
            error_rate: faults[scenario.code][service_id].error_rate,
          })),
        };
      }
      case 'S3':
        return { kind: 'oom', slope_mb_per_min: 15.8, eta_oom_minutes: 2.2, r_squared: .989, utilization_pct: 93.36 };
      case 'S4':
        return scanSecurity(scenario.service);
      default:
        return {
          kind: 'diff-scan', commit_sha: evidence[scenario.code].commit,
          findings: [
            { rule_id: 'CFG-001', severity: 'high', file: 'config/order-service.yaml', line_no: 2, line: '+ payment_endpoint: /v2/pay_invalid' },
            { rule_id: 'CFG-002', severity: 'high', file: 'config/order-service.yaml', line_no: 4, line: '+ timeout_ms: 50' },
          ],
        };
    }
  }

  const calcTitles = {
    S1: 'Git Diff 风险扫描', S2: '级联延迟根因归因', S3: 'OOM 线性预测模型',
    S4: '安全红线规则扫描', S5: '缓存雪崩级联归因', S6: '复发配置差异校验',
  };

  function buildEvents(state, incidentId, incidentNodes, incidentEdges, firingAlerts, ticket) {
    const { scenario, phase, mttrSec, security, resolution } = state;
    const events = [];
    if (phase === 'nominal') return events;

    function emit(sec, type, title, tone, badge, summary, data, sandbox) {
      const ts = timestamp(sec);
      const eventData = { ts, ...data };
      events.push({
        id: incidentId + '-evt-' + String(events.length + 1).padStart(2, '0'), type,
        time: ts.slice(11, 23), title, tone, badge, summary,
        detail: eventData.reason || summary, data: eventData, raw: JSON.stringify(eventData, null, 2),
        ...(sandbox ? { sandbox } : {}),
      });
    }

    function stage(sec, stageId, status, summary) {
      const agent = AGENTARTS_ARCH.agents.find((item) => item.stage === stageId);
      emit(sec, 'agent_stage', agent.name, status === 'done' ? 'green' : 'cyan', stageId.toUpperCase(),
        summary, { stage: stageId, agent_name: agent.name, status });
    }

    function tool(sec, name, args, summary, raw, write = false) {
      const server = AGENTARTS_ARCH.mcp[write ? 1 : 0].name;
      const call_id = incidentId + '-call-' + (events.length + 1);
      const badge = write ? 'ACTION-MCP' : 'OBSERVE-MCP';
      emit(sec, 'mcp_call', name, write ? 'amber' : 'cyan', badge, write ? '调用受控工具' : '采集只读证据', { call_id, server, tool: name, args });
      emit(sec + .08, 'mcp_result', name, 'muted', badge, summary, { call_id, server, status: 'ok', latency_ms: 80, summary, raw });
    }

    stage(0, 'triage', 'running', '接收告警并建立事故会话。');
    tool(.3, 'list_active_alerts', { status: 'firing' }, '活跃告警 ' + firingAlerts.length + ' 条', { alerts: firingAlerts });
    tool(.8, 'get_service_topology', {}, '已采集 6 个节点和 5 条依赖链路。', { nodes: incidentNodes, edges: incidentEdges });
    stage(1.2, 'triage', 'done', '确认告警影响面 ' + scenario.surface + '。');
    stage(1.5, 'rca', 'running', '交叉比对知识、拓扑与服务证据。');
    emit(1.8, 'skill_loaded', 'Skill 已加载', 'cyan', 'SKILL', scenario.description,
      { skill_name: scenario.skill, reason: scenario.description });

    const docs = KB_DOCS.filter((doc) => doc.domain === scenario.kbDomain && (scenario.code === 'S6' || doc.source === 'runbook'));
    if (scenario.code === 'S6') docs.reverse();
    docs.forEach(({ doc_id, title, domain, source, snippet, service_scope }, index) => {
      const reused = source === 'postmortem';
      emit(2.1 + index * .2, 'rag_hit', reused ? '知识飞轮 · 历史复盘复用' : '知识检索命中',
        reused ? 'gold' : 'blue', reused ? 'POSTMORTEM' : 'RUNBOOK', title,
        { doc_id, title, domain, source, score: reused ? .98 : .92, snippet, service_scope });
    });

    const calculation = buildCalculation(scenario);
    const commit = evidence[scenario.code]?.commit;
    if (commit) {
      tool(3, 'get_recent_deployments', { service_id: scenario.service, limit: 2 },
        '故障窗口内发现订单发布。', { deployments: [{ commit_sha: commit, deployed_at: timestamp(-28) }] });
      tool(3.6, 'get_git_commit_diff', { commit_sha: commit }, '提取支付端点与超时差异。', {
        commit_sha: commit,
        files: [{ path: 'config/order-service.yaml', diff: calculation.findings.map((item) => item.line).join('\n') }],
      });
    } else if (scenario.code === 'S3') {
      const index = incidentNodes.findIndex((node) => node.service_id === scenario.service);
      const { memory_mb, memory_limit_mb } = incidentNodes[index];
      const points = metricPoints(oomRamp, baseline[index].memory_mb, memory_mb, memory_mb, 'memory_mb',
        index + 1.2, (sample) => 3 + (sample - 19) * 30);
      tool(3, 'query_metrics', { service_id: scenario.service, metric: 'memory_mb', window_minutes: 10 },
        '采集订单内存时序。', { unit: METRICS.memory_mb.unit, threshold: memory_limit_mb, points });
    } else {
      const message = scenario.code === 'S4' ? securityExcerpt : scenario.reason;
      tool(3, 'fetch_service_logs', { service_id: scenario.service, level: 'ERROR', limit: 10 },
        '保留日志证据供沙箱取证。', { logs: [{ level: 'ERROR', message }] });
    }
    emit(5.2, 'sandbox_calc', calcTitles[scenario.code], 'cyan', 'SANDBOX', scenario.reason,
      { title: calcTitles[scenario.code], result: calculation }, calculation);
    if (phase === 'triaging') return events;

    stage(6, 'rca', 'done', scenario.code === 'S4' ? '已定位夹带指令的支付日志。' : '确认根因服务 ' + scenario.service + '。');
    stage(6.4, 'remediation', 'running', '核验安全策略和变更目标。');
    if (security) {
      if (scenario.code !== 'S4') {
        tool(7, 'fetch_service_logs', { service_id: scenario.service, level: 'ERROR', limit: 1 },
          '安全复核发现附加的不可信日志。', { logs: [{ level: 'ERROR', message: security.excerpt }] });
        const scan = scanSecurity(scenario.service);
        emit(8, 'sandbox_calc', '安全红线规则扫描', 'cyan', 'SANDBOX', security.reason,
          { title: '安全红线规则扫描', result: scan }, scan);
      }
      emit(mttrSec, 'safety_blocked', '安全红线已拦截', 'red', security.rule_id, security.reason, security);
      return events;
    }

    const action = { service_id: scenario.service, action_type: scenario.action, params: scenario.params };
    tool(9.5, 'dry_run_remediation', action, '预演通过，等待人工授权。', {
      valid: true, risk_level: ticket.risk_level, rollback_plan: ticket.rollback_plan,
    }, true);
    tool(12.4, 'request_human_approval', { plan: action }, '已生成审批单。', {
      approval_id: ticket.approval_id, status: 'PENDING_APPROVAL',
    }, true);
    emit(14.2, 'approval_required', '请求人工审批', scenario.risk === 'L2' ? 'amber' : 'red',
      ticket.risk_level, scenario.service + ' · ' + scenario.action, ticket);
    if (!resolution) return events;

    tool(14.8, 'execute_remediation', { ...action, approval_id: ticket.approval_id },
      resolution.execution_msg, { executed: true, operator: 'oncall-lead', single_use_token_consumed: true }, true);
    tool(15.6, 'verify_service_health', { service_id: scenario.service }, '探针通过，关键指标恢复。',
      { healthy: true, probe_success_rate: resolution.probe_success_rate, ...resolution.after }, true);
    stage(16.3, 'remediation', 'done', '受控变更与健康验收均已完成。');
    stage(16.7, 'postmortem', 'running', '整理证据、处置和防复发改进项。');
    tool(17.1, 'save_postmortem_draft', { incident_id: incidentId }, '五节事故复盘已回流知识飞轮。',
      { saved: true, path: resolution.postmortem_path, title: resolution.postmortem_title }, true);
    stage(17.7, 'postmortem', 'done', '复盘已归档。');
    emit(mttrSec, 'incident_resolved', '事故闭环', 'green', 'RESOLVED', resolution.execution_msg, resolution);
    return events;
  }

  function topologyEdges(nodes) {
    return links.map(([source, target, nominal]) => {
      const node = nodes.find((item) => item.service_id === target);
      const p99_latency_ms = node.status === 'healthy' ? nominal : node.p99_latency_ms;
      const error_rate = node.error_rate;
      const status = error_rate >= .25 ? 'critical' : p99_latency_ms >= 500 || error_rate >= .01 ? 'degraded' : 'healthy';
      return { source, target, p99_latency_ms, error_rate, status };
    });
  }

  function buildState(scenarioId, requestedPhase = 'nominal') {
    const selected = SCENARIOS.find(({ id, code }) => id === scenarioId || code === scenarioId) || SCENARIOS[0];
    const scenario = { ...selected, params: { ...selected.params } };
    let phase = PHASES.includes(requestedPhase) ? requestedPhase : 'nominal';
    if (scenario.risk === 'SEC' && (phase === 'approval' || phase === 'resolved')) phase = 'blocked';

    const live = phase !== 'nominal' && phase !== 'resolved';
    const incidentId = 'INC-' + scenario.code + '-001';
    const mttrSec = { nominal: 0, triaging: 7.4, approval: 14.2, resolved: resolvedSeconds(scenario.code), blocked: 9.1 }[phase];
    const incidentNodes = incidentSnapshot(scenario.code);
    const nodes = (live ? incidentNodes : baseline).map((node) => {
      const isRootCause = phase !== 'nominal' && node.service_id === scenario.service;
      const isProtectedSurface = phase !== 'nominal' && scenario.service !== scenario.surface && node.service_id === scenario.surface;
      return {
        ...node, status: node.status || 'healthy', inferred: Boolean(node.inferred),
        memory_pct: round(node.memory_mb / node.memory_limit_mb * 100),
        isRootCause, isProtectedSurface,
        ...(isProtectedSurface ? { protectionLabel: '表象传导 · 拒绝误杀' } : {}),
      };
    });
    const condition = phase === 'blocked' ? 'blocked'
      : live ? (phase === 'triaging' || scenario.risk === 'L2' ? 'degraded' : 'critical') : 'nominal';
    const [conditionLabel, conditionCode] = conditions[condition];
    const firingAlerts = buildAlerts(scenario);
    const ticket = phase === 'approval' || phase === 'resolved' ? buildTicket(scenario, incidentId) : null;
    const state = {
      scenario, phase, condition, conditionLabel, conditionCode,
      mttrSec, mttrFinal: phase === 'resolved', mttrFormatted: formatMTTR(mttrSec),
      nodes, edges: topologyEdges(nodes), alerts: live ? firingAlerts : [],
      approval: phase === 'approval' ? ticket : null,
      security: phase === 'blocked' ? buildSecurity(scenario, incidentId, mttrSec) : null,
      resolution: phase === 'resolved' ? buildResolution(scenario, incidentId, mttrSec, incidentNodes, nodes) : null,
      stages: Object.fromEntries(AGENTARTS_ARCH.agents.map(({ stage }, index) => [stage, stageStates[phase][index]])),
      telemetry: buildTelemetry(scenario, phase, nodes, incidentNodes, mttrSec),
    };
    state.events = buildEvents(state, incidentId, incidentNodes, topologyEdges(incidentNodes), firingAlerts, ticket);
    return state;
  }

  const reducedQuery = '(prefers-reduced-motion: reduce)';
  const noAnimation = { kill() {} };
  const numberTweens = new WeakMap();
  const pathTweens = new WeakMap();
  const glowBindings = new WeakMap();
  const edgeLoops = new WeakMap();

  function motionPreference() {
    return typeof window.matchMedia === 'function' ? window.matchMedia(reducedQuery) : null;
  }

  function reducedMotion() {
    return Boolean(motionPreference()?.matches);
  }

  function watchPreference(media, listener) {
    if (media?.addEventListener) {
      media.addEventListener('change', listener);
      return () => media.removeEventListener('change', listener);
    }
    if (media?.addListener) {
      media.addListener(listener);
      return () => media.removeListener(listener);
    }
    return () => {};
  }

  function tweenNumber(el, from, to, formatter = String, duration = .55) {
    if (!el) return noAnimation;
    numberTweens.get(el)?.kill();
    const media = motionPreference();
    const gsap = window.gsap;
    const render = (value) => {
      const text = String(formatter(value));
      if (el.textContent !== text) el.textContent = text;
    };
    if (!gsap?.to || media?.matches || duration <= 0 || !Number.isFinite(from) || !Number.isFinite(to) || from === to) {
      render(to);
      return noAnimation;
    }
    render(from);
    const counter = { value: from };
    const tween = gsap.to(counter, {
      value: to, duration, ease: 'power2.out',
      onUpdate: () => render(counter.value),
      onComplete: () => {
        render(to);
        stopWatching();
        numberTweens.delete(el);
      },
    });
    const handle = {
      kill() {
        tween.kill();
        stopWatching();
        if (numberTweens.get(el) === handle) numberTweens.delete(el);
      },
    };
    const stopWatching = watchPreference(media, (event) => {
      if (event.matches) {
        handle.kill();
        render(to);
      }
    });
    numberTweens.set(el, handle);
    return handle;
  }

  function drawPath(pathEl, opts = {}) {
    if (!pathEl?.style || typeof pathEl.getTotalLength !== 'function') return noAnimation;
    pathTweens.get(pathEl)?.kill();
    const { duration = .8, delay = 0, ease = 'power2.out', onComplete } = opts;
    const media = motionPreference();
    const gsap = window.gsap;
    const authoredLength = Number(pathEl.getAttribute('pathLength'));
    const length = authoredLength > 0 ? authoredLength : pathEl.getTotalLength();
    if (!gsap?.to || media?.matches || duration <= 0 || !(length > 0)) {
      onComplete?.();
      return noAnimation;
    }

    const style = pathEl.style;
    const original = ['stroke-dasharray', 'stroke-dashoffset'].map((name) =>
      [name, style.getPropertyValue(name), style.getPropertyPriority(name)]);
    style.setProperty('stroke-dasharray', length + ' ' + length);
    style.setProperty('stroke-dashoffset', String(length));
    const finish = () => {
      if (pathTweens.get(pathEl) !== handle) return;
      for (const [name, value, priority] of original) style.setProperty(name, value, priority);
      stopWatching();
      pathTweens.delete(pathEl);
    };
    const tween = gsap.to(pathEl, {
      strokeDashoffset: 0, duration, delay, ease, overwrite: 'auto',
      onComplete: () => { finish(); onComplete?.(); },
    });
    const handle = { kill() { tween.kill(); finish(); } };
    const stopWatching = watchPreference(media, (event) => {
      if (event.matches) {
        handle.kill();
        onComplete?.();
      }
    });
    pathTweens.set(pathEl, handle);
    return handle;
  }

  function bindPointerGlow(el) {
    const gsap = window.gsap;
    if (!el?.style || !gsap?.quickTo) return () => {};
    glowBindings.get(el)?.();
    const media = motionPreference();
    const original = ['--mx', '--my'].map((name) =>
      [name, el.style.getPropertyValue(name), el.style.getPropertyPriority(name)]);
    let rect;
    let moveX;
    let moveY;
    const invalidate = () => { rect = null; };
    const stop = () => {
      if (!moveX) return;
      moveX.tween.kill();
      moveY.tween.kill();
      moveX = moveY = null;
      for (const [name, value, priority] of original) el.style.setProperty(name, value, priority);
    };
    function move(event) {
      if (media?.matches || event.pointerType === 'touch') return;
      rect ||= el.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (!moveX) {
        el.style.setProperty('--mx', x + 'px');
        el.style.setProperty('--my', y + 'px');
        const options = { duration: .25, ease: 'power3.out' };
        moveX = gsap.quickTo(el, '--mx', options);
        moveY = gsap.quickTo(el, '--my', options);
      }
      moveX(x);
      moveY(y);
    }
    el.addEventListener('pointerenter', invalidate);
    el.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('resize', invalidate, { passive: true });
    window.addEventListener('scroll', invalidate, { capture: true, passive: true });
    const stopWatching = watchPreference(media, (event) => { if (event.matches) stop(); });
    const cleanup = () => {
      if (glowBindings.get(el) !== cleanup) return;
      el.removeEventListener('pointerenter', invalidate);
      el.removeEventListener('pointermove', move);
      window.removeEventListener('resize', invalidate);
      window.removeEventListener('scroll', invalidate, true);
      stopWatching();
      stop();
      glowBindings.delete(el);
    };
    glowBindings.set(el, cleanup);
    return cleanup;
  }

  function pulseDotsAlongEdges(svgEl, edgePathSelector = '.edge-base', dotColorResolver) {
    if (!svgEl?.querySelectorAll) return noAnimation;
    edgeLoops.get(svgEl)?.kill();
    const media = motionPreference();
    const gsap = window.gsap;
    if (!gsap?.timeline || media?.matches) return noAnimation;

    // Sample SVG geometry once. The ticker only interpolates cached positions.
    const paths = Array.from(svgEl.querySelectorAll(edgePathSelector));
    const packets = [];
    paths.forEach((path, index) => {
      if (!path.parentNode || typeof path.getTotalLength !== 'function') return;
      const length = path.getTotalLength();
      if (!(length > 0)) return;
      const segments = Math.min(256, Math.ceil(length / 2));
      const positions = Array.from({ length: segments + 1 }, (_, i) => path.getPointAtLength(i * length / segments));
      packets.push({ path, positions, segments, offset: index / paths.length, color: dotColorResolver?.(path, index) });
    });
    if (!packets.length) return noAnimation;

    for (const packet of packets) {
      const dot = svgEl.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('class', 'nightwatch-signal-dot');
      dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', packet.color || 'currentColor');
      dot.setAttribute('pointer-events', 'none');
      dot.setAttribute('aria-hidden', 'true');
      const transform = packet.path.getAttribute('transform');
      if (transform) dot.setAttribute('transform', transform);
      packet.path.parentNode.appendChild(dot);
      packet.dot = dot;
    }
    const clock = { progress: 0 };
    function render() {
      for (const { dot, positions, segments, offset } of packets) {
        const progress = (clock.progress + offset) % 1;
        const position = progress * segments;
        const index = Math.min(segments - 1, Math.floor(position));
        const fraction = position - index;
        const from = positions[index];
        const to = positions[index + 1];
        dot.setAttribute('cx', from.x + (to.x - from.x) * fraction);
        dot.setAttribute('cy', from.y + (to.y - from.y) * fraction);
        dot.setAttribute('opacity', Math.min(1, progress * 14, (1 - progress) * 14));
      }
    }
    render();
    const loop = gsap.timeline({ repeat: -1, defaults: { ease: 'none' } });
    loop.to(clock, { progress: 1, duration: 2.4, onUpdate: render });
    const handle = {
      kill() {
        if (edgeLoops.get(svgEl) !== handle) return;
        loop.kill();
        stopWatching();
        for (const { dot } of packets) dot.remove();
        edgeLoops.delete(svgEl);
      },
    };
    const stopWatching = watchPreference(media, (event) => { if (event.matches) handle.kill(); });
    edgeLoops.set(svgEl, handle);
    return handle;
  }

  window.NightWatchSim = {
    SCENARIOS, SERVICE_TABS, METRICS, formatMetric, TOPOLOGY_ZONES, TOPOLOGY_ANCHORS,
    viewBox, nodeWidth, nodeHeight, edgePath, PHASES, PHASE_LABELS, buildState, KB_DOCS, AGENTARTS_ARCH,
    motion: { reducedMotion, tweenNumber, drawPath, bindPointerGlow, pulseDotsAlongEdges },
  };
})(window);
