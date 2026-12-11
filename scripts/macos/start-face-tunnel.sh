#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
exec python3 -I -B "$ROOT/scripts/macos/face_tunnel.py" "$ROOT" "$@"
