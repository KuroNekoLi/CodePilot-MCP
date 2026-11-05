#!/usr/bin/env bash
set -Eeuo pipefail
set +x
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec bash "$PROJECT_ROOT/scripts/connect-macos.sh" --update
