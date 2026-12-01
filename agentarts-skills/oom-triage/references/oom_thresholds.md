# OOM 内存阈值与自愈安全参考规范

| 严重级别 | 判定条件 | 风险分级 | 建议动作 |
| :--- | :--- | :--- | :--- |
| **CRITICAL** | 内存使用率 >= 90% 或 `eta_oom_minutes <= 10` 分钟 | `L2_LOW_RISK` | 立即申请人工确认，抓取内存摘要后执行 `restart_service_with_mem_cap` |
| **HIGH** | 内存使用率 >= 80% 且确认单调泄漏（斜率 >= 2 MB/min, $R^2 \ge 0.75$） | `L2_LOW_RISK` | 申请审批执行优雅重启并开启本地缓存上限保护 |
| **MEDIUM** | 存在泄漏趋势但距离 OOM > 30 分钟 | `L1_READONLY` | 持续观测并通知研发排查内存快照，暂不重启 |
| **NORMAL** | 无单调上升趋势且利用率 < 80% | `L1_READONLY` | 无需变更 |

## 推荐自愈参数（白名单）
- `action_type`: `"restart_service_with_mem_cap"`
- `params`: `{"max_cache_entries": 10000, "capture_heap_summary": true}`
- **验收标准**：自愈后调用 `verify_service_health`，连续探针成功率 = 1.0 且 `memory_mb < 0.6 * memory_limit_mb`。
