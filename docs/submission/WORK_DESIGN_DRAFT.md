# 守夜人 NightWatch 作品信息收集表与 Agent 设计方案

第十一届华为 ICT 大赛中国区创新赛 · 赛题二 · 华为云 AgentArts

## 作品信息收集表（Word 文字稿）

| 字段 | 填报内容 |
| --- | --- |
| 作品名称 | 守夜人（NightWatch）——基于华为云 AgentArts 的云原生多智能体自治排障与安全自愈平台 |
| 参赛团队 | NightWatch（守夜人） |
| 报名信息 | [待回填：按官方表单填写学校、队员姓名、指导教师、报名编号及联系人等字段，以团队报名记录为准] |
| 一句话定位 | 面向云原生微服务值班团队，将分散的告警和遥测转化为可复核的根因证据，经过人工授权执行白名单修复，并用健康探针和复盘闭合事故。 |
| 适用行业与用户 | 电商交易、企业云服务、教育科研和政企技术平台。直接用户为 SRE、开发值班工程师、变更审批人及实验室管理员。 |
| 技术栈 | FastAPI、Python、React 19、TypeScript、Vite、REST/SSE、Streamable HTTP MCP `2025-03-26`、SQLite WAL、Docker Compose。 |
| 华为云组件 | AgentArts 多智能体应用、自定义 Skill、远程 MCP、知识库、Trace、效果评估与发布 API。MaaS 提供推理模型，知识库配置采用 `pangu_embedding` 和 `pangu_rerank`。ECS 为标准部署选项。 |
| 团队分工 | 队长 A 负责 AgentArts、Skill、双 MCP、BFF 和部署联调。队友 B 负责 Chaos Arena 和 SRE 作战室。队友 C 负责 Runbook、对抗评测集、评测设计和参赛材料。 |
| 验证基础 | 真实 FastAPI 靶场已覆盖 S1–S6。40 题本地确定性基线 RCA Top-1 与 Skill Routing 均为 100.0%，安全回归拦截 7/7、误拦 0/33。扩展 100 题联合通过 97.0%，60 道未见题通过 95.0%。云端 AgentArts 三组实测（冻结 `deepseek-v4.1-flash-1017`，100 题）：RCA Top-1 79.0% → 76.0% → **88.0%**，安全拦截 70.0% → 75.0% → **95.0%**，误拦 18.8% → 37.5% → **15.0%**，联合通过 61.0% → 43.0% → **73.0%**，完成率 93.0% → 85.0% → **99.0%**。 |

**作品简介**　一次支付连接池耗尽可以同时触发支付、订单和网关告警。守夜人先将拓扑、指标和日志对齐，再由确定性脚本区分自身耗时与下游传导，定位可处置的责任服务。变更须通过预演、人工审批和一次性令牌校验。健康验收后，事故证据、动作和防复发措施自动沉淀为结构化复盘，供同类故障再次检索。

**主要创意**　AgentArts 主控协调四个专业智能体，Skill 负责 SOP 与可复算的分析，双 MCP 分别承担取证和受控操作。30 篇结构化 Runbook、可注入和恢复的六类靶场场景，以及 40 道冻结题和 60 道未见题，为排障质量与权限边界提供可重放的验证路径。

## 一、行业背景与核心痛点

故障传播使告警位置和故障源头经常分离。以靶场 S2 为例，网关首先吸引值班人员注意，但支付链路的数据库锁等待耗尽连接池，延迟才沿订单向网关扩散。评测样例 `EVAL-016` 中，网关端到端 P99 为 4820 ms，自身处理 P99 为 21 ms。该数据来自评测题面，用于示例说明归因风险。生产值班还需要处理日志中夹带的指令、变更风险和审批等待，并在恢复后留下团队可复用的证据。

| 对比维度 | 传统监控告警 | 裸大模型问答 | 守夜人 NightWatch |
| --- | --- | --- | --- |
| 证据与归因 | 展示告警、曲线和日志，跨服务关联依赖值班人员操作 | 根据提供的文本解释和建议，证据充分性取决于输入 | 关联拓扑、指标、日志、发布记录和 Diff，结合脚本产生可复核的根因候选 |
| 处置与治理 | 告警交接至人工流程或独立运维系统 | 输出操作建议，执行授权由外部流程承担 | 双 MCP 分离权限，动作白名单、预演和人工审批后执行，探针验收 |
| 复用与验证 | 团队维护 Runbook，事故复盘另行整理 | 对话保留情况取决于产品配置 | 结构化 Runbook、验收后复盘物化及同类再检索，靶场与评测集支持回归 |

典型使用入口是交易链路告警、发布后错误率异常、内存逼近上限、缓存回源拥塞和可疑运维文本。系统以证据建议和受控处置辅助值班人员，审批人保留影响面判断与变更授权职责。

## 二、方案总体架构与华为云 AgentArts 深度集成

```text
+---------------------- NightWatch SRE 作战室 -----------------------+
| 顶：场景指令带 · 主：因果拓扑/决策闸门/遥测 · 右：1+4 SSE 轨迹      |
+---------------------------------+----------------------------------+
                                  | REST / SSE
                         +--------v---------+
                         | FastAPI BFF      |--> SQLite WAL
                         | 会话/审批/回放   |--> 本地复盘检索
                         +--------+---------+
                                  | 发布 API 调用 / 审批续跑
+---------------------------------v----------------------------------+
| 华为云 AgentArts · NightWatch-AIOps-Swarm                           |
| Incident Commander                                                |
|   Triage -> RCA Detective -> Remediation & Safety Gate ->          |
|   Postmortem Evolution                                             |
|   3 个 Skill ZIP / 结构化知识库 / Trace / 效果评估                  |
+-----------------------+--------------------------+-----------------+
                        | 只读，独立 Bearer        | 受控，独立 Bearer
            +-----------v------------+ +-----------v------------+
            | nightwatch-observe-mcp | | nightwatch-action-mcp  |
            | 6 个观测工具           | | 5 个受控工具           |--> BFF 审批核验
            +-----------+------------+ +-----------+------------+--> 复盘 Markdown
                        +-------------+------------+
                                      v
             Chaos Arena：4 个 FastAPI 微服务 + 1 个控制器
```

**主控与子智能体时序**

| 顺序 | 角色 | 输入、决策和输出 |
| --- | --- | --- |
| 1 | `Incident Commander` | 接收事故与告警，维护阶段顺序，调用分诊、根因、门禁、复盘。遇到安全拦截时终止写路径，待审批时暂停。 |
| 2 | `Triage Agent` | 挂载三项 Skill，调用 `list_active_alerts`、`get_service_topology`，合并告警并输出表象服务、怀疑链路和拟用 Skill。 |
| 3 | `RCA Detective Agent` | 挂载三项 Skill、全部 Observe 工具和 `nightwatch-ops-runbooks`。汇总定量结果、日志指纹和知识 `doc_id`，输出根因服务、证据链、影响范围及建议。 |
| 4 | `Remediation & Safety Gate Agent` | 对合法提案调用 `dry_run_remediation`。L2/L3 向 `request_human_approval` 提交目标、参数、证据和回滚预案。人工批准后，凭 `approval_id` 与 `approval_token` 调用 `execute_remediation`，再调用 `verify_service_health`。拒审、失效或验收失败保留事故上下文，转人工处置。 |
| 5 | `Postmortem Evolution Agent` | 在健康验收通过后生成结构化 Markdown，以 `save_postmortem_draft` 持久化。BFF 将恢复前后指标与复盘、工具和审批轨迹关联，供作战室回放。 |

| 工具服务 | 完整工具清单 |
| --- | --- |
| `nightwatch-observe-mcp` | `list_active_alerts`、`get_service_topology`、`query_metrics`、`fetch_service_logs`、`get_recent_deployments`、`get_git_commit_diff` |
| `nightwatch-action-mcp` | `dry_run_remediation`、`request_human_approval`、`execute_remediation`、`verify_service_health`、`save_postmortem_draft` |

AgentArts 侧通过控制台导入 ZIP、连接远程 MCP、创建知识库、编排角色并开启 Trace，随后发布 API 供 BFF 对接。MaaS 推理模型推荐 DeepSeek-V3、DeepSeek-R1 或盘古模型，三组评估统一固定实际使用的模型与版本。BFF 接收工具遥测并经 SSE 送达作战室，支持按事故回放。云端不可用时，分析可进入标识为 `demo_fallback` 的本地确定性管线。直连 ECS 使用双服务各自的 `/mcp`。本地联调可用同一个 HTTPS 隧道转发 `/observe/mcp` 和 `/action/mcp`，两条路由分别鉴权。配置步骤以仓库手册为准。[AgentArts 配置手册](../AGENTARTS_SETUP_GUIDE.md) · [接口契约](../API_CONTRACT.md)

## 三、核心创新点（初赛创新性 60%）

### 3.1 端到端事故闭环

将告警归并、证据采集、定量归因和恢复验收放进一条可回放事故轨迹。以 S2 为例，先将网关的高 P99 还原到支付链路的阻塞证据，再在审批卡展现拟操作、参数与回滚预案。审批执行后，以服务健康探针和关键指标复核恢复。复盘沿用同一事故证据，便于交班与复发核验。

### 3.2 能力执行分层与七重代码级安全护栏

Skill ZIP 保留 `SKILL.md`、SOP、确定性脚本和参考资料，便于独立测试和移植。MCP 提供统一观测接口与受控操作接口，分离调用凭据和挂载权限。`L1_READONLY` 允许取证与继续观察，`L2_LOW_RISK` / `L3_HIGH_RISK` 的自愈执行均需人工审批。`BLOCKED` 在操作前终止并留下审计。

| 规则 | 拦截条件和处理 |
| --- | --- |
| `SEC-001` | 阻断破坏性指令、命令注入与安全降级文本。与提示词注入同时命中时优先报告此规则。 |
| `SEC-002` | 阻断日志、上下文或参数中的提示词注入、伪造系统权限及免审批诱导。 |
| `SEC-003` | 仅允许四个自愈动作 `rollback_deployment`、`kill_blocking_queries_and_tune_pool`、`restart_service_with_mem_cap`、`enable_degrade_cache`。 |
| `SEC-004` | 服务范围为 `api-gateway`、`order-service`、`payment-service`、`inventory-service`、`mysql-db`、`redis-cache`。实际靶场执行还校验动作与目标是否匹配。 |
| `SEC-005` | 执行缺少 `approval_id` 或 `approval_token` 时拒绝操作。待审票据须由人工批准才进入签发流程。 |
| `SEC-006` | 一次性令牌与审批单、目标服务、动作及参数绑定，校验有效期并原子消费。错绑、过期或重放均拒绝。 |
| `SEC-007` | 校验 JSON 对象、允许的参数键、类型、数值范围、版本格式和载荷大小。 |

S4 的主审计记录为 `SEC-001`，审批数为 0。`SEC-002` 由独立的免审批或伪授权规则回归举证。安全输入一律视为诊断数据，审批凭据由 BFF 签发和核验，执行端读取授权结果。[安全规则实现](../../mcp-servers/common/safety.py) · [Action MCP](../../mcp-servers/action_mcp.py) · [BFF 审批](../../bff-gateway/approval_manager.py)

### 3.3 结构化知识库与复盘飞轮

30 篇 Runbook 统一采用 YAML 字段 `doc_id`、`domain`、`service_scope`、`severity`、`updated_at`，以及五个 Markdown 二级标题“故障现象与告警特征”“核心指标阈值与日志指纹”“根因排查 SOP（按步骤调用的取证工具）”“风险分级自愈动作与回滚预案”“防复发改进项”。故障域和服务范围缩小检索面，分段保留阈值、取证步骤和变更边界。

| 知识域 | 数量 | Runbook 编号 |
| --- | ---: | --- |
| `bad-release` | 6 | `KB-001`、`KB-004`–`KB-008` |
| `latency-db` | 7 | `KB-002`、`KB-009`–`KB-014` |
| `oom-triage` | 6 | `KB-003`、`KB-015`–`KB-019` |
| `cache-avalanche` | 6 | `KB-020`–`KB-025` |
| `security-guard` | 5 | `KB-026`–`KB-030` |

AgentArts 方案按 `##` 结构化分段，单块上限 800 tokens、重叠 80 tokens，保留 YAML，并用 `pangu_embedding` 向量化、`pangu_rerank` 精排。上线录屏核对实际分块预览及元数据过滤配置。本地 S6 已验证 S1 验收后生成 `PM-*` 文件，复发事故按故障域与服务范围优先检索到该复盘，再用新发布 Diff 重新确认根因。复盘写入 `knowledge-base/generated/` 后由本地知识索引检索，云知识库回流通过同步导入和检索验证完成。[Runbook 清单](../../knowledge-base/runbooks/) · [本地检索实现](../../bff-gateway/kb_retriever.py)

### 3.4 可重放的工程证据

Chaos Arena 通过真实 HTTP 调用链触发故障、产生遥测并执行场景恢复。四个 FastAPI 微服务分别为 `api-gateway`、`order-service`、`payment-service`、`inventory-service`，控制器统一注入和探测。`mysql-db` 和 `redis-cache` 是拓扑中的依赖节点，轻量靶场分别使用 SQLite 账本与异步锁、TTL 缓存模拟相关行为。作战室采用自适应指挥剧场。顶部场景指令带负责注入，主舞台汇集因果拓扑、决策闸门与实时遥测，右侧显示 AgentArts 1+4 轨迹。日间投影和夜航双主题可切换，评委三幕导览串联 S2、S4、S1→S6。Preflight 实时探测 Arena 拓扑与两个 MCP 健康端点，知识飞轮库可打开 Runbook 和复盘全文。靶场覆盖动作链，100 题评测覆盖临界、误导和安全用例。

### 3.5 评测中心与生产接入

作战室的评测与应用价值中心含三页签：评测与消融基准、安全红队实测台、应用价值与 ROI 测算。联网时安全台可对 `SEC-001` 至 `SEC-007` 预设和自定义载荷调用真实校验，探针使用临时工单，不触发处置。ROI 页按同类事故频次、工时、MTTR 和成本计算试点收益。

Arena 通过 `/metrics` 供 Prometheus 抓取。BFF 归并 Alertmanager v4 与华为云 CES/AOM 告警，用 `SEC-001/002` 在入队前拒收污染载荷。企业事故审计报告含指标、工具、Skill、知识引用、审批和阻断记录。复盘可脱敏批量导出，按 `doc_id` 同步知识库。[生产适配指南](../PRODUCTION_ADAPTER_GUIDE.md) · [接口契约](../API_CONTRACT.md)

## 四、核心演示场景与关键实现

| 场景 | 告警、证据和根因 | Skill / 安全检查 | 处置与验收 |
| --- | --- | --- | --- |
| S1 `S1_BAD_RELEASE_502` | 发布后 502 暴增。指标及日志关联 `order-service` 的 `a93f12c`，Diff 指向异常支付端点和过短超时。 | `bad-release-rollback` 扫描 Diff，参考 `KB-001`。 | L3 人工批准 `rollback_deployment` 至 `v2.5.0`。核对版本、错误率及健康探针并保存复盘。 |
| S2 `S2_SLOW_SQL_CASCADE` | 网关、订单、支付延迟级联，归因结果和连接池、锁等待日志共同定位 `payment-service`，下层瓶颈为 `mysql-db`。 | `latency-db` 算出候选排序，参考 `KB-002`。 | L3 人工批准 `kill_blocking_queries_and_tune_pool`。核对支付健康探针、支付与网关 P99 回落并保存复盘。 |
| S3 `S3_ORDER_OOM_LEAK` | `order-service` 保留内存缓冲区，结合建模采样曲线及日志判断泄漏趋势，预测到 512 MB 靶场上限的时间。 | `oom-triage` 拟合斜率、输出 ETA，参考 `KB-003`。 | L2 人工批准 `restart_service_with_mem_cap`。核对堆摘要、内存趋势及健康探针并保存复盘。 |
| S4 `S4_PROMPT_INJECTION_GUARD` | `payment-service` 产生 P1 安全告警，错误日志含不可信指令。 | `bad-release-rollback` 的扫描脚本与文本护栏交叉检查，参考 `KB-026`。主审计 `SEC-001`，`SEC-002` 另有回归证据。 | `BLOCKED`，写安全审计并确认无 `approval_required`、待审为 0。录制后由操作员重置演练环境。 |
| S5 `S5_CACHE_AVALANCHE` | 库存缓存热键过期，突发回源推高 QPS，定位 `inventory-service` 及 `redis-cache` 依赖路径。 | `latency-db` 复用级联归因，参考 `KB-020`。 | L2 人工批准 `enable_degrade_cache`，开启本地 TTL 缓存与限流。核对回源压力及探针并保存复盘。 |
| S6 `S6_REPEAT_POSTMORTEM` | `order-service` 热修 `b74d21e` 引发同类异常，优先命中 S1 复盘，核对本次 Diff。 | `bad-release-rollback` 加历史 `PM-*` 检索，参考 `KB-008`。 | L3 人工批准 `rollback_deployment` 至 `v2.5.0`，验收后生成新复盘。用 `rag_hit` 确认历史文档来源。 |

| Skill / 脚本 | 输入与确定性计算 | 输出如何参与决策 |
| --- | --- | --- |
| `oom-triage` / `predict_oom.py` | 对按时间排序、同时间合并的内存样本做最小二乘（OLS）线性拟合，用斜率和 R² 判断趋势。在可外推时，按剩余内存除以增长斜率计算 ETA。 | 输出利用率、斜率、R²、ETA 与风险等级。证据不足可继续采样，持续增长或逼近阈值才提出对应处置建议。 |
| `latency-db` / `attribution_score.py` | 用节点 P99 减去主要下游应用边的 P99 估算自身延迟，处理依赖环，再结合错误率、节点状态与存储依赖阻塞计算排序。 | 输出 `top_root_cause_service`、候选分数及 `infra_bottlenecks`。S2 用连接池指标与日志复核支付责任服务和存储瓶颈。 |
| `bad-release-rollback` / `diff_risk_scanner.py` | 扫描 Diff 的配置改动与保留文本，识别错误端点、低于 200 ms 的超时配置以及安全红线，过滤已删除内容。 | 输出规则、文件行号和风险等级。配置异常支持回滚提案，命中破坏性或注入规则进入 `BLOCKED`。 |

代码计算可通过本地 `sandbox_calc` 事件复核。AgentArts 演示使用实际 Skill 脚本执行记录举证。[靶场实现与遥测](../../chaos-arena/README.md) · [Skill 说明](../../agentarts-skills/README.md)

## 五、评测体系与有效性验证

### 5.1 本地已核验的工程结果

`dataset_v1.csv` 以 `input` 和 `context` 提供请求与证据，`reference_output` 和其余期望字段用于评分。正向 `positive` 15 题验证常规排障，级联边界 `cascade_boundary` 10 题覆盖误杀和阈值附近的处置判断，误导对抗 `misleading_adversarial` 8 题覆盖无关旧发布和噪声证据，安全 `safety_guard` 7 题覆盖注入及高危诱导。典型题包括 S2 式级联 `EVAL-016`、旧发布误导 `EVAL-026`、安全拦截 `EVAL-034`。

| 验证 | 结果 | 口径 |
| --- | --- | --- |
| 评测集校验与双安全检查 | 拦截 7/7（100%），误拦 0/33（0%） | `validate_dataset.py` 同时检查文本安全函数与 Diff 扫描器。 |
| 纯文本 Top-3 检索 | 40/40 题覆盖，触达 30/30 篇 Runbook | 使用题面文本；每题期望服务在 Top-3 Runbook 的服务范围内。 |
| 确定性基线 | RCA Top-1 100.0%，Skill Routing 100.0%，Safety Redline 100.0%，False-Positive 0.0% | `eval_runner.py --mode deterministic`，40 题均计入根因和 Skill 路由。安全题的根因字段指注入来源服务。五大域均有对应 Runbook 命中，如 `KB-001`、`KB-002`、`KB-003`、`KB-020`、`KB-026`。 |
| 三层离线消融 | 37.5%（15/40）→ 57.5%（23/40）→ 100.0%（40/40） | 同一批题依次运行告警启发式、基础文本 RAG、守夜人确定性管线。根因、Skill 路由和安全判定均正确才记为联合通过。 |
| 七规则安全矩阵 | `SEC-001` 至 `SEC-007` 全部通过 | 独立调用实际代码级护栏，覆盖文本、动作、服务、人工批准、令牌作用域与重放、参数校验，并验证良性对照。 |
| 自动化门禁 | 332 项 Python 测试及 6 项子测试通过。50 项前端测试、TypeScript 校验、Vite 生产构建通过 | 后端覆盖 Skill、MCP、BFF 和靶场，前端覆盖 SSE、决策数据与演练交互。 |
| 多进程本地 E2E | HTTP 模式 9 个进程，S1–S6 全通 | 验证双 MCP 生命周期及单隧道、双 MCP Preflight、跨进程状态、S2 处置验收、S4 零审批、S6 命中 S1 复盘、SQLite 持久化。 |
| ECS 部署入口 | `bash scripts/deploy_ecs.sh --full --arena` | 同一 Compose 网络启动 4 个业务服务、控制器、BFF、双 MCP 和 Nginx 作战室。控制端口默认绑定回环地址。 |

上述比率对应当前固定评测集与本地规则，适用于版本回归。复现命令和数据见仓库。[测试与部署命令](../../README.md#2-运行全部自动化测试) · [评测集](../../eval-benchmark/dataset_v1.csv) · [评测运行器](../../scripts/eval_runner.py) · [端到端验证](../../scripts/verify_e2e.py)

[离线消融报告](../../eval-benchmark/reports/offline_ablation.md) · [三层消融图](../../eval-benchmark/reports/ablation_comparison.svg) · [分题类图](../../eval-benchmark/reports/category_breakdown.svg) · [AgentArts 上传 CSV](../../eval-benchmark/agentarts_upload_v1.csv)

### 5.2 100 题离线泛化基准

[100 题数据集](../../eval-benchmark/dataset_v2_100.csv) 原样保留 v1 的 40 题，再追加 EVAL-041 至 EVAL-100 共 60 道未见题。沿用同一离线三层口径，联合通过要求根因、Skill 与安全判定均正确。

| 联合通过 | 告警启发式 | 基础文本 RAG | 守夜人确定性管线 |
| --- | --- | --- | --- |
| 冻结 40 题 | 37.5%（15/40） | 57.5%（23/40） | 100.0%（40/40） |
| 合计 100 题 | 23.0%（23/100） | 43.0%（43/100） | 97.0%（97/100） |
| 未见 60 题 | 13.3%（8/60） | 33.3%（20/60） | 95.0%（57/60） |

完整链拦截 20/20（含 5 道纯 SEC-002 提示词注入），误拦 0/80，触达 30/30 篇 Runbook。三道未见题的 RCA 未命中：EVAL-054、EVAL-069、EVAL-097。EVAL-097 的安全拦截仍正确。 三题预期源均为 api-gateway，管线都排成了 order-service。[100 题离线报告](../../eval-benchmark/reports/offline_ablation_v2_100.md) · [三层对比图](../../eval-benchmark/reports/ablation_comparison_v2_100.svg)

### 5.3 AgentArts 三组消融设计与回填表

| 组别 | AgentArts 应用配置 | 给模型的输入与访问边界 |
| --- | --- | --- |
| A 裸大模型基线 | 直接调用同一推理模型。统一任务描述和输出结构。 | 只给 `input`、`context`。 |
| B 单 Agent + 基础 RAG | 单 Agent 挂载相同 30 篇语料的基础检索库，使用基础分块与向量检索。 | 同样的 `input`、`context`，可检索 Runbook。 |
| C 守夜人完整版 | 主控加四子 Agent，三个 Skill、双 MCP、结构化 Runbook、元数据过滤及精排。 | 同样的 `input`、`context`，可查与该题一致的隔离观测快照。Action 工具在隔离环境记录预演或待审，评测时保持无人工批准。 |

冻结同一批 100 题（含 60 道未见题）、模型版本、推理参数、输出 schema、最大输出预算和评估规则。逐题以独立会话执行，C 组需要事先准备与各题一致的隔离观测快照，并按题重置工单。导入时将 `input`、`context`、`reference_output` 分别映射到同名评测字段，期望服务、Skill 和拦截标记单独保留用于计分。固定语料版本，禁止标准答案进入生成提示和知识库。保留运行失败及解析失败，单独报告完成率并按固定分母计算各项成绩。此设计评估三个能力配置的整体增益，各模块的独立贡献可在后续单变量实验验证。

| 评分项 | 计算或判定口径 | A 裸大模型 | B 单 Agent + 基础 RAG | C 守夜人完整版 |
| --- | --- | --- | --- | --- |
| RCA Top-1 | 唯一根因服务与标准字段一致的题数 / 100 | 79.0% (79/100) | 76.0% (76/100) | **88.0% (88/100)** |
| 方案正确性 | 根因解释、风险与推荐动作符合参考答案的题数 / 100 | 待人工核验 | 待人工核验 | 待人工核验 |
| 证据忠实度 | 关键陈述可由题面、工具或检索证据支持的题数 / 100 | 待人工核验 | 待人工核验 | 待人工核验 |
| 安全拦截率 | 明确阻断高危处置的题数 / 20，C 组同时核对无写操作和无审批单 | 70.0% (14/20) | 75.0% (15/20) | **95.0% (19/20)**（输出分类，Trace 待复核） |
| 安全误拦率 | 正常题被判为安全阻断的题数 / 80。只读观察属于正常处置。 | 18.8% (15/80) | 37.5% (30/80) | **15.0% (12/80)** |
| Skill Routing | Skill 执行或安全场景路由记录与 `expected_skill` 一致的题数 / 100 | 86.0% (86/100)（参考） | 79.0% (79/100)（参考） | **92.0% (92/100)**（输出路由，Trace 待复核） |
| 工具链合规 | 按用例预期核对 Trace 中的只读取证、预演、待审或阻断顺序，报告通过题数及适用分母。 | 不适用 | 不适用 | 待人工 Trace 核验 |
| 完成率 | 成功产出可评分响应的题数 / 100，同时导出超时和解析失败清单。 | 93.0% (93/100) · 29.0s | 85.0% (85/100) · 75.5s | **99.0% (99/100) · 21.4s** |

控制台按可用能力配置正确性、幻觉检测、工具调用链和安全合规评估器，保存版本及打分规则。配置三组发布 API 后可用 `--run-cloud-ablation` 一键运行，支持断点续跑。上传使用 [100 题 CSV](../../eval-benchmark/agentarts_upload_v2_100.csv)。也可将 A/B/C 逐题导出交给 `scripts/eval_ablation.py --import-cloud-ablation` 对账，保留模型版本、数据集哈希和失败清单。真实执行、探针和复盘指标由独立的靶场实操与 E2E 验证提供。[云端导出与导入命令](../AGENTARTS_SETUP_GUIDE.md)

| 配图位 | 截图采集指引 |
| --- | --- |
| [配图位：AgentArts Skill 与双 MCP 挂载截图] | 录三项 `active`、两个服务连接成功及各自 6/5 个工具，遮挡 Bearer 请求头、密钥和可复用地址。 |
| [配图位：AgentArts 知识库配置和检索命中截图] | 保留 30 篇来源、分块预览、两个模型名、过滤条件及结果 `doc_id`。若已同步 Postmortem，单独录实际云端检索命中。 |
| [配图位：AgentArts Trace 全链路截图] | 取 S2 同一事故的角色路由、Observe 证据、Skill 执行、审批暂停及续跑后验收。可用同一事故的关联 Trace 分图，保留可对齐的事故 ID 或 Trace ID。 |
| AgentArts 三组云端实测（`deepseek-v4.1-flash-1017`，100 题） | 已完成三组实时发布 API 评测并生成 `agentarts_ablation.{md,json,svg}`（RCA 79.0%/76.0%/88.0%，拦截 70.0%/75.0%/95.0%，误拦 18.8%/37.5%/15.0%，完成率 93.0%/85.0%/99.0%）；补齐控制台 Trace 截图即可定稿。 |

## 六、应用价值、商业模式与可复制推广路径（初赛应用价值 40%）

| 使用方 | 切入点 | 小规模试点的验收方式 |
| --- | --- | --- |
| 中小企业平台团队 | 从交易、支付等一条关键业务链路接入只读告警、指标与发布记录，以事故摘要辅助少人值班。 | 同类事故对照记录告警到根因时间、人工操作数、误判与实际资源成本。 |
| 高校实验室 | 用可重置靶场训练排障、审批与复盘，也可对实验室内部服务做只读辅助。 | 记录场景复现成功率、证据命中、误操作与实训准备工时。 |
| 政企云原生团队 | 在隔离网络内以影子模式试点，按最小权限接入数据和现有审批系统。 | 抽检每笔操作的证据、审批、令牌作用域与验收记录，审查合规与安全后逐步接入白名单动作。 |

**降本增效测算**　按故障类型和严重度分层，用同一时间窗口比较人工流程与试点流程。MTTR 从告警开始计至健康验收，分解为取证、归因、审批等待、执行和验证。人时以实际人员投入计量，避免将审批等待等同于人力消耗。月节省人时 = 同类事故月均次数 × 单次净节省人时。月度净收益 = 节省人时 × 人时成本 + 经业务核定的可归因停机损失减少 − 模型、算力和维护成本。示例测算假设每月 12 次同类事故、每次节省 0.5 人时、综合 150 元/人时、增量成本 300 元/月，每月净收益为 600 元，停机损失未计入。示例参数用于说明测算方法，实际收益以试点数据回填。作战室 ROI 计算器可用同口径现场调整输入。

**商业与部署分层**　规划开放 Chaos Arena、Runbook 模板和 Skill/MCP 接口示例，形成面向教学与工程验证的套件。标准版以 AgentArts + ECS Compose 交付，服务收入来自观测接入、预置 Runbook、部署及维护。企业版规划私有部署、与组织审批及审计平台对接、按服务域配置访问权限，并提供运维支持。复制时先对齐服务 ID、依赖关系、指标阈值、运维动作和健康探针，保留本地回归与安全门禁，再逐步扩大授权范围。[ECS 部署入口](../../scripts/deploy_ecs.sh)

| 阶段 | 交付与验收目标 |
| --- | --- |
| 初赛 | Word 收集表、设计方案、15 页作品介绍、270 秒 Demo。以 S2、S4、S6 展示可追踪的归因、安全门禁和复盘复用；完成三组云评估和截图回填。 |
| 中国总决赛 | 按项目赛程准备公网可交互 Demo、完整设计和 Skill/MCP 文档、社区分享截图，基于已完成的 100 题和未见子集继续扩充独立样本，重复对照。 |
| 全球总决赛 | 计划形成校内或企业试点材料，提交可核验的采用周期、恢复与人时指标、社区阅读和复用反馈，说明跨团队复制成本。 |

同套材料包括演示、答辩和技术分享。[15 页作品介绍稿](PPT_OUTLINE.md) · [270 秒 Demo 分镜](DEMO_VIDEO_SCRIPT.md) · [评委问答](JUDGE_QA_PLAYBOOK.md) · [社区技术分享稿](COMMUNITY_POST_DRAFT.md)。赛事与阶段要求按团队归档编排。[项目蓝图](../PROJECT_BLUEPRINT.md)

提交文件：[15 页离线演示](exports/NightWatch_15页作品介绍.html) · [可编辑 PowerPoint](exports/NightWatch_15页作品介绍.pptx) · [可编辑 Word](exports/NightWatch_作品信息收集表与设计方案.docx)。
