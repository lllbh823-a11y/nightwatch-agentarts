#!/usr/bin/env bash
# Launch the core stack. start_full_stack.sh uses the same supervisor.
set -euo pipefail
set -m  # Give each background job its own process group.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
PYTHON_BIN="$REPO_ROOT/.venv/bin/python"
[[ -x "$PYTHON_BIN" ]] || PYTHON_BIN=python3
FULL=false
if [[ "${1:-}" == --full ]]; then FULL=true; fi

load_stack_env() {
  local line key value
  local assignment='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$'
  local single="^'([^']*)'[[:space:]]*(#.*)?$"
  local double='^"([^"]*)"[[:space:]]*(#.*)?$'
  local comment='[[:space:]]+#.*$'
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#$'\xef\xbb\xbf'}"
    [[ "$line" =~ $assignment ]] || continue
    key="${BASH_REMATCH[2]}"
    value="${BASH_REMATCH[3]}"
    case "$key" in
      ARENA_MODE|ARENA_BASE_URL|MOCK_ARENA_BRIDGE_URL|MCP_OBSERVE_TOKEN|MCP_ACTION_TOKEN|MCP_ALLOWED_ORIGINS|\
      INTERNAL_TELEMETRY_TOKEN|WARROOM_API_TOKEN|NIGHTWATCH_ENV|NIGHTWATCH_KB_ROOT|ALLOW_INSECURE_DEV_AUTH|\
      APPROVAL_PENDING_TTL_SEC|APPROVAL_TOKEN_TTL_SEC|BFF_STATE_DB_PATH|BFF_RATE_LIMIT_RPM|\
      BFF_CORS_ORIGINS|ALLOW_WILDCARD_CORS|ACTION_AUDIT_LOG_PATH|AGENTARTS_*) ;;
      *) continue ;;
    esac
    [[ -z "${!key+x}" ]] || continue
    if [[ "$value" =~ $single || "$value" =~ $double ]]; then
      value="${BASH_REMATCH[1]}"
    elif [[ "$value" == \"* || "$value" == \'* ]]; then
      echo "[ERROR] Invalid quoted .env value for $key" >&2
      return 1
    else
      if [[ "$value" == \#* ]]; then value=""; fi
      if [[ "$value" =~ $comment ]]; then value="${value%"${BASH_REMATCH[0]}"}"; fi
      value="${value%"${value##*[![:space:]]}"}"
    fi
    export "$key=$value"
  done < "$REPO_ROOT/.env"
}
if [[ -f .env ]]; then load_stack_env; fi

BFF_PORT="${BFF_PORT:-8000}"
OBS_PORT="${OBS_PORT:-8201}"
ACT_PORT="${ACT_PORT:-8202}"
WEB_PORT="${WEB_PORT:-5173}"
BIND_HOST="${BIND_HOST:-127.0.0.1}"

export ARENA_MODE="${ARENA_MODE:-mock}"
export ARENA_BASE_URL="${ARENA_BASE_URL:-http://127.0.0.1:8100/api/v1/arena}"
export MCP_OBSERVE_TOKEN="${MCP_OBSERVE_TOKEN:-nw-observe-dev-token}"
export MCP_ACTION_TOKEN="${MCP_ACTION_TOKEN:-nw-action-dev-token}"
export INTERNAL_TELEMETRY_TOKEN="${INTERNAL_TELEMETRY_TOKEN:-nw-internal-dev-token}"
export BFF_INTERNAL_URL="http://127.0.0.1:$BFF_PORT"
export BFF_TELEMETRY_URL="$BFF_INTERNAL_URL/api/v1/warroom/internal/telemetry"
BRIDGE_URL=""
if "$FULL"; then
  export ARENA_MODE=http ARENA_BASE_URL=http://127.0.0.1:8100/api/v1/arena
  export VITE_API_BASE_URL="$BFF_INTERNAL_URL" VITE_MOCK_MODE=false
  WEB_ORIGIN="http://127.0.0.1:$WEB_PORT"
  export BFF_CORS_ORIGINS="${BFF_CORS_ORIGINS:+$BFF_CORS_ORIGINS,}$WEB_ORIGIN,http://localhost:$WEB_PORT"
elif [[ "$ARENA_MODE" == mock ]]; then
  BRIDGE_URL="$BFF_INTERNAL_URL/api/v1/arena"
fi
export MOCK_ARENA_BRIDGE_URL=""

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nightwatch-stack.XXXXXXXX")"
PIDS=()
NAMES=()
CLEANED_UP=0
cleanup() {
  if (( CLEANED_UP )); then return; fi
  CLEANED_UP=1
  trap '' INT TERM
  local pid attempt running
  for pid in "${PIDS[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for ((attempt=0; attempt<30; attempt++)); do
    running=false
    for pid in "${PIDS[@]}"; do
      if kill -0 -- "-$pid" 2>/dev/null; then running=true; fi
    done
    if ! "$running"; then break; fi
    sleep 0.1
  done
  for pid in "${PIDS[@]}"; do
    kill -KILL -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_service() {
  local name="$1"
  shift
  "$@" >"$LOG_DIR/$name.log" 2>&1 &
  PIDS+=("$!")
  NAMES+=("$name")
}

fail() {
  echo "[ERROR] $* (logs: $LOG_DIR)" >&2
  local name
  for name in "${NAMES[@]}"; do
    echo "--- $name ---" >&2
    tail -n 30 "$LOG_DIR/$name.log" >&2
  done
  exit 1
}

assert_running() {
  local index
  for index in "${!PIDS[@]}"; do
    kill -0 "${PIDS[$index]}" 2>/dev/null || fail "${NAMES[$index]} exited unexpectedly"
  done
}

wait_url() {
  local url="$1" attempt
  for ((attempt=0; attempt<45; attempt++)); do
    assert_running
    if curl --noproxy '*' --max-time 2 -fsS "$url" >/dev/null 2>&1; then
      assert_running
      echo "[OK] $url"
      return
    fi
    sleep 0.35
  done
  fail "Timed out waiting for $url"
}

if "$FULL"; then
  start_service chaos-arena "$PYTHON_BIN" -B "$REPO_ROOT/chaos-arena/local_arena.py"
fi

start_service bff env OBSERVE_MCP_HEALTH_URL="http://127.0.0.1:$OBS_PORT/health" \
  ACTION_MCP_HEALTH_URL="http://127.0.0.1:$ACT_PORT/health" \
  "$PYTHON_BIN" -m uvicorn app:app --app-dir "$REPO_ROOT/bff-gateway" --host "$BIND_HOST" --port "$BFF_PORT" --workers 1
start_service observe env MOCK_ARENA_BRIDGE_URL="$BRIDGE_URL" "$PYTHON_BIN" -m uvicorn observe_mcp:app --app-dir "$REPO_ROOT/mcp-servers" --host "$BIND_HOST" --port "$OBS_PORT" --workers 1
start_service action env MOCK_ARENA_BRIDGE_URL="$BRIDGE_URL" "$PYTHON_BIN" -m uvicorn action_mcp:app --app-dir "$REPO_ROOT/mcp-servers" --host "$BIND_HOST" --port "$ACT_PORT" --workers 1
if "$FULL"; then
  start_service web npm --prefix "$REPO_ROOT/web-warroom" run dev -- --host 127.0.0.1 --port "$WEB_PORT" --strictPort
  wait_url http://127.0.0.1:8100/health
fi
wait_url "$BFF_INTERNAL_URL/health"
wait_url "http://127.0.0.1:$OBS_PORT/health"
wait_url "http://127.0.0.1:$ACT_PORT/health"
if "$FULL"; then wait_url "$WEB_ORIGIN/"; fi

echo "NightWatch stack READY (logs: $LOG_DIR). Ctrl+C to stop."
while true; do
  assert_running
  sleep 1
done
