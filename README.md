# 守夜人（NightWatch）—— 基于华为云 AgentArts 的云原生多智能体自治排障与安全自愈平台

> **第十一届华为 ICT 大赛中国区创新赛 · 赛题 2（基于华为云 AgentArts 智能体开发平台的 Agent 设计和应用）**

NightWatch 面向云原生微服务系统打造“7×24 AI 值班 SRE 团队”，将传统“告警问答”升级为 **多源取证 → 确定性根因定位 → L1/L2/L3 安全分级人工审批 → 自愈执行与健康验收 → Postmortem 复盘自动反哺知识库** 的完整闭环，并配套轻量级混沌故障靶场与自动化评估基准。

---

## 核心技术亮点

- **华为云 AgentArts 多智能体编排**：主控 `Incident Commander` 路由 4 个专业子智能体（`Triage` / `RCA Detective` / `Remediation & Safety Gate` / `Postmortem Evolution`）。
- **Skill（能力层）与 MCP（工具层）严格解耦**：
  - 3 个遵循 `SKILL.md` 规范的自定义 Skill（`oom-triage`、`latency-db`、`bad-release-rollback`），内置零依赖 Python 确定性算法脚本（OLS 内存泄漏预测、级联延迟归因打分、Git Diff 风险扫描），杜绝纯 LLM 口算幻觉。
  - 2 个**读写权限隔离**的远程 Streamable HTTP MCP Server（只读 `nightwatch-observe-mcp` + 受控写操作 `nightwatch-action-mcp`），后者硬编码安全黑名单与一次性 `approval_token` 作用域防重放机制。
- **结构化知识库与自进化闭环**：统一 YAML 元信息 + 5 段式 Runbook/Postmortem 模板，自愈验收后自动沉淀新复盘草稿。

---

## 仓库目录与三人分工

| 目录 | 负责人 | 说明 |
| :--- | :--- | :--- |
| `docs/` | 队长 A | [项目蓝图](docs/PROJECT_BLUEPRINT.md)、[全栈接口契约](docs/API_CONTRACT.md)、[队友分工通知](docs/TEAM_HANDOFF.md)、[AgentArts 抄作业配置手册](docs/AGENTARTS_SETUP_GUIDE.md) |
| `agentarts-skills/` | 队长 A | 3 个 AgentArts 标准 Skill 包、ZIP 打包器与单元测试 |
| `mcp-servers/` | 队长 A | `nightwatch-observe-mcp`(8201) 与 `nightwatch-action-mcp`(8202) |
| `bff-gateway/` | 队长 A | 作战室 BFF 网关(8000)：AgentArts 转发、审批令牌签发与 SSE 流推送 |
| `chaos-arena/` | 队友 B | 轻量级 4 服务 Docker 混沌靶场（故障注入与真恢复） |
| `web-warroom/` | 队友 B | SRE 作战室可视化三栏前端（拓扑 + 指标 + 审批卡 + 思维轨迹） |
| `knowledge-base/` | 队友 C | 30 篇结构化运维 Runbook 与自愈生成的 Postmortem |
| `eval-benchmark/` | 队友 C | 40 条四类评测基准集与 AgentArts 对比实验报告 |

---

## 快速本地验证与 ECS 一键部署

### 1. 打包 3 个 AgentArts Skill ZIP
```bash
python agentarts-skills/package_skills.py
# 输出至 agentarts-skills/dist/*.zip，可直接上传华为云 AgentArts 控制台
```

### 2. 运行全部自动化测试
```bash
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r mcp-servers/requirements.txt pytest
.\.venv\Scripts\python.exe -m pytest agentarts-skills/tests mcp-servers/tests -v
```

### 3. 华为云 ECS 一键上线双 MCP + BFF 网关
```bash
cp .env.example .env
# 编辑 .env 填入强随机 Token 及 AgentArts API 信息
docker compose -f docker-compose.ecs.yml up -d --build
```
