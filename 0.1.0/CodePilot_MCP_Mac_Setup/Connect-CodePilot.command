#!/usr/bin/env bash
set -Eeuo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
command -v node >/dev/null 2>&1 || { printf 'Install Node.js 22+ with npm first.\n' >&2; exit 1; }
node "$root/scripts/codepilot.mjs" setup
node "$root/scripts/codepilot.mjs" connect
