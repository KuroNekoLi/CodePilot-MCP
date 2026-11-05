#!/usr/bin/env bash
set -Eeuo pipefail
set +x

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
WINDOWS_TUNNEL_ID='tunnel_6ae523d08e6c81918258e80b8238cf81'
MACOS_TUNNEL_ID='tunnel_6ae53a0f73ac8191b0a64ecfceadb501'
update_only=false
case "${1:-}" in
  '') ;;
  --update) update_only=true ;;
  *) printf 'Usage: bash scripts/connect-macos.sh [--update]\n' >&2; exit 2 ;;
esac

fail() {
  printf 'CodePilot macOS connection failed: %s\n' "$1" >&2
  exit 1
}

[[ "$(uname -s)" == 'Darwin' ]] || fail 'This launcher must run on macOS.'
command -v node >/dev/null 2>&1 || fail 'Node.js 22+ is required. Install it on this Mac, then run this launcher again.'
command -v npm >/dev/null 2>&1 || fail 'npm is required. Install Node.js 22+ on this Mac.'
command -v tunnel-client >/dev/null 2>&1 || fail 'The official OpenAI tunnel-client is not in PATH. Install the macOS release from https://github.com/openai/tunnel-client/releases, then run this launcher again.'

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
(( node_major >= 22 )) || fail "Node.js 22+ is required; found $(node --version)."

tunnel_id=''
if ! "$update_only"; then
  read -r -p "Tunnel ID assigned to this Mac [$MACOS_TUNNEL_ID]: " tunnel_id
fi
tunnel_id="${tunnel_id:-$MACOS_TUNNEL_ID}"
[[ "$tunnel_id" =~ ^tunnel_([a-z0-9]{32}|[a-z0-9]{4}_[a-z0-9]{32})$ ]] || fail 'The Tunnel ID format is invalid.'

if [[ "$tunnel_id" == "$WINDOWS_TUNNEL_ID" ]]; then
  printf '\nThis is the Tunnel ID currently used by the Windows runtime.\n'
  printf 'Only one active tunnel-client may serve a stdio MCP per Tunnel ID.\n'
  printf 'Stop the Windows runtime before continuing on Mac.\n'
  read -r -p 'Type CONNECT only after the Windows runtime has stopped: ' confirmation
  [[ "$confirmation" == 'CONNECT' ]] || fail 'Confirmation was not provided; no Tunnel connection was started.'
fi

if [[ -z "${CONTROL_PLANE_API_KEY:-}" ]]; then
  CONTROL_PLANE_API_KEY="$(security find-generic-password -a "$(id -un)" -s "CodePilot-MCP-Runtime-$tunnel_id" -w 2>/dev/null)" || CONTROL_PLANE_API_KEY=''
fi
if [[ -z "$CONTROL_PLANE_API_KEY" ]]; then
  if "$update_only"; then
    fail 'Runtime key is not available. Run scripts/configure-tunnel-key-macos.sh once in Terminal. The running Tunnel was not stopped.'
  fi
  read -r -s -p 'CodePilot MCP Tunnel Runtime API key (input hidden): ' CONTROL_PLANE_API_KEY
  printf '\n'
fi
[[ -n "$CONTROL_PLANE_API_KEY" ]] || fail 'No runtime API key was entered.'
cleanup() {
  unset CONTROL_PLANE_API_KEY
}
trap cleanup EXIT

printf 'CodePilot project: %s\n' "$PROJECT_ROOT"
cd "$PROJECT_ROOT"
# Reinstall only when the lockfile or Node major version changes during updates.
dependency_id="$(shasum -a 256 package-lock.json | cut -d ' ' -f 1)-node$node_major"
dependency_stamp='node_modules/.codepilot-macos-dependencies'
if ! "$update_only" || [[ ! -f "$dependency_stamp" ]] || [[ "$(cat "$dependency_stamp")" != "$dependency_id" ]]; then
  npm ci
  printf '%s\n' "$dependency_id" > "$dependency_stamp"
fi
npm run build
export CONTROL_PLANE_API_KEY

mcp_entry="$PROJECT_ROOT/scripts/start-macos.sh"
mcp_command="bash \"$mcp_entry\""

# Collect the credential before stopping a working runtime, then load this build.
runtime_status="$(tunnel-client runtimes status codepilot-macos --json 2>/dev/null || true)"
if printf '%s' "$runtime_status" | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{try{process.exit(JSON.parse(s).process_running===true?0:1)}catch{process.exit(1)}})'; then
  tunnel-client runtimes stop codepilot-macos
fi

tunnel-client runtimes connect \
  --alias codepilot-macos \
  --profile codepilot-macos \
  --tunnel-id "$tunnel_id" \
  --mcp-command "$mcp_command" \
  --runtime-api-key env:CONTROL_PLANE_API_KEY

tunnel-client runtimes status codepilot-macos --json
printf '\nIf the runtime is ready, configure ChatGPT to use this Tunnel ID.\n'
