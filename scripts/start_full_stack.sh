#!/usr/bin/env bash
# Start the shared supervisor with the real Chaos Arena and War Room enabled.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "$SCRIPT_DIR/start_local_stack.sh" --full "$@"
