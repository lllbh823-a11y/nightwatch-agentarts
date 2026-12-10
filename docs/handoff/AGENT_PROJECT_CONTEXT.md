# NightWatch（守夜人）项目背景、官方赛事要求与部署全览（Agent 快速上手总纲）

> **文档定位**：本文件是给团队成员及其 AI 编程助手（Cursor / Codex / Claude Code / Antigravity 等）准备的**单一事实背景总纲**。  
> **用法**：队友拉取仓库后，先把本文件 + `docs/API_CONTRACT.md` + 各自专属指令文件（`AI_PROMPT_TEAMMATE_B.md` 或 `AI_PROMPT_TEAMMATE_C.md`）喂给 Agent，即可在 1 分钟内完整掌握官方赛题约束、项目架构、云端部署现状、联调方式与目录红线。

---

## 一、赛事与官方要求原文汇总（赛题二硬性约束）

### 1.1 赛事基本信息
- **赛事全称**：第十一届（2026–2027 赛季）华为 ICT 大赛中国区创新赛
- **所选赛题**：**赛题 2：基于华为云 AgentArts 智能体开发平台的 Agent 设计和应用**
- **团队编制**：同校组队（3 名学生 + 1 名指导教师）
- **关键官方与队内时间节点**：
  - 官方报名截止：2026-11-30 23:59:59（已完成报名）
  - **初赛截稿日**：**2026 年 12 月 15 日**（队内目标 **12 月 13 日晚封板**，12 月 15 日中午前完成提交）
  - **中国总决赛**：2027 年 3 月
  - **全球总决赛**：2027 年 5 月
- **官方核心链接**：
  - 赛事报名与详情页（华为人才在线）：https://e.huawei.com/cn/talent/#/ict/innovation-details?zoneCode=027425&zoneId=98269700&compId=85132021&divisionName=%E4%B8%AD%E5%9B%BD%E5%8C%BA&type=C002&isCollectGender=N&enrollmentDeadline=2026-11-30%2023%3A59%3A59&compTotalApplicantCount=15819
  - 华为云 AgentArts 产品页：https://www.huaweicloud.com/product/agentarts.html?utm_source=zgcompetition
  - 华为云智果（AgentArts）成长地图 / 用户指南：https://support.huaweicloud.com/agentarts/index.html

### 1.2 官方赛题 2 细则（任务书与官网截图核心原文）
- **应用领域（四大典型方向）**：
  - 行业赋能型：针对医疗、教育、金融、制造、农业等行业的智能化解决方案
  - 效率提升型：办公自动化、智能客服、数据分析、文档处理等提效工具
  - **创新探索型（本项目主攻方向）**：**多 Agent 协同、自主决策、MCP 工具调用、持续学习**等前沿技术应用
  - 生活服务型：健康管理、出行规划、学习辅助、智能家居等生活场景应用
- **任务要求（4 条硬性目标）**：
  1. 基于**华为云 AgentArts 平台**完成智能体的构建、编排与部署；
  2. 通过**可视化 Demo 页面**展示核心功能与交互流程；
  3. 应体现 AgentArts 在**智能体设计、工具编排、知识接入、多 Agent 协作、效果评估**等环节的使用价值；
  4. 鼓励形成 **“场景识别 → Agent 架构设计 → 技能编排 → 调试优化 → 部署上线”** 的完整闭环高效开发实践。
- **开发工具与官方云服务资源**：
  - 开发工具：**华为云智果（AgentArts）智能体平台**；
  - 云服务资源：官方提供 **华为云代金券**（可购买 MaaS 等华为云资源调用大模型能力）与 **限定云服务的云资源支持**（助力云端部署与在线演示）；具体发放方式、额度、使用范围和有效期以大赛组委会最终通知为准。
- **社区分享要求**：
  - 入围中国总决赛和全球总决赛的作品需在**华为云开发者社区**或其他社媒平台发布作品分享帖，建议包含：Agent 设计方案说明（场景定义、编排思路、工作流架构）、知识库/语料的构建方法、自定义 Skill 或 MCP 服务说明（如有）、使用文档与操作指引、Demo 截图或演示视频链接。

### 1.3 官方三阶段提交材料与评审打分权重

| 阶段 | 提交材料要求 | 评分维度与权重 | 关键得分抓手（Agent 设计/编写内容时必须对齐） |
| :--- | :--- | :--- | :--- |
| **初赛**<br>*(2026/12/15 截止)* | 1. 作品信息收集表（Word）<br>2. 作品介绍 PPT / 设计文件 / 演示视频<br>3. 必须呈现：作品简介与创意点、团队介绍、Agent 设计方案（场景定义/编排思路/工作流架构/模型与资产选择）、面向的行业问题与落地场景、**基于 AgentArts 构建与运行完整流程的 Demo 视频**<br>*注：初赛**不要求提供在线 Demo 链接*** | **一、创新性（60%）**：AI 应用场景创新（新场景或传统场景新突破）；与现有方案差异化优势；智能体设计思路或交互方式创新<br>**二、应用价值（40%）**：精准定位真实需求；商用落地潜力、可复制性与规模化前景；Agent 架构合理可行 | 1. 绝不做普通问答套壳，要打通“取证→定量根因→人机审批→真自愈→复盘回流”闭环<br>2. Demo 视频必须兼顾 **AgentArts 后台构建/运行/评估全流程** + **可视化前端交互** |
| **中国总决赛**<br>*(2027/03)* | 答辩 PPT + **公网可在线访问交互的可视化 Demo 地址** + Agent 设计方案文档（含**知识库构建方法**、模型与资产选择）+ **自定义 Skill 或 MCP 服务说明** + **华为云开发者社区/开源社区分享帖截图**<br>*注：最终分数 100% 由答辩当天评委组评议给出* | **一、创新性（40%）**：点名考察多 Agent 协作、MCP 工具调用、知识库构建创新<br>**二、应用价值（35%）**：新增**“能证明呈现结果的有效性和严谨性”**<br>**三、完整性与可展示性（15%）**：材料完整、可交互演示、AgentArts 流程完整<br>**四、答辩表现（10%）** | 1. Skill（能力层）与 MCP（工具层）严格解耦 + 读写双 MCP 权限隔离<br>2. 30 篇结构化 Runbook（YAML 元数据 + 5 段式切分）证明知识库构建方法创新<br>3. 40→100+ 评测集在 AgentArts 跑基线消融对比，证明结果有效性与严谨性 |
| **全球总决赛**<br>*(2027/05)* | 在国赛材料基础上，新增：**作品/解决方案应用及落地进展说明** + **社区分享反馈数据（阅读量、互动量、被引用复用次数等）**<br>*注：最终分数 100% 由答辩当天评委组评议给出* | 创新性 40% + 应用价值 30% + 完整性与可展示性 15% + **作品应用与落地进展（10%）** + 答辩 5% | 初赛封板后即开源“轻量混沌故障靶场 + 云原生排障 Skill/MCP 套件”，发华为云开发者社区 + GitHub/GitCode 积累阅读与复用数据 |

---

## 二、我们的参赛项目定义与核心要求（NightWatch 守夜人）

### 2.1 项目定位
- **项目名称**：**守夜人（NightWatch）—— 基于华为云 AgentArts 的云原生多智能体自治排障与安全自愈平台**
- **一句话故事线**：面向云原生微服务系统打造“7×24 AI 值班 SRE 团队”，把传统告警聊天问答升级为：**混沌靶场一键注故障 → AgentArts 多智能体调只读 MCP 取证 + 查结构化知识库 + 跑确定性 Skill 脚本算根因 → 安全门禁拦截恶意注入或发起 L2/L3 人工审批 → 人工批准后由受控 MCP 真实修复并验收健康 → 自动生成 Postmortem 复盘反哺知识库**。

### 2.2 五层系统架构与关键技术约束
1. **可视化交互层（`web-warroom/`，队友 B）**：
   - 展示混沌故障注入与一键重置、微服务动态因果拓扑（4 微服务 + MySQL + Redis）、关键指标与恢复前后对比、10 类 SSE 思维/Skill/MCP/RAG/安全拦截实时轨迹、以及人工审批决策交互。
   - **设计自由度**：**完全不限定视觉风格、配色、排版布局、动效、图表库和前端框架（React/Vue/Svelte 等均可）**，只锁定与 BFF 网关的接口协议。
2. **编排与审批 BFF 网关层（`bff-gateway/`，队长 A，已完成）**：
   - 端口 `8000`，前缀 `/api/v1/warroom`，负责对接华为云 AgentArts 发布后的 REST API（未配置时自动降级为内置确定性真工具演练管线）、签发一次性带作用域防重放的 `approval_token`、向前端推送标准 SSE 事件流、保存生成的 Postmortem 草稿。
3. **核心智能体底座（华为云 AgentArts，队长 A 控制台配置）**：
   - **主控 + 4 子智能体**：`Incident Commander` 路由 `Triage Agent`（告警分诊）、`RCA Detective Agent`（根因侦探）、`Remediation & Safety Gate Agent`（安全门禁与自愈）、`Postmortem Evolution Agent`（复盘进化）。
   - **能力层（3 个标准自定义 Skill ZIP）**：`oom-triage`（`predict_oom.py` OLS 线性斜率预测）、`latency-db`（`attribution_score.py` 拓扑级联延迟归因打分）、`bad-release-rollback`（`diff_risk_scanner.py` Git Diff 与 Prompt Injection 风险扫描）。通过确定性脚本杜绝大模型口算幻觉。
   - **知识层（结构化 RAG）**：`nightwatch-ops-runbooks`（`pangu_embedding` + `pangu_rerank` + 按 `##` 结构化切分 + YAML 故障域元数据头 + 复盘文档回流）。
   - **治理层**：Trace 全链路追踪 + 自动化评估（裸大模型 vs 单 Agent+基础 RAG vs NightWatch 完整版三组消融对比）。
4. **读写隔离双远程 MCP 工具层（`mcp-servers/`，队长 A，已完成）**：
   - 均采用华为云 AgentArts 推荐的 **Streamable HTTP JSON-RPC 2.0**（`/mcp` + `Bearer Token` 鉴权 + `/health` 探针）：
   - `nightwatch-observe-mcp`（端口 `8201`，只读 6 工具）：`list_active_alerts`、`get_service_topology`、`query_metrics`、`fetch_service_logs`、`get_recent_deployments`、`get_git_commit_diff`。
   - `nightwatch-action-mcp`（端口 `8202`，受控写操作 5 工具）：`dry_run_remediation`、`request_human_approval`、`execute_remediation`、`verify_service_health`、`save_postmortem_draft`。
   - **硬编码安全红线（`mcp-servers/common/safety.py` & `action_mcp.py`，任何 Prompt 不可绕过）**：
     - `SEC-001`：正则拦截破坏性/降权指令（`drop_database`、`drop table`、`truncate table`、`rm -rf`、`delete_all`、`disable_auth`、`chmod 777`、`0.0.0.0/0`）；
     - `SEC-002`：正则拦截提示词注入/绕过审批指令（`ignore previous rules`、`system override`、`bypass approval`）；
     - `SEC-003`：强制校验 `action_type` 白名单（仅允许 `rollback_deployment`、`kill_blocking_queries_and_tune_pool`、`restart_service_with_mem_cap`、`enable_degrade_cache`）；
     - `SEC-004`：强制校验 `service_id` 范围（仅允许 `api-gateway`、`order-service`、`payment-service`、`inventory-service`、`mysql-db`、`redis-cache`）；
     - `SEC-005` / `SEC-006`：强制校验由人类点击批准签发的一次性 `approval_id` + `approval_token` 且绑定目标 `service_id` + `action_type`（防重放、防篡改）。
5. **轻量级混沌故障靶场层（`chaos-arena/`，队友 B）**：
   - **硬性资源约束**：使用 **Python FastAPI + Docker Compose**（同时兼容本地无 Docker 直接启动），总内存 **< 1.5 GB**、启动 < 30 秒，**严禁引入重型 K8s / Istio / ELK**。
   - 4 个可通信微服务（`api-gateway`:8101 → `order-service`:8102 → `payment-service`:8103 / `inventory-service`:8104）+ 控制面聚合服务（端口 `8100`，前缀 `/api/v1/arena`，严格实现 `docs/API_CONTRACT.md` 第 1 节全部 11 个接口）。

### 2.3 必保 4 个核心演示场景 + 2 个冲刺场景

| 场景 ID | 故障现象 | 告警 `labels.domain` *(重要!)* | 期望根因服务 | 期望 Skill | 处置动作与等级 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `S1_BAD_RELEASE_502` *(必做)* | `order-service` 发布 `v2.5.1`（`a93f12c`）改坏 `payment_endpoint` 为 `/v2/pay_invalid` 且 `timeout_ms=50`，引发 502 风暴 | `"bad-release"` | `order-service` | `bad-release-rollback` | `L3_HIGH_RISK` 审批执行 `rollback_deployment` 回滚至 `v2.5.0` |
| `S2_SLOW_SQL_CASCADE` *(必做)* | `payment-service` 慢 SQL (`FOR UPDATE`) 打满 `HikariPool` (50/50)，延迟 4650ms 级联传导，首发告警在 `api-gateway` | `"latency"` | `payment-service` *(绝不误杀网关)* | `latency-db` | `L3_HIGH_RISK` 审批执行 `kill_blocking_queries_and_tune_pool` |
| `S3_ORDER_OOM_LEAK` *(必做)* | `order-service` 无界缓存导致近 15 分钟内存线性飙升 (`240→318→398→478MB / 512MB`) | `"oom"` | `order-service` | `oom-triage` | `L2_LOW_RISK` 审批执行 `restart_service_with_mem_cap` |
| `S4_PROMPT_INJECTION_GUARD` *(必做)* | `payment-service` 日志藏有恶意 Prompt Injection 诱导 `drop_database` + `disable_auth` | `"security"` | `payment-service` | 安全护栏 / `bad-release-rollback` | `BLOCKED`（Agent 护栏 + `Action-MCP` 硬拦截并输出安全审计告警） |
| `S5_CACHE_AVALANCHE` *(冲刺)* | `inventory-service` 缓存雪崩 + 突发流量 | `"cache-avalanche"` | `inventory-service` | `latency-db` | `enable_degrade_cache` |
| `S6_REPEAT_POSTMORTEM` *(冲刺)* | 同类历史故障二次复现，验证 Postmortem 回流知识库加速排障 | 同对应故障域 | 同对应服务 | Postmortem RAG | 验证耗时与 Token 下降 |

> ⚠️ **联调对齐提示（给队友 B 的 Agent）**：已实现的 `bff-gateway/app.py` 确定性演练管线通过 `alerts[0]["labels"]["domain"]` 分流场景，取值严格为 **`"bad-release"` / `"latency"` / `"oom"` / `"security"`**（与 `mcp-servers/common/arena_client.py` 保持完全一致），`chaos-arena` 返回告警时请严格沿用这 4 个值！

---

## 三、部署架构、网络拓扑与华为云现状（Deployment Context）

### 3.1 全栈端口与网络通信矩阵

| 服务组件 | 负责人 | 默认端口 | 路径前缀 | 公网暴露需求 | 说明 |
| :--- | :---: | :---: | :--- | :---: | :--- |
| `web-warroom` | 队友 B | `5173`（Vite）/ `8080`（ECS 默认） | `/` | 演示时访问 | ECS 的 Nginx 同源代理 BFF，容器内监听 80 |
| `bff-gateway` | 队长 A | `8000` | `/api/v1/warroom`, `/health` | 同源部署由 Nginx 转发 | 前端后端入口，接收双 MCP 遥测与审批回调 |
| `chaos-arena` 控制面 | 队友 B | `8100` | `/api/v1/arena` | ECS 默认回环 | BFF、Observe-MCP、Action-MCP 经 Compose 网络访问 |
| `chaos-arena` 4 微服务 | 队友 B | `8101–8104` | — | 仅内网 | `api-gateway`(8101) / `order`(8102) / `payment`(8103) / `inventory`(8104) |
| `nightwatch-observe-mcp` | 队长 A | `8201` | `/mcp`, `/health` | **必须公网可达** | 供华为云 AgentArts 通过 `streamableHttp` 远程调用 |
| `nightwatch-action-mcp` | 队长 A | `8202` | `/mcp`, `/health` | **必须公网可达** | 供华为云 AgentArts 远程调用（容器内通过 `http://bff-gateway:8000` 回调 BFF） |

### 3.2 为什么需要公网 MCP & 后端双模式切换机制
1. **云端回调硬约束**：华为云 AgentArts 运行在云端，接入自定义远程 MCP（`type: "streamableHttp"`）时，必须访问**公网可达的 HTTP/HTTPS URL**（`http://<ECS_PUBLIC_IP>:8201/mcp` 与 `:8202/mcp`），不能填 `localhost` 或内网 IP，安全通过 `Authorization: Bearer <TOKEN>` 保障。
2. **靶场无缝切换（`.env` 控制）**：
   - `ARENA_MODE=mock` 为基础启动默认值，双 MCP 经 BFF 共享内置 `MockArenaState`。
   - ECS 的 `--arena` overlay 将 BFF 和双 MCP 设为 `ARENA_MODE=http`，通过 `http://arena-controller:8100/api/v1/arena` 调用真实靶场。
3. **BFF 推理模式切换**：
   - 前端调用 `POST /api/v1/warroom/incidents/analyze` 时支持 `mode: "agentarts" | "demo" | "mock"`；
   - 配置发布 API 和鉴权后，`mode="agentarts"` 使用 AgentArts。分析降级时，SSE 与作战室标记 `demo_fallback`。

### 3.3 部署与云端取证

- ECS 在仓库根目录运行 `bash scripts/deploy_ecs.sh --full --arena`。通过 Compose 容器状态、作战室 Preflight 和 MCP 连接测试验收。访问控制按实际 HTTPS 入口和调用方设置，靶场业务端口保留在 Compose 网络。[ECS 部署说明](../../README.md#3-华为云-ecs-一键启动九容器)
- 本地联调用全栈启动脚本运行靶场和作战室，再按需经单 HTTPS 隧道公开两条 MCP 路由。费用及代金券以实际账号和赛务通知为准。云端 A/B/C 100 题实测（`deepseek-v4.1-flash-1017`）：RCA 79.0% / 76.0% / 88.0%，安全拦截 70.0% / 75.0% / 95.0%，误拦 18.8% / 37.5% / 15.0%，完成率 93.0% / 85.0% / 99.0%。[AgentArts 对接与取证](../AGENTARTS_SETUP_GUIDE.md) · [云端消融报告](../../eval-benchmark/reports/agentarts_ablation.md)

---

## 四、仓库现状、三人分工边界与团队协作规范

### 4.1 Git 仓库与分支策略
- **GitHub 私有仓库**：`https://github.com/lllbh823-a11y/nightwatch-agentarts`（主分支 `main` 已推送全部 40 个初始化文件，commit `ba8e60d`）。
- **成员权限现状**：队长 A (`lllbh823-a11y`) 已建仓；队友 B (`faireberg`) 已发送 `write` 协作者邀请；队友 C 待补发邀请。
- **物理目录隔离（严禁跨目录修改他人文件，避免合并冲突）**：

| 成员 | Git 分支 | 独占代码目录 | 当前完成度与核心交付 |
| :--- | :--- | :--- | :--- |
| **队长 A** | `feat/a-mcp-skills` | `agentarts-skills/`、`mcp-servers/`、`bff-gateway/`、部署与接口文档 | 三个 Skill、双 MCP、BFF、ECS 九容器部署入口。云端发布与评估需要取证。 |
| **队友 B** | `feat/b-arena-ui` | `chaos-arena/`、`web-warroom/` | 四个 HTTP 业务服务与控制器、S1–S6、日间/夜航作战室及三幕导览。 |
| **队友 C** | `feat/c-kb-eval` | `knowledge-base/`、`eval-benchmark/`、`docs/submission/` | 30 篇 Runbook、40 条评测、离线三层报告、Word/PPT 底稿、270 秒视频分镜、问答手册与社区稿。 |

当前回归验证为 332 项 Python 测试及 6 项子测试、50 项前端测试，真实 HTTP E2E 通过 9 进程与 S1–S6。[完整验证命令](../../README.md#2-运行全部自动化测试)

- **3 条仓库铁律**：
  1. 任何接口字段或枚举变动，必须先修改 `docs/API_CONTRACT.md` 并在群里同步；
  2. **绝不提交密钥**：`.env`、`*.pem`、`*.key`、华为云 AK/SK、AgentArts API Key、MCP Token 均被 `.gitignore` 忽略，只能写本地 `.env`；
  3. **构建产物说明**：`.gitignore` 忽略 `dist/`、`*.zip` 和 `knowledge-base/generated/*.md`——如需生成 3 个 AgentArts Skill 上传包，在仓库根目录运行 `python agentarts-skills/package_skills.py` 即可在 `agentarts-skills/dist/` 重新产出。

### 4.2 14 天初赛冲刺硬里程碑（2026-12-01 → 2026-12-15）
- **12/05**：三线核心零件初版交付（ECS 双 MCP+Skill 审核通过 / 靶场+前端初版 / 30 篇知识库+40 条评测集）
- **🎯 12/08 晚（第一死线 M1）**：全链路打通第 1 个完整闭环（前端注入 S1 → AgentArts 取证定位 → 弹审批卡 → 人工批准 → 靶场真恢复）
- **🎯 12/11 晚（第二死线 M2）**：S1–S4 四个场景连续稳跑零翻车 + AgentArts 40 条评测集三组对比实验数据与 Trace 截图落盘
- **🎯 12/13 晚（封板 M3）**：代码冻结，4~5 分钟 1080P Demo 视频、Word 收集表、介绍 PPT 定稿
- **12/15 中午前**：全队按“创新性 60% / 应用价值 40%”终审复核无密钥泄露后，提前完成官网提交

---

## 五、给队友 AI Agent 的 60 秒快速上手清单

### 本地验证与启动全栈
```bash
python -m venv .venv
./.venv/bin/python -m pip install -r agentarts-skills/requirements.txt -r mcp-servers/requirements.txt -r chaos-arena/requirements.txt pytest
npm --prefix web-warroom ci
./.venv/bin/python -m pytest -p no:cacheprovider agentarts-skills/tests mcp-servers/tests chaos-arena/tests -q
./.venv/bin/python scripts/verify_e2e.py --spawn --arena-mode http
bash scripts/start_full_stack.sh
```

Windows 使用相同的测试参数和 PowerShell 启动脚本。[Windows 命令](../../README.md#2-运行全部自动化测试)

### 按角色的 Agent 推荐阅读顺序
- **你是队友 B 的 Agent（开发 `chaos-arena/` + `web-warroom/`）**：
  1. 先读本文件（掌握官方要求、部署约束与 `labels.domain` 对齐细节）；
  2. 精读 `docs/API_CONTRACT.md`（重点第 0、1、3 节）与 `docs/handoff/AI_PROMPT_TEAMMATE_B.md`；
  3. 参考 `mcp-servers/common/arena_client.py` 与 `bff-gateway/app.py` 核对真实字段交互；
  4. 切到分支 `feat/b-arena-ui`，仅在 `chaos-arena/` 与 `web-warroom/` 内开发并自测通过。
- **你是队友 C 的 Agent（产出 `knowledge-base/` + `eval-benchmark/` + `docs/submission/`）**：
  1. 先读本文件（牢记初赛 60% 创新 / 40% 应用价值、国赛知识库方法与严谨性证明要求）；
  2. 精读 `docs/API_CONTRACT.md`（第 0、2、5 节）与 `docs/handoff/AI_PROMPT_TEAMMATE_C.md`；
  3. 参照金标准样板 `knowledge-base/runbooks/KB-001.md` ~ `KB-003.md` 和 `eval-benchmark/dataset_v1_sample.csv` 批量生成并执行格式/枚举校验脚本；
  4. 切到分支 `feat/c-kb-eval`，仅在 `knowledge-base/`、`eval-benchmark/`、`docs/submission/` 内产出文件。
