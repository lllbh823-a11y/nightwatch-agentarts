#!/usr/bin/env bash
set -euo pipefail
arena_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
arena_python="$arena_dir/../.venv/bin/python"
if [[ ! -x "$arena_python" ]]; then
    if [[ -f "$arena_dir/../.venv/Scripts/python.exe" ]]; then
        arena_python="$arena_dir/../.venv/Scripts/python.exe"
    else
        arena_python=python3
    fi
fi
exec "$arena_python" -B "$arena_dir/local_arena.py"
