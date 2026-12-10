#!/usr/bin/env bash
# Deploy NightWatch on ECS and write a private AgentArts MCP configuration.
set -euo pipefail
umask 077

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

usage() {
  echo "Usage: $0 [--full] [--arena] | --all"
  echo "  Default   BFF and both MCP services"
  echo "  --full    Add the Nginx War Room"
  echo "  --arena   Add the real HTTP Chaos Arena"
  echo "  --all     Equivalent to --full --arena"
}

FULL=false
ARENA=false
for option in "$@"; do
  case "$option" in
    --full) FULL=true ;;
    --arena) ARENA=true ;;
    --all) FULL=true; ARENA=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "[ERROR] Docker with the Compose plugin is required." >&2
  exit 1
fi

COMPOSE=(docker compose -f docker-compose.ecs.yml)
if "$ARENA"; then COMPOSE+=(-f docker-compose.arena.yml); fi
if "$FULL"; then COMPOSE+=(--profile full); fi

python3 - <<'PY'
import os
import re
import secrets
from pathlib import Path

path = Path(".env")
creating = not path.exists()
source = Path(".env.example") if creating else path
lines = source.read_text(encoding="utf-8-sig").splitlines()
required = {
    "MCP_OBSERVE_TOKEN": "observe",
    "MCP_ACTION_TOKEN": "action",
    "INTERNAL_TELEMETRY_TOKEN": "internal",
}
names = {**required, "WARROOM_API_TOKEN": "warroom"}
found = set()
for index, line in enumerate(lines):
    match = re.match(r"^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$", line)
    if not match:
        continue
    key, value = match.groups()
    if creating and key == "NIGHTWATCH_ENV":
        lines[index] = "NIGHTWATCH_ENV=production"
    if key in names:
        found.add(key)
        bare = re.split(r"(?:^|\s+)#", value, maxsplit=1)[0].strip().strip("'\"")
        if (key in required and not bare) or bare.lower().startswith("replace-with-"):
            lines[index] = f"{key}=nw-{names[key]}-{secrets.token_urlsafe(32)}"
for key in required.keys() - found:
    lines.append(f"{key}=nw-{names[key]}-{secrets.token_urlsafe(32)}")
updated = "\n".join(lines) + "\n"
if creating or updated != source.read_text(encoding="utf-8-sig"):
    temporary = path.with_name(f".env.tmp-{secrets.token_hex(6)}")
    try:
        temporary.write_text(updated, encoding="utf-8")
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
path.chmod(0o600)
PY

echo "[INFO] Building and starting NightWatch containers..."
if ! "${COMPOSE[@]}" up -d --build --wait --wait-timeout 120; then
  "${COMPOSE[@]}" logs --tail=50 >&2
  exit 1
fi

PUBLIC_HOST="${ECS_PUBLIC_HOST:-}"
if [[ -z "$PUBLIC_HOST" ]]; then
  PUBLIC_HOST="$(curl -fsS --max-time 3 https://ifconfig.me/ip 2>/dev/null \
    || curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || true)"
  PUBLIC_HOST="$(python3 -c 'import ipaddress, sys
try:
    print(ipaddress.ip_address(sys.argv[1].strip()))
except ValueError:
    print("<ECS_PUBLIC_IP>")
' "$PUBLIC_HOST")"
fi

CONFIG_PATH="$REPO_ROOT/secrets/mcp_config.json"
"${COMPOSE[@]}" config --format json | python3 -c '
import ipaddress
import json
import os
import secrets
import sys
from pathlib import Path

services = json.load(sys.stdin)["services"]
target, host = Path(sys.argv[1]), sys.argv[2]
target.parent.mkdir(mode=0o700, exist_ok=True)
try:
    if ipaddress.ip_address(host).version == 6:
        host = f"[{host}]"
except ValueError:
    pass
servers = {}
for name, port, key in (
    ("observe", 8201, "MCP_OBSERVE_TOKEN"),
    ("action", 8202, "MCP_ACTION_TOKEN"),
):
    service = f"{name}-mcp"
    token = services[service]["environment"].get(key)
    if not token or token.lower().startswith("replace-with-"):
        sys.exit(f"Missing a usable {key} in Compose configuration.")
    servers[f"nightwatch-{service}"] = {
        "url": os.getenv(f"ECS_MCP_{name.upper()}_URL") or f"http://{host}:{port}/mcp",
        "type": "streamableHttp",
        "headers": {"Authorization": f"Bearer {token}"},
    }
temporary = target.with_name(f".{target.name}.{secrets.token_hex(6)}")
try:
    temporary.write_text(json.dumps({"mcpServers": servers}, indent=2) + "\n", encoding="utf-8")
    temporary.chmod(0o600)
    temporary.replace(target)
finally:
    temporary.unlink(missing_ok=True)
' "$CONFIG_PATH" "$PUBLIC_HOST"
chmod 600 "$CONFIG_PATH"
echo "[OK] AgentArts MCP configuration: $CONFIG_PATH (tokens masked as nw-...**** in console output)"
