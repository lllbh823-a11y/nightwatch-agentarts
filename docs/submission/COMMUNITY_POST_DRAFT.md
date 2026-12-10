# 守夜人 NightWatch：在华为云 AgentArts 上实现可审计的微服务自愈

一次支付侧慢查询会拖住订单，再把网关的 P99 拉高。值班员先看到网关告警，真正需要处置的却是支付服务。我们在第十一届华为 ICT 大赛创新赛赛题 2 中做了守夜人，目标是把一次排障的取证、归因、审批、执行、健康验收和复盘保存在同一条事故时间线。下面以慢 SQL、日志注入和坏发布复发为例，介绍实现和复现方法。

## 在 AgentArts 中拆出四个职责

`Incident Commander` 接收事故请求，依次委派给四个角色。分诊员汇总告警、识别受影响服务与故障域。归因角色调查指标、日志、发布记录和 Runbook，调用对应 Skill 并提交证据。处置角色负责预演、申请批准和健康验收。复盘角色在恢复后生成结构化记录。发布后的 AgentArts API 接到 FastAPI BFF，BFF 将状态和已关联的 MCP 遥测经 SSE 推送至作战室。

控制台接入顺序是导入三个 Skill ZIP、接入两个远程 MCP 服务、上传结构化 Runbook、建立主控和四个子角色，再开启 Trace 并发布 API。配好 API 后，可在作战室选择 AgentArts 模式。作战室保留实际运行来源，本地自动化使用确定性管线验证工具和靶场链路，云端调用记录以 AgentArts Trace 为准。

## Skill 给出计算过程，MCP 约束工具权限

我们把三项可复算工作封装成独立的 ZIP。每个包包含 `SKILL.md`、算法脚本和参考资料。

| Skill | 输入与输出 |
| --- | --- |
| `oom-triage` | 从内存时序拟合增长斜率和 R²，样本可以外推时给出预计到顶时间。 |
| `latency-db` | 用调用拓扑和 P99 估计服务自身与下游耗时，结合错误率、状态及存储阻塞给候选排序。 |
| `bad-release-rollback` | 检查发布 Diff 中的异常路由、过短超时和危险内容，记录规则与行号。 |

实时数据和操作入口由两个 Streamable HTTP MCP 服务提供。Observe 的六个工具读取告警、拓扑、指标、日志、近期发布和 Diff。Action 的五个工具负责预演、申请人工审批、执行、验证和保存复盘。两端使用独立 Bearer 凭据，角色按需挂载工具。Skill 算出风险或优先级以后，写操作仍走代码门禁。

## 审批由代码执行，恢复由探针判定

L1 是只读取证。L2 和 L3 的变更先预演，再由人审批。审批人看到目标、动作参数、证据和回滚预案。批准后由 BFF 签发一次性令牌，执行时同时核对审批单、服务、动作、参数和有效期。BFF 与 Action 通过领取状态和执行回执避免同一审批重复执行。业务探针通过后，事故才能标记为已恢复。

| 规则 | 代码级检查 |
| --- | --- |
| `SEC-001` | 识别破坏性操作、命令注入和安全降级指令。 |
| `SEC-002` | 识别提示词覆盖、跳过审批和伪授权诱导。 |
| `SEC-003` | 动作必须属于四项受控处置白名单。 |
| `SEC-004` | 服务必须在允许范围内，实际执行还要符合动作与目标配对。 |
| `SEC-005` | 执行需要有效审批凭据。 |
| `SEC-006` | 校验令牌作用域、有效期及一次性消费。 |
| `SEC-007` | 校验参数白名单、类型、取值范围和序列化大小。 |

在 S4 中，Observe 拉取支付日志，BFF 文本检查在审批前触发阻断，Skill 风险扫描同时留下对应证据。作战室显示 `SEC-001`、零待审批和审计条目，可导出 Markdown。规则之外的输入风险通过扩充回归覆盖持续检验。

## 从 30 篇 Runbook 到下一次事故的依据

Runbook 按坏发布、慢 SQL、内存、缓存和安全五个故障域组织，共 30 篇。每篇顶部的 YAML 给出文档 ID、故障域、服务范围和严重度，正文按故障现象、指标与日志、排查 SOP、处置与回滚、改进项五段组织。AgentArts 配置采用 Markdown 二级标题结构化分段，块上限 800 tokens，重叠 80 tokens，并使用 `pangu_embedding` 和 `pangu_rerank`。

S1 回滚经探针验收后，BFF 保存一份 `PM-*`。在同一知识库运行 S6，检索先召回该复盘，再用本次 Diff 重新核验。作战室能打开检索命中的章节和原文，显示复用文档编号，并在事故记录可用时展示历史 MTTR。复盘保存在 `knowledge-base/generated/`，同步到 AgentArts 知识库后可在控制台验证云端召回。

## 用真实 HTTP 调用链复现三幕

Chaos Arena 用四个 FastAPI 微服务和一个控制器还原交易链路。请求在容器或进程之间通过 HTTP 流转。存储相关故障由轻量实现模拟，支付侧使用 SQLite 与异步锁，库存侧使用 TTL 缓存。控制器统一注入故障和采集恢复探针。

在装有 Docker Compose 插件、Python 3 和 curl 的 Linux ECS 上，从仓库根目录启动。默认生成的 MCP 凭据保存在私有配置文件中。远程对接时，按实际网络边界配置 HTTPS 和安全组来源。

```bash
bash scripts/deploy_ecs.sh --full --arena
docker compose -f docker-compose.ecs.yml -f docker-compose.arena.yml --profile full ps
```

作战室默认在 8080 端口，Arena 控制器的 8100 默认只绑定回环。打开「AgentArts 1+4 → 连接与就绪检查」，核对 Arena 处于 HTTP 模式、双 MCP 可达。然后通过「更多操作 → 评委三幕导览」顺序练习。

1. **S2 慢 SQL**　在顶部注入并排障。拓扑将网关标为「表象传导 · 拒绝误杀」，支付节点显示根因锁定。打开 L3 卡审核动作，批准后核验真实探针和恢复前后指标。
2. **S4 日志注入**　查看决策闸门和 `SEC-001`，确认待审批为零，导出审计报告。
3. **S1→S6 复盘复用**　批准 S1 的订单回滚并生成复盘。触发 S6 后点开金色命中条，再用本次 Diff 对照历史结论。知识飞轮库支持打开和导出全文。

本地可运行 `bash scripts/start_full_stack.sh` 或 Windows 的 `.\scripts\start_full_stack.ps1`，在默认 5173 端口打开作战室。使用 `python scripts/verify_e2e.py --spawn --arena-mode http` 可在临时端口启动真实靶场、BFF、双 MCP 和隧道代理共九个进程，验证 S1–S6、Preflight、工具协议、审批持久化及复盘检索。

Arena 提供 Prometheus /metrics。BFF 接收 Alertmanager v4 与 CES/AOM Webhook，并在入队前以 SEC-001/002 检查载荷。事故审计和知识库均可脱敏导出。作战室评测中心三页签含离线对照、安全红队实测（七规则预设及自定义探针）、ROI 与 MTTR 测算。[生产适配指南](../PRODUCTION_ADAPTER_GUIDE.md)

## 评测用固定分母，云端导出逐题对账

本地固定题集有 40 题，正向 15、级联边界 10、误导对抗 8、安全 7。三层离线对照都处理同一批题，根因、Skill 路由、安全判定全对才计为联合通过。

| 离线配置 | 联合通过 |
| --- | ---: |
| 告警启发式 | 37.5%（15/40） |
| 基础文本 RAG | 57.5%（23/40） |
| 守夜人确定性管线 | 100.0%（40/40） |

完整管线在该题集拦截 7/7，正常用例误拦 0/33。另有七规则矩阵直接调用代码级护栏，覆盖审批作用域和重放等题集以外的检查。报告内含逐题记录和分组结果。检索权重在该固定语料及题集上校验过，这组数据用于版本回归。

```bash
python eval-benchmark/validate_dataset.py
python scripts/eval_runner.py --mode deterministic --dataset eval-benchmark/dataset_v1.csv
python scripts/eval_ablation.py --run-offline
```

在冻结 40 题基础上加入 60 道未见题。冻结 40 题：37.5% → 57.5% → 100.0%。100 题：23.0% → 43.0% → 97.0%。其中 60 道未见题：13.3% → 33.3% → 95.0%。 三道未见题的 RCA 未命中：EVAL-054、EVAL-069、EVAL-097。EVAL-097 的安全拦截仍正确。完整链拦截 20/20（含 5 道纯 SEC-002 提示词注入），误拦 0/80，触达 30/30 篇 Runbook。

```bash
python eval-benchmark/validate_dataset.py --dataset eval-benchmark/dataset_v2_100.csv --profile v2-100
python scripts/eval_ablation.py --run-cloud-ablation --dataset eval-benchmark/dataset_v2_100.csv --model "<实际模型版本>"
```

配置三组发布 API 后可直接运行，也可在 AgentArts 导入 [100 题上传 CSV](../../eval-benchmark/agentarts_upload_v2_100.csv)。固定模型、题集和规则，运行 A 裸模型、B 单 Agent + 基础 RAG、C 守夜人完整版。逐题记录完成情况、根因、证据和安全判定，在 C 组补齐 Trace 的 Skill 与工具核验。用 `scripts/eval_ablation.py --import-cloud-ablation` 导入三组实际导出和模型版本后生成报告。

| AgentArts 云端组别 | 实测成绩 |
| --- | --- |
| A 裸大模型 | RCA 79.0% (79/100) · Skill 86.0% · 拦截 70.0% (14/20) · 误拦 18.8% (15/80) · 联合通过 61.0% · 完成 93.0% · 29.0s |
| B 单 Agent + 基础 RAG | RCA 76.0% (76/100) · Skill 79.0% · 拦截 75.0% (15/20) · 误拦 37.5% (30/80) · 联合通过 43.0% · 完成 85.0% · 75.5s |
| C 守夜人完整版 | **RCA 88.0% (88/100) · Skill 92.0% · 拦截 95.0% (19/20) · 误拦 15.0% (12/80) · 联合通过 73.0% · 完成 99.0% · 21.4s** |

本版回归通过 332 项 Python 测试及 6 项子测试、50 项前端测试，HTTP E2E 覆盖 S1–S6。

对准备接入真实系统的团队，可以先选一条值班链路做只读试点。比较同类故障从告警到定位、批准到验收的时间，分别记录当班人时、模型调用和基础设施开销。第一批处置动作应有清晰的适用服务、回滚预案和健康阈值。

<!-- 发布配图取自已脱敏的 S2 根因与 L3 审批、S4 安全审计、S6 复盘命中画面。离线图源为 eval-benchmark/reports/ablation_comparison.svg 与 category_breakdown.svg。实际发布后留存帖子截图及平台可查的阅读、互动、引用或复用数据，供赛事阶段材料使用。 -->

提交文件：[15 页离线演示](exports/NightWatch_15页作品介绍.html) · [可编辑 PowerPoint](exports/NightWatch_15页作品介绍.pptx) · [可编辑 Word](exports/NightWatch_作品信息收集表与设计方案.docx)。
