#!/usr/bin/env bash
set -Eeuo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL_ROOT="$(cd "$PROJECT_ROOT/../.." && pwd -P)"

if [[ -z "${POSTMAN_API_KEY:-}" ]]; then
  POSTMAN_API_KEY="$(security find-generic-password -a "$(id -un)" -s CodePilot-MCP-Postman -w 2>/dev/null)" || {
    printf 'Postman authentication is missing. Run scripts/configure-postman-macos.sh in Terminal.\n' >&2
    exit 1
  }
  export POSTMAN_API_KEY
fi
export POSTMAN_MCP_TELEMETRY=false
exec node "$INSTALL_ROOT/tools/postman-mcp/node_modules/@postman/postman-mcp-server/dist/src/index.js" --quiet --region "${CODEPILOT_POSTMAN_REGION:-us}" "$@"
