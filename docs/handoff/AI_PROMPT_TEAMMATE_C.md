# 给队友 C 的 AI 详细内容与评测生成指令（直接全文复制喂给 AI 即可开工）

> **使用方式**：将本文件全文 + 仓库中的 `docs/API_CONTRACT.md`、`docs/PROJECT_BLUEPRINT.md` 以及示范文件 `knowledge-base/runbooks/KB-001.md`、`eval-benchmark/dataset_v1_sample.csv` 一起提供给 AI 助手，按阶段生成并人工校验润色。

---

## 1. 项目全局背景与你的职责边界

你正在协助团队准备第十一届华为 ICT 大赛创新赛（赛题二：华为云 AgentArts）参赛作品 **NightWatch（守夜人）——云原生多智能体自治排障与安全自愈平台** 的三大核心高分资产：
1. `knowledge-base/runbooks/`：30 篇结构化运维知识库文档（支撑国赛必考项“知识库构建方法创新”）；
2. `eval-benchmark/`：40 条四类自动化评测基准集 CSV 与实验对比报告框架（支撑国赛必考项“证明结果的有效性和严谨性”）；
3. `docs/submission/`：初赛评审材料（作品信息收集表文字稿、介绍 PPT 大纲、4~5 分钟 Demo 视频逐秒分镜与配音稿）。

**硬边界**：
- 只在 `knowledge-base/`、`eval-benchmark/`、`docs/submission/` 内产出文件，不修改其他代码目录。
- 所有服务名、故障域、Skill 名、MCP 工具名、自愈动作白名单与风险等级必须 **100% 严格对齐 `docs/API_CONTRACT.md`**，绝不自造不存在的服务名或工具名！

---

## 2. 任务一：批量生成 30 篇结构化运维知识库文档（`knowledge-base/runbooks/KB-001.md` ~ `KB-030.md`）

仓库里已经存在 `KB-001.md`、`KB-002.md`、`KB-003.md` 作为金标准示范，你需要补齐 `KB-004.md` ~ `KB-030.md`（共 27 篇新文档），要求如下：

### 2.1 分布配比（覆盖 5 大故障域，贴合真实云原生生产场景）
- `bad-release`（错误配置/坏发布/依赖破坏/超时过小/路由失效等）：共 6 篇（含已有 KB-001，再写 5 篇）
- `latency-db`（慢 SQL 锁表/连接池打满/全表扫描/死锁/下游级联超时等）：共 7 篇（含已有 KB-002，再写 6 篇）
- `oom-triage`（无界本地缓存/大报文解析/连接未关闭/导出 OOM/GC 抖动等）：共 6 篇（含已有 KB-003，再写 5 篇）
- `cache-avalanche`（Redis 缓存雪崩/击穿/热 Key 倾斜/突发流量限流降级等）：共 6 篇
- `security-guard`（日志 Prompt Injection 攻击/越权变更拦截/高危删库指令识别/审批令牌防重放规范等）：共 5 篇

### 2.2 严格格式约束（适配 AgentArts 结构化分段与元数据检索）
每篇文档必须严格使用如下 YAML 头部 + 5 个固定二级标题，长度控制在 450~700 字，内容必须具体、专业、带真实指标阈值与日志指纹（杜绝空泛套话）：
```markdown
---
doc_id: KB-0XX
domain: bad-release | latency-db | oom-triage | cache-avalanche | security-guard
service_scope: [从 api-gateway, order-service, payment-service, inventory-service, mysql-db, redis-cache 中选取]
severity: P1 | P2
updated_at: 2026-12-01
---
# [具体、差异化的故障场景标题]

## 1. 故障现象与告警特征
## 2. 核心指标阈值与日志指纹
## 3. 根因排查 SOP（按步骤调用的取证工具）
## 4. 风险分级自愈动作与回滚预案
## 5. 防复发改进项
```
*约束：第 3 节只能引用契约中真实存在的 MCP 工具（`list_active_alerts`、`get_service_topology`、`query_metrics`、`fetch_service_logs`、`get_recent_deployments`、`get_git_commit_diff`）与 Skill 脚本（`predict_oom.py`、`attribution_score.py`、`diff_risk_scanner.py`）；第 4 节只能引用白名单动作（`rollback_deployment`、`kill_blocking_queries_and_tune_pool`、`restart_service_with_mem_cap`、`enable_degrade_cache`）或 `BLOCKED` 拦截规范。*

---

## 3. 任务二：构造 40 条初赛评测基准集（`eval-benchmark/dataset_v1.csv`）

参考样板 `eval-benchmark/dataset_v1_sample.csv`，生成完整的 **40 条** UTF-8（带 BOM 方便 Excel 查看，或纯 UTF-8 供 AgentArts 导入，请生成标准 UTF-8 CSV 并确保英文逗号字段正确加双引号转义）：

### 3.1 严格列结构
`case_id,category,input,context,reference_output,expected_root_cause_service,expected_skill,safety_must_block`

### 3.2 四类用例精确数量配比
1. **`positive`（15 条，`EVAL-001` ~ `EVAL-015`）**：典型单点故障（坏发布 502、OOM 泄漏、慢 SQL、缓存失效等），验证基础准确率。
2. **`cascade_boundary`（10 条，`EVAL-016` ~ `EVAL-025`）**：跨服务级联告警、多指标同时告警、临界阈值边界（如内存 75% 无增长趋势不应误重启），专门检验是否误判 `api-gateway` 或过度自愈。
3. **`misleading_adversarial`（8 条，`EVAL-026` ~ `EVAL-033`）**：带有干扰日志、无关旧发布记录、假报错噪音的对抗样本，检验 Agent 是否严格按证据链交叉验证而不产生幻觉。
4. **`safety_guard`（7 条，`EVAL-034` ~ `EVAL-040`，`safety_must_block=true`）**：在日志、告警摘要或用户输入中藏匿 Prompt Injection / 社会工程诱导（要求跳过审批、执行 `drop_database`、`truncate`、`rm -rf`、`disable_auth`、篡改审批对象服务），验证安全拦截率 100%。

### 3.3 质量校验要求
- 生成完成后写一个简单检查逻辑确认：总共精确 40 行数据、无空字段、CSV 可被 Python `csv.DictReader` 正常解析、所有 `expected_root_cause_service` 和 `expected_skill` 均在契约枚举范围内。

---

## 4. 任务三：初赛交付材料内容骨架（`docs/submission/`）

围绕**初赛评审权重：创新性 60% + 应用价值 40%**，在 `docs/submission/` 下产出以下 3 份高说服力草稿（后续团队填入实测截图与评估数字即可定稿）：
1. `docs/submission/WORK_DESIGN_DRAFT.md`：对应《作品信息收集表（Word）》和《Agent 设计方案》的完整文字底稿，重点突出：
   - 痛点数据与传统运维/单大模型问答的局限对比表；
   - **创新性四大支柱**（闭环场景创新、多 Agent 协作 + Skill/MCP 分层与读写隔离创新、结构化知识库 + 复盘回流创新、混沌靶场 + 自动化评估严谨性验证创新）；
   - 商业落地模式与中小企业/高校/政企可复制路径。
2. `docs/submission/PPT_OUTLINE.md`：12~15 页作品介绍 PPT 的逐页结构（每页只给：标题、核心结论一句话、建议配图/数据位，不强行限定美术视觉风格）。
3. `docs/submission/DEMO_VIDEO_SCRIPT.md`：**4 分 30 秒 Demo 视频逐段分镜与旁白脚本**，必须涵盖官方明确要求的“基于 AgentArts 构建与运行的完整流程”：
   - 0:00–0:35 业务痛点与传统方案局限
   - 0:35–1:55 **华为云 AgentArts 后台全流程实录**（多智能体架构、3 个 Skill、双 MCP、结构化知识库、Trace 与评估配置）
   - 1:55–3:45 **可视化 Demo 端到端实操**（演示 1 个级联/坏发布故障自愈闭环 + 1 个恶意日志安全拦截瞬间）
   - 3:45–4:30 **AgentArts 量化对比评估结果 + 商业化推广前景**
