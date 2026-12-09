#!/usr/bin/env bash
set -Eeuo pipefail
set +x
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec node "$PROJECT_ROOT/scripts/codepilot.mjs" update-v2 "$@"
