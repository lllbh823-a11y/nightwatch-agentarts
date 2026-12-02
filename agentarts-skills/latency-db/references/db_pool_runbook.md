# 数据库连接池耗尽与慢 SQL 治理参考手册

## 常见日志指纹
- `HikariPool-1 - Connection is not available, request timed out`
- `Lock wait timeout exceeded; try restarting transaction`
- 长时间未提交的 `SELECT ... FOR UPDATE` 或全表扫描慢查询

## 安全自愈参数规范
- 对 `payment-service` 执行 `kill_blocking_queries_and_tune_pool`。
- **推荐参数**：
  ```json
  {
    "max_pool_size": 100,
    "statement_timeout_ms": 2000,
    "kill_query_older_than_sec": 10
  }
  ```
- `max_pool_size` 接受 10 到 200，`statement_timeout_ms` 接受 200 到 30000。可选的 `kill_query_older_than_sec` 接受 1 到 3600。只接受这三个参数，参数值均须为整数。
- **严禁操作**：严禁执行 `DROP TABLE`、`TRUNCATE`、`DELETE` 全表数据或直接关闭数据库连接校验。

## 验收 SLA
- 目标服务与 `api-gateway` P99 延迟恢复至 `< 500ms`
- `db_active_conns / db_max_conns < 70%`
- 错误率 `< 1%`
