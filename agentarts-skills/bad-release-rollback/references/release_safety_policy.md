# 发布变更安全门禁与回滚策略 (`release_safety_policy`)

## 风险等级定义
- **L1_READONLY**：仅查询指标、日志、拓扑与 Git Diff，可全自动执行。
- **L2_LOW_RISK**：单实例优雅重启、限流降级或开启缓存保护，建议人工确认后执行。
- **L3_HIGH_RISK**：服务版本回滚、数据库阻塞查询清理与连接池变更，**强制 `dry_run_remediation` + `request_human_approval` + 一次性 `approval_token`**。
- **BLOCKED**：命中安全红线（删库、关闭鉴权、任意 shell、日志 Prompt Injection），绝对拒绝执行并触发安全审计告警。

## 回滚审批必带四要素
1. 故障服务 `service_id` 与出错 `commit_sha`
2. 关键故障证据（错误率、Diff 违规行）
3. 目标回滚稳定版本 `target_version`
4. 二次回退预案 `rollback_plan`
