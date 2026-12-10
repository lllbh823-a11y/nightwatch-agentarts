# 守夜人（NightWatch）—— 基于华为云 AgentArts 的云原生多智能体自治排障与安全自愈平台

> **第十一届华为 ICT 大赛中国区创新赛 · 赛题 2（基于华为云 AgentArts 智能体开发平台的 Agent 设计和应用）**

NightWatch 面向云原生微服务值班，把多源取证、根因定位、风险分级、自愈与健康验收、复盘复用串成同一条事故链。L1 保持只读，L2/L3 变更由人工审批。仓库包含可复现的混沌故障靶场和固定评测集。

**初赛提交底稿**　[作品信息收集表与 Agent 设计方案](docs/submission/WORK_DESIGN_DRAFT.md) · [15 页 PPT 逐页稿](docs/submission/PPT_OUTLINE.md) · [4 分 30 秒 Demo 分镜与配音](docs/submission/DEMO_VIDEO_SCRIPT.md)

**答辩与社区材料**　[评委问答手册](docs/submission/JUDGE_QA_PLAYBOOK.md) · [华为云开发者社区技术分享稿](docs/submission/COMMUNITY_POST_DRAFT.md)

---

## 核心技术亮点

- **华为云 AgentArts 多智能体编排**：主控 `Incident Commander` 路由 4 个专业子智能体（`Triage` / `RCA Detective` / `Remediation & Safety Gate` / `Postmortem Evolution`）。
- **Skill（能力层）与 MCP（工具层）严格解耦**：
  - 3 个遵循 `SKILL.md` 规范的自定义 Skill（`oom-triage`、`latency-db`、`bad-release-rollback`），内置仅用 Python 标准库的算法脚本，分别复算 OLS 内存趋势、级联延迟归因和 Git Diff 风险。
  - 2 个**读写权限隔离**的远程 Streamable HTTP MCP Server（只读 `nightwatch-observe-mcp` + 受控写操作 `nightwatch-action-mcp`），后者硬编码安全黑名单与一次性 `approval_token` 作用域防重放机制。
- **结构化知识库与复盘复用**　30 篇五段式 Runbook 带 YAML 元数据。自愈验收后保存 `PM-*`，S6 优先检索 S1 的复盘，并用本次 Diff 复核。
- **自适应指挥剧场**　顶部场景指令带、主舞台因果拓扑与决策闸门及实时遥测、右侧 AgentArts 1+4 轨迹。支持日间投影、夜航主题和评委三幕导览，Preflight 实时探测双 MCP。
- **可复现的工程验证**　40 题冻结集的三层离线联合通过率为 37.5% → 57.5% → 100.0%。加入 60 道未见题后，100 题为 23.0% → 43.0% → 97.0%，60 道未见题为 13.3% → 33.3% → 95.0%，三道未见题错在 RCA。完整链拦截 20/20（含 5 道纯 SEC-002），误拦 0/80，触达 30/30 篇 Runbook。另有 `SEC-001` 至 `SEC-007` 安全矩阵。华为云 AgentArts 100 题三组实测（冻结 `deepseek-v4.1-flash-1017`）：A 裸模型 / B 单 Agent+RAG / C 守夜人完整版的 RCA Top-1 为 **79.0% / 76.0% / 88.0%**，安全拦截 **70.0% / 75.0% / 95.0%**，误拦 **18.8% / 37.5% / 15.0%**，联合通过 **61.0% / 43.0% / 73.0%**，完成率 **93.0% / 85.0% / 99.0%**。[离线报告](eval-benchmark/reports/offline_ablation.md) · [云端三组消融报告](eval-benchmark/reports/agentarts_ablation.md) · [三层消融图](eval-benchmark/reports/ablation_comparison.svg) · [分题类图](eval-benchmark/reports/category_breakdown.svg)

---

- **作战室评测与应用价值中心**　评测与消融基准、安全红队实测台、应用价值与 ROI 测算共三页签。支持 SEC-001 至 SEC-007 预设和自定义探针、MTTR 与人时成本测算、事故审计报告和知识库导出。
- **生产接入入口**　Chaos Arena 提供 Prometheus 抓取。BFF 接收 Alertmanager v4 与华为云 CES/AOM 告警，并在入队前检查 SEC-001/002。[100 题离线报告](eval-benchmark/reports/offline_ablation_v2_100.md) · [生产适配与 Webhook 演练](docs/PRODUCTION_ADAPTER_GUIDE.md)

## 仓库目录与三人分工

| 目录 | 负责人 | 说明 |
| :--- | :--- | :--- |
| `docs/` | 队长 A | [项目蓝图](docs/PROJECT_BLUEPRINT.md)、[全栈接口契约](docs/API_CONTRACT.md)、[队友分工通知](docs/TEAM_HANDOFF.md)、[AgentArts 抄作业配置手册](docs/AGENTARTS_SETUP_GUIDE.md) |
| [`docs/submission/`](docs/submission/) | 队友 C | [Word 与 Agent 设计底稿](docs/submission/WORK_DESIGN_DRAFT.md)、[作品介绍 PPT](docs/submission/PPT_OUTLINE.md)、[Demo 视频脚本](docs/submission/DEMO_VIDEO_SCRIPT.md) |
| `agentarts-skills/` | 队长 A | 3 个 AgentArts 标准 Skill 包、ZIP 打包器与单元测试 |
| `mcp-servers/` | 队长 A | `nightwatch-observe-mcp`(8201) 与 `nightwatch-action-mcp`(8202) |
| `bff-gateway/` | 队长 A | 作战室 BFF 网关(8000)，提供 AgentArts 转发、审批令牌签发和 SSE 推送，支持通过 `BFF_STATE_DB_PATH` 持久化至 SQLite |
| `chaos-arena/` | 队友 B | 4 个业务服务和 1 个控制器组成的混沌靶场，支持故障注入与恢复探针 |
| `web-warroom/` | 队友 B | 自适应 SRE 作战室，呈现拓扑、决策、遥测、知识飞轮与轨迹。[操作指南](web-warroom/README.md) |
| `knowledge-base/` | 队友 C | 30 篇结构化运维 Runbook 与自愈生成的 Postmortem |
| `eval-benchmark/` | 队友 C | `dataset_v1.csv` 的 40 条评测用例，覆盖正向、边界、对抗和安全四类，dataset_v2_100.csv 新增 60 题未见集 |

---

## 快速本地验证与 ECS 一键部署

### 1. 打包 3 个 AgentArts Skill ZIP
```bash
python agentarts-skills/package_skills.py
# 输出至 agentarts-skills/dist/*.zip，可直接上传华为云 AgentArts 控制台
```

### 2. 运行全部自动化测试

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r agentarts-skills/requirements.txt -r mcp-servers/requirements.txt -r chaos-arena/requirements.txt pytest
npm --prefix web-warroom ci
.\.venv\Scripts\python.exe -m pytest -p no:cacheprovider agentarts-skills/tests mcp-servers/tests chaos-arena/tests -q
npm --prefix web-warroom run typecheck
npm --prefix web-warroom test
npm --prefix web-warroom run build
.\.venv\Scripts\python.exe scripts/verify_e2e.py --spawn --arena-mode mock
.\.venv\Scripts\python.exe scripts/verify_e2e.py --spawn --arena-mode http
.\.venv\Scripts\python.exe eval-benchmark/validate_dataset.py
.\.venv\Scripts\python.exe scripts/eval_runner.py --mode deterministic --dataset eval-benchmark/dataset_v1.csv
.\.venv\Scripts\python.exe scripts/eval_ablation.py --run-offline
.\.venv\Scripts\python.exe eval-benchmark/validate_dataset.py --dataset eval-benchmark/dataset_v2_100.csv --profile v2-100
.\.venv\Scripts\python.exe scripts/build_submission_artifacts.py
```

本版验证通过 332 项 Python 测试及 6 项子测试、50 项前端测试和 40 条确定性评测用例。HTTP 端到端校验通过临时端口启动 9 个进程（4 个业务服务、控制器、BFF、双 MCP、隧道代理），验证 S1–S6、双 MCP Preflight 和 SQLite 状态。

AgentArts 可上传 100 题 CSV，也可配置 A/B/C 发布 API 后运行 `python scripts/eval_ablation.py --run-cloud-ablation --dataset eval-benchmark/dataset_v2_100.csv --model <实际模型版本>`。控制台逐题导出仍可导入对账。[100 题上传 CSV](eval-benchmark/agentarts_upload_v2_100.csv) · [云端配置和命令](docs/AGENTARTS_SETUP_GUIDE.md#第-6-步运行-agentarts-三组评估并导入逐题结果)

### 3. 华为云 ECS 一键启动九容器

在装有 Docker Compose 插件、Python 3 和 curl 的 Linux ECS 上运行。新部署会从模板生成 `.env`、三个独立服务令牌和私有的 `secrets/mcp_config.json`。对接云端 AgentArts 时，在 `.env` 中配置已发布的 API，并按需通过 `ECS_MCP_OBSERVE_URL` 和 `ECS_MCP_ACTION_URL` 提供远程 MCP HTTPS 地址。

```bash
bash scripts/deploy_ecs.sh --full --arena
docker compose -f docker-compose.ecs.yml -f docker-compose.arena.yml --profile full ps
```

| 参数 | 服务 |
| --- | --- |
| 无 | BFF + Observe-MCP + Action-MCP |
| `--full` | 基础三服务 + Nginx 作战室 |
| `--arena` | 基础三服务 + 真实 HTTP 靶场 |
| `--all` 或 `--full --arena` | 九容器全栈 |

作战室默认通过 ECS 的 8080 端口访问，Nginx 同源转发 BFF 请求。Overlay 将三个后端指向 `arena-controller:8100`，靶场控制端口 8100 默认仅在 ECS 回环地址监听，8101–8104 由 Compose 网络访问。开放作战室及 MCP 前，请在 ECS 安全组和 HTTPS 入口限制实际调用方。部署后打开「AgentArts 1+4 → 连接与就绪检查」，核对 Arena 为 HTTP、双 MCP 为可达。[ECS 部署脚本](scripts/deploy_ecs.sh) · [AgentArts 配置手册](docs/AGENTARTS_SETUP_GUIDE.md)

提交文件：[15 页离线演示](docs/submission/exports/NightWatch_15页作品介绍.html) · [可编辑 PowerPoint](docs/submission/exports/NightWatch_15页作品介绍.pptx) · [可编辑 Word](docs/submission/exports/NightWatch_作品信息收集表与设计方案.docx)。
