# OOM 内存阈值与自愈安全参考规范

| 严重级别 | 判定条件 | 风险分级 | 建议动作 |
| :--- | :--- | :--- | :--- |
| **CRITICAL** | 内存使用率 >= 90%，或确认泄漏且 `eta_oom_minutes <= 10` | `L2_LOW_RISK` | 立即申请人工确认，抓取内存摘要后执行 `restart_service_with_mem_cap` |
| **HIGH** | 确认泄漏，且内存使用率 >= 80% 或 `eta_oom_minutes <= 30` | `L2_LOW_RISK` | 申请审批执行优雅重启并开启本地缓存上限保护 |
| **MEDIUM** | 确认泄漏，且利用率低于 80%、距 OOM 超过 30 分钟 | `L1_READONLY` | 持续观测并通知研发排查内存快照，暂不重启 |
| **NORMAL** | 至少有两个不同时间点，且无确认泄漏、内存使用率低于 90% | `L1_READONLY` | 无需变更 |
| **INSUFFICIENT_DATA** | 不足两个不同时间点，且内存使用率低于 90% | `L1_READONLY` | 继续采样 |

确认泄漏需要至少 3 个不同时间点，跨度至少 1 分钟，斜率 >= 2 MB/min，拟合优度 `R² >= 0.75`。

## 推荐自愈参数（白名单）
- `action_type`: `"restart_service_with_mem_cap"`
- `params`: `{"max_cache_entries": 10000, "capture_heap_summary": true}`
- **验收标准**：自愈后调用 `verify_service_health`，连续探针成功率 = 1.0 且 `memory_mb < 0.6 * memory_limit_mb`。
