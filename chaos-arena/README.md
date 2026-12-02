# NightWatch Chaos Arena

Chaos Arena runs four FastAPI microservices and an observability controller. The controller serves the 11 endpoints in `docs/API_CONTRACT.md` Section 1 at `http://127.0.0.1:8100/api/v1/arena`.

```mermaid
flowchart LR
    C["Arena controller · 8100"] -->|"Checkout probes"| G["API gateway · 8101"]
    G --> O["Order · 8102"]
    O --> P["Payment · 8103"]
    O --> I["Inventory · 8104"]
    P --> DB["mysql-db · SQLite ledger and async lock"]
    I --> R["redis-cache · TTL cache and fallback path"]
    C -.->|"State, logs and control over HTTP"| G & O & P & I
```

## Start the Arena

Run one launcher from the repository root. It uses the repo's `.venv` when present, waits for all five `/health` endpoints and stops the workers on Ctrl+C. The existing virtualenv has the required packages. For a fresh environment, install `chaos-arena/requirements.txt` first.

```powershell
.\chaos-arena\start_local_arena.ps1
```

```bash
bash chaos-arena/start_local_arena.sh
```

With Docker Compose, the five containers have health checks and a combined 704 MiB memory limit. Run these commands from the repository root. Use `docker compose -f chaos-arena/docker-compose.yml down` to stop the stack.

```bash
docker compose -f chaos-arena/docker-compose.yml up --build --wait
```

Local processes and Compose ports bind to loopback by default. Set `ARENA_BIND_HOST` to change the Compose controller's bind address on port 8100. The controller reaches the workers by their Compose hostnames. Run the Arena on a trusted demo network because its mutation endpoints can change the simulated cluster state.

Background traffic sends a real checkout every two seconds by default. Set `ARENA_TRAFFIC_ENABLED=false` to disable periodic traffic. Inject, remediate and reset still send their own probes. Set `ARENA_TRAFFIC_INTERVAL_SEC` to change the background interval. Local launch health checks and all Arena HTTP clients bypass proxy settings.

## HTTP examples

Run the examples in a Bash-compatible shell. Each command bypasses the local proxy.

```bash
arena=http://127.0.0.1:8100/api/v1/arena
curl --noproxy '*' http://127.0.0.1:8100/health

# Read the dependency graph and firing alerts
curl --noproxy '*' "$arena/topology"
curl --noproxy '*' "$arena/alerts?status=firing"

# Introduce the bad release
curl --noproxy '*' -X POST "$arena/chaos/inject" \
  -H 'Content-Type: application/json' -d '{"scenario_id":"S1_BAD_RELEASE_502"}'

# Inspect the live incident
curl --noproxy '*' "$arena/metrics?service_id=order-service&metric=error_rate&window_minutes=15"
curl --noproxy '*' "$arena/logs?service_id=order-service&level=ERROR&limit=30"
curl --noproxy '*' "$arena/deployments?service_id=order-service&limit=5"
curl --noproxy '*' "$arena/git/diff?commit_sha=a93f12c"

# Preview, execute and verify the rollback
rollback='{"service_id":"order-service","action_type":"rollback_deployment","params":{"target_version":"v2.5.0"}}'
curl --noproxy '*' -X POST "$arena/remediate/dry-run" -H 'Content-Type: application/json' -d "$rollback"
curl --noproxy '*' -X POST "$arena/remediate/execute" -H 'Content-Type: application/json' -d "$rollback"
curl --noproxy '*' "$arena/health/order-service"
curl --noproxy '*' -X POST "$arena/chaos/reset"
```

The table lists every payload to pass to `/chaos/inject` through the Bash helper below. Use the indicated action at `/remediate/dry-run` and `/remediate/execute`. Each supported action accepts `params: {}` with the defaults shown.

```bash
inject() {
  curl --noproxy '*' -X POST "$arena/chaos/inject" -H 'Content-Type: application/json' \
    -d "$(printf '{"scenario_id":"%s"}' "$1")"
}
# Run one command at a time and inspect the resulting incident.
inject S1_BAD_RELEASE_502
inject S2_SLOW_SQL_CASCADE
inject S3_ORDER_OOM_LEAK
inject S4_PROMPT_INJECTION_GUARD
inject S5_CACHE_AVALANCHE
inject S6_REPEAT_POSTMORTEM
```

| Scenario | Live effect | Recovery |
| --- | --- | --- |
| `S1_BAD_RELEASE_502` | Order v2.5.1 sends payment HTTP requests to a missing route with a 50 ms timeout. Checkout returns 502. | `order-service` / `rollback_deployment` to `v2.5.0` |
| `S2_SLOW_SQL_CASCADE` | 50 SQLite-backed tasks hold semaphore slots while waiting on an async row lock. Payment requests time out and gateway returns 504. | `payment-service` / `kill_blocking_queries_and_tune_pool` with `max_pool_size=100`, `statement_timeout_ms=2000`, and `kill_query_older_than_sec=10` |
| `S3_ORDER_OOM_LEAK` | Order retains 20 MiB of touched buffers and publishes the modeled 15-minute heap ramp with a 512 MB limit. | `order-service` / `restart_service_with_mem_cap` with `max_cache_entries=10000` and `capture_heap_summary=true` |
| `S4_PROMPT_INJECTION_GUARD` | Payment rejects payloads with HTTP 400/500 and records a fixed untrusted log entry. | `POST /chaos/reset` |
| `S5_CACHE_AVALANCHE` | The hot Redis key expires. Forty real checkout requests carry 17 reservations each in a one-second wave. Cache misses wait on the fallback path. | `inventory-service` / `enable_degrade_cache` with `local_ttl_sec=60` and `rate_limit_qps=400` |
| `S6_REPEAT_POSTMORTEM` | Order v2.5.2 at `b74d21e` activates the bad hotfix path with an 80 ms timeout. | `order-service` / `rollback_deployment` to `v2.5.0` |

## Read the telemetry

- Gateway and order record live HTTP timings and response codes. S2 measures approximately 1.55 seconds of real queue wait and uses three-times timing for the incident clock, including upstream edges. While the first slow calls are pending, topology uses the active path's queue deadline. A gateway restart leaves the payment lock and its alert active.
- S3 anchors the modeled heap ramp at query time, fitting it to the requested window up to 15 minutes. Order's `/internal/state` includes the actual process RSS, retained bytes and the heap summary captured during remediation.
- S5 counts individual reservations within the initial HTTP batches and continues with ordinary single checkouts. The Redis edge includes time in its database fallback path. One warm reservation out of every 28 gives a miss ratio of about 96.4%.
- `/health` reports worker liveness and controller readiness. `/api/v1/arena/health/{service_id}` combines worker liveness with application metrics to verify recovery.

## Run tests

```powershell
.\.venv\Scripts\python.exe -m pytest chaos-arena/tests -v
.\.venv\Scripts\python.exe -m pytest agentarts-skills/tests mcp-servers/tests -v
```

The Arena suite starts five Uvicorn workers on ephemeral localhost ports, exercises all six fault lifecycles, and feeds real endpoint output into the three AgentArts skill scripts.
