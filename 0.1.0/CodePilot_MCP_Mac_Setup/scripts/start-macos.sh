#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL_ROOT="$(cd "$PROJECT_ROOT/../.." && pwd -P)"
graph_binary="$INSTALL_ROOT/tools/codebase-memory-0.12.1/bin/codebase-memory-mcp"

if [[ -z "${CODEPILOT_GRAPH_COMMAND:-}" && -x "$graph_binary" ]]; then
  export CODEPILOT_GRAPH_COMMAND="$graph_binary"
  export CODEPILOT_GRAPH_ARGS_JSON='["--ui=false"]'
  export CODEPILOT_GRAPH_WORKERS="${CODEPILOT_GRAPH_WORKERS:-1}"
  export CODEPILOT_GRAPH_MEMORY_MB="${CODEPILOT_GRAPH_MEMORY_MB:-4096}"
fi

if [[ -z "${CODEPILOT_SERENA_COMMAND:-}" && -x "$HOME/.local/bin/serena" ]]; then
  export CODEPILOT_SERENA_COMMAND="$HOME/.local/bin/serena"
  export CODEPILOT_SERENA_ARGS_JSON='["start-mcp-server","--project-from-cwd","--context=codex","--agent-interface=repl","--enable-web-dashboard=false","--open-web-dashboard=false"]'
fi

export CODEPILOT_JETBRAINS_URL="${CODEPILOT_JETBRAINS_URL:-http://127.0.0.1:64342/stream}"

postman_entry="$INSTALL_ROOT/tools/postman-mcp/node_modules/@postman/postman-mcp-server/dist/src/index.js"
if [[ -z "${CODEPILOT_POSTMAN_COMMAND:-}" && -f "$postman_entry" ]]; then
  if [[ -n "${POSTMAN_API_KEY:-}" ]] || security find-generic-password -a "$(id -un)" -s CodePilot-MCP-Postman >/dev/null 2>&1; then
    export CODEPILOT_POSTMAN_COMMAND=bash
    export CODEPILOT_POSTMAN_ARGS_JSON="$(node -p 'JSON.stringify([process.argv[1]])' "$PROJECT_ROOT/scripts/postman-macos.sh")"
  fi
fi

exec node "$PROJECT_ROOT/dist/index.js"
