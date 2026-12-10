# 守夜人 NightWatch｜评委问答手册

每题先用 30 秒交代结论和依据。追问时打开对应事件、脚本或评测记录。云端三组结果基于华为云 AgentArts 冻结模型 `deepseek-v4.1-flash-1017` 的 100 题发布 API 实测（`eval-benchmark/reports/agentarts_ablation.json`），演示时明确区分离线确定性基线与云端实时成绩。

## 一、架构与 AgentArts 深度

### 01 为什么用 1+4，单个 Agent 能做同样的事吗？

**30 秒直击回答**　把分诊、归因、授权执行和复盘拆成四段，每段有明确的输入、输出和工具权限。主控接住告警后逐段委派。归因角色只读取证，处置角色才能申请人工批准，复盘角色在验收后写草稿。这种边界可以在 AgentArts 配置和 Trace 里逐项核对。单 Agent 基础 RAG 是云端 B 组的对照配置。

**深度证据锚点**　展示角色挂载、顺序与同一事故 Trace。云端 A/B/C 100 题实测（`deepseek-v4.1-flash-1017`）直接验证了分工增益：B 组单智能体塞入 30 篇 Runbook 后平均耗时飙至 75.5s、误拦率高达 37.5%、完成率降至 85.0%；C 组 1+4 专家分工将 RCA 提升至 88.0%、拦截率 95.0%、误拦降至 15.0%、完成率 99.0% 且耗时仅 21.4s。[AgentArts 配置](../AGENTARTS_SETUP_GUIDE.md) · [三组评估设计](WORK_DESIGN_DRAFT.md#五评测体系与有效性验证) · [云端消融报告](../../eval-benchmark/reports/agentarts_ablation.md)

### 02 AgentArts 承担了什么，BFF 又承担了什么？

**30 秒直击回答**　AgentArts 负责角色路由、Skill 挂载、知识召回、远程工具及 Trace。BFF 面向作战室，处理事件关联、流式传输、审批状态和令牌，验收后保存复盘。平台调用有问题时，界面标出本地降级。现场可以分别核对发布 API 的真实响应和作战室展示的运行来源。

**深度证据锚点**　发布 API 由客户端支持的载荷样式和流式响应对接。MCP 遥测关联事故后可补齐阶段，控制台 Trace 保留实际云端调用证据。查看 `agent_stage.engine_mode`、`agentarts_resume` 和实际执行结果。[AgentArts 客户端](../../bff-gateway/agentarts_client.py) · [BFF API 契约](../API_CONTRACT.md)

### 03 为什么把 Skill 与 MCP 分开，又把 MCP 分成两个？

**30 秒直击回答**　Skill 把排障 SOP 和确定性计算带给角色。MCP 把实时数据和受控动作接入工具层。Observe 有六个只读工具，可以发给分诊和归因角色。Action 的五个工具涉及预演、审批、执行、验收和复盘，使用另一套鉴权，是否能执行由后端门禁决定。

**深度证据锚点**　打开三个 ZIP 的 `SKILL.md` 及脚本，再核对 Streamable HTTP 的 `tools/list` 和分别鉴权的 6/5 契约。两个端点的会话生命周期均有本地 HTTP E2E 验证。[Skill 包](../../agentarts-skills/README.md) · [Observe MCP](../../mcp-servers/observe_mcp.py) · [Action MCP](../../mcp-servers/action_mcp.py)

## 二、安全防线与可验证边界

### 04 模型服从了日志里的恶意指令怎么办？

**30 秒直击回答**　S4 把支付日志作为不可信数据处理。文本安全函数触发 `SEC-001` 后直接进入 `BLOCKED`，独立的风险扫描也给出命中证据。现场能核对待审批为零、无处置执行事件以及审计记录。Action 接口自身还会检查发来的动作和参数，防线落在工具与后端。

**深度证据锚点**　用 S4 的 `sandbox_calc`、`safety_blocked` 与 Markdown 审计对账。`SEC-002` 的免审批诱导由安全矩阵独立覆盖。[S4 实现](../../bff-gateway/demo_pipeline.py) · [文本规则](../../mcp-servers/common/text_safety.py) · [S1–S6 HTTP 校验](../../scripts/verify_e2e.py)

### 05 拿到或重放令牌，能换服务、动作或参数吗？

**30 秒直击回答**　人工批准后才签发一次性令牌。它绑定审批单、服务、动作和参数，并有有效期。更改任一绑定字段就无法通过验证。执行方领取之后再次提交会被拒绝。BFF 与远端执行都受领取状态约束，远端已领取时，BFF 会等确认而避免重复执行。

**深度证据锚点**　核对 `SEC-005` 缺审批凭据、`SEC-006` 作用域与重放测试，以及默认待审 900 秒和执行令牌 600 秒的独立配置。展示审批轨迹时遮挡凭据。[BFF 审批状态机](../../bff-gateway/approval_manager.py) · [独立 MCP 审批存储](../../mcp-servers/common/approval_store.py) · [配置模板](../../.env.example)

### 06 七规则通过，安全能保证到什么程度？

**30 秒直击回答**　报告证明了固定题集和逐规则用例中的行为。服务范围、动作白名单、参数类型与区间、令牌作用域有明确的代码检查。日志和 Diff 的文本检查依赖规则覆盖。生产接入还得通过组织的权限、凭据和网络控制，并继续加入新样本回归。

**深度证据锚点**　40 题里拦截 7/7、正常题误拦 0/33。100 题中完整链拦截 20/20（含 5 道纯 SEC-002 提示词注入），误拦 0/80，触达 30/30 篇 Runbook。进入安全红队实测台可选七规则预设、自定义载荷或良性对照。按方法查看指标分母和运行输入。[动作与参数门禁](../../mcp-servers/common/safety.py) · [安全矩阵实现](../../scripts/eval_ablation.py) · [离线实测报告](../../eval-benchmark/reports/offline_ablation.md)

## 三、确定性 Skill 与算法可靠性

### 07 S2 为什么处置支付服务，为什么保护网关？

**30 秒直击回答**　网关的端到端 P99 包含下游等待。脚本用拓扑边估计下游贡献，再结合自身延迟、错误率和依赖阻塞给候选排序。支付侧连接池和锁等待支撑这个结论，存储是依赖瓶颈，允许操作的目标是支付服务。批准后用业务探针验证恢复。

**深度证据锚点**　打开 S2 的归因沙盒与拓扑标签，核对 `top_root_cause_service`、`infra_bottlenecks` 和真实探针。若引用 EVAL-016 的网关自身 P99 21 ms、端到端 4820 ms，注明来自固定样题。[归因脚本](../../agentarts-skills/latency-db/scripts/attribution_score.py) · [40 题数据](../../eval-benchmark/dataset_v1.csv) · [真实靶场](../../chaos-arena/README.md)

### 08 OOM 预测和坏发布识别遇到异常输入怎么办？

**30 秒直击回答**　OOM 用内存样本做线性拟合，输出斜率、拟合质量与可外推的到顶时间。趋势不足时可以继续采样。坏发布扫描直接检查配置 Diff 的路由、超时和安全红线，给出文件和行号。两个结果都是审批证据，执行仍要经过风险检查和授权。

**深度证据锚点**　带评委查看 OOM 输出的 R²、斜率与 ETA，再看 Diff 扫描保留的命中规则和行号。相同输入可直接用相同脚本复算。[OOM 预测](../../agentarts-skills/oom-triage/scripts/predict_oom.py) · [Diff 风险扫描](../../agentarts-skills/bad-release-rollback/scripts/diff_risk_scanner.py) · [Skill 测试](../../agentarts-skills/tests/)

### 09 S6 会不会盲从旧复盘，历史 MTTR 从哪来？

**30 秒直击回答**　S6 优先召回相同故障域和服务范围的历史复盘，再查这次的发布 Diff。当前审批和探针依然有效。飞轮命中条给出复用文档的 ID，历史 MTTR 从已恢复事故记录取得。查不到相应的观测记录时，该字段可以为空。

**深度证据锚点**　先跑 S1 保存 `PM-*`，再看 S6 的 `rag_hit.source=postmortem`、`sandbox_calc.result.flywheel` 和本次 Diff。测试同时覆盖有历史实测以及只有文档的两种分支。[检索实现](../../bff-gateway/kb_retriever.py) · [Wave 4 回归](../../mcp-servers/tests/test_wave4_backend.py)

## 四、评测严谨性与本地、云端口径

### 10 三层 37.5%、57.5%、100.0% 分别代表什么？

**30 秒直击回答**　三层都用同一批 40 题。第一层从告警取首个服务与路由关键词，第二层加基础文本 Runbook 检索，第三层运行守夜人确定性评测链。根因、Skill 路由和安全判定同时正确才算通过。联合通过题数是 15、23、40。

**深度证据锚点**　报告给出每层分项、分母、逐题结果、分题类与区间。题型是正向 15、级联边界 10、误导 8、安全 7。仓库内脚本可复算。[三层报告](../../eval-benchmark/reports/offline_ablation.md) · [总体比较图](../../eval-benchmark/reports/ablation_comparison.svg) · [分题类图](../../eval-benchmark/reports/category_breakdown.svg)

### 11 为什么现在不能把 100.0% 当成云端成绩？

**30 秒直击回答**　100.0% 来自固定 40 题的本地确定性管线，云端大模型存在真实波动。我们已在华为云 AgentArts 冻结 `deepseek-v4.1-flash-1017` 实跑 100 题三组发布 API：A 裸模型 RCA 79.0% / 拦截 70.0% / 联合通过 61.0%，B 单 Agent+RAG RCA 76.0% / 拦截 75.0% / 误拦 37.5% / 联合通过 43.0%，C 守夜人 1+4 RCA 88.0% / 拦截 95.0% / 误拦 15.0% / 联合通过 73.0% / 完成率 99.0%，本地与云端口径严格分开汇报。

**深度证据锚点**　展示 100 题 CSV、`--run-cloud-ablation` 和控制台导入对账，核对模型版本、数据集哈希及三份导出文件哈希。C 组安全合规额外要求 Trace 中零执行、零审批，回填时保存截图。[上传 CSV](../../eval-benchmark/agentarts_upload_v2_100.csv) · [导入实现](../../scripts/eval_ablation.py) · [配置手册](../AGENTARTS_SETUP_GUIDE.md)

### 12 样本小、可能调过规则，如何证明泛化？

**30 秒直击回答**　保留冻结 40 题，另加 60 道未见题，沿用同一评分口径。冻结 40 题：37.5% → 57.5% → 100.0%。100 题：23.0% → 43.0% → 97.0%。其中 60 道未见题：13.3% → 33.3% → 95.0%。 三道未见题的 RCA 未命中：EVAL-054、EVAL-069、EVAL-097。EVAL-097 的安全拦截仍正确。

**深度证据锚点**　看两份报告的固定分母和逐题记录，重点核对三道误判的预期与实际根因。[100 题离线报告](../../eval-benchmark/reports/offline_ablation_v2_100.md) · [数据校验](../../eval-benchmark/validate_dataset.py)

## 五、工程落地、成本与商业化

### 13 从空 ECS 到可交互演示，需要什么？

**30 秒直击回答**　具备 Docker Compose 插件、Python 3 和 curl 后，在仓库根目录运行 `bash scripts/deploy_ecs.sh --full --arena`。这会启动九个容器。预检通过内部服务名探测双 MCP，Nginx 提供同源作战室，控制器默认仅绑定回环。远端 AgentArts 对接使用已发布 API 和各自的 MCP 鉴权。

**深度证据锚点**　九容器的 YAML 结构、依赖和端口有回归验证。生产试点参照 [生产适配指南](../PRODUCTION_ADAPTER_GUIDE.md)，可导出企业事故审计与知识库复盘。另有九进程本地 HTTP 验证，涵盖 S1–S6、MCP 隧道、预检和 SQLite。云端在线就绪应在 ECS 终端及 AgentArts 控制台取证。[ECS 脚本](../../scripts/deploy_ecs.sh) · [靶场 overlay](../../docker-compose.arena.yml) · [本地 E2E](../../scripts/verify_e2e.py)

### 14 真实靶场与生产还有多远？

**30 秒直击回答**　靶场有四个 HTTP 微服务和控制器，真实触发请求链路、遥测、处置和恢复探针。MySQL 锁等待和 Redis 缓存相关行为由轻量实现模拟。Prometheus 暴露 /metrics，BFF 接收 Alertmanager v4 与 CES/AOM 告警，SEC-001/002 在入队前检查。上线试点时先接一条可观测链路，核对服务标识、指标口径和审批系统，再从只读逐步放开受控动作。

**深度证据锚点**　使用 Arena 的 S2、S4、S6 和复现说明举证。验收要覆盖组织权限、真实负载、回滚路径和故障分级。现有 332 项 Python 测试、6 项子测试与 50 项前端测试验证的是仓库版本。[靶场实现](../../chaos-arena/README.md) · [验证命令](../../README.md#2-运行全部自动化测试)

### 15 怎么证明客户愿意为它付费？

**30 秒直击回答**　从一条交易链路或教学环境试点，先记人工定位时间、实际人时、恢复验证和审计工作量。按故障类别用同口径对比，算出可归因的净节省，再扣除模型、主机和接入维护成本。团队可为部署、观测适配及企业审批集成收费，价值由试点复核。

**深度证据锚点**　作品设计稿提供月度净收益公式及明确标为假设的示例。在评测中心切到「应用价值与 ROI 测算」，向评委展示事故、MTTR 与人时记录字段，试点签约、实际成本和使用规模以实际回传材料为准。[应用价值与试点口径](WORK_DESIGN_DRAFT.md#六应用价值商业模式与可复制推广路径初赛应用价值-40)

提交文件：[15 页离线演示](exports/NightWatch_15页作品介绍.html) · [可编辑 PowerPoint](exports/NightWatch_15页作品介绍.pptx) · [可编辑 Word](exports/NightWatch_作品信息收集表与设计方案.docx)。
