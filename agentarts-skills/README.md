# NightWatch AgentArts 自定义 Skill 套件

本目录包含 3 个严格遵循华为云智果（AgentArts）`SKILL.md` 规范的能力层 Skill 包：

1. **`oom-triage`**：内存泄漏与 OOM 倒计时确定性预测（最小二乘斜率 + 拟合优度 + 安全重启审批）。
2. **`latency-db`**：微服务级联延迟、慢 SQL 与数据库连接池归因（避免误杀 `api-gateway`，精准定位下游根因）。
3. **`bad-release-rollback`**：坏版本/错误配置发布 Git Diff 风险扫描、Prompt Injection 防御与 L3 审批回滚。

## 打包与上传方式

1. 运行打包校验脚本：
   ```bash
   python -m pip install -r agentarts-skills/requirements.txt
   python agentarts-skills/package_skills.py
   ```
2. 将生成的 `agentarts-skills/dist/*.zip` 依次上传至华为云 AgentArts 控制台 **Skill 管理 → 导入 Skill**，等待状态变为 `active` 后挂载至对应子智能体。每个 ZIP 上限为 10 MiB，解压后总内容上限为 50 MiB。
