#!/usr/bin/env bash
set -Eeuo pipefail
set +x
action="${1:-}"
secret_id="${2:-}"
[[ "$secret_id" == 'postman' || "$secret_id" == 'bbc-worker' || "$secret_id" == 'muse-local-worker' || "$secret_id" == 'muse-local-connector' || "$secret_id" =~ ^tunnel_[a-z0-9_]{16,80}$ ]] || { printf 'Invalid secret identifier.\n' >&2; exit 2; }
service="CodePilot-MCP-Runtime-$secret_id"
if [[ "$secret_id" == 'postman' ]]; then service='CodePilot-MCP-Postman'; fi
if [[ "$secret_id" == 'bbc-worker' ]]; then service='CodePilot-MCP-BBC-Worker'; fi
case "$action" in
  load) exec /usr/bin/security find-generic-password -a "$(id -un)" -s "$service" -w ;;
  save-provisioned)
    [[ "$secret_id" == 'bbc-worker' ]] || exit 2
    trap 'unset runtime_key' EXIT
    IFS= read -r runtime_key
    [[ "$runtime_key" =~ ^[A-Za-z0-9._:-]{32,512}$ ]] || exit 1
    # No -U: a pre-existing or inaccessible credential is not replaced.
    printf 'add-generic-password -a "%s" -s "%s" -w "%s"\n' "$(id -un)" "$service" "$runtime_key" | /usr/bin/security -i >/dev/null
    ;;
  save)
    trap 'unset runtime_key' EXIT
    IFS= read -r -s -p "$secret_id API key (hidden; saved in macOS Keychain): " runtime_key
    printf '\n' >&2
    [[ -n "$runtime_key" && "$runtime_key" =~ ^[A-Za-z0-9._:-]+$ ]] || { printf 'Invalid key characters; Keychain unchanged.\n' >&2; exit 1; }
    # security reads the key from stdin, never from its process arguments.
    printf 'add-generic-password -U -a "%s" -s "%s" -w "%s"\n' "$(id -un)" "$service" "$runtime_key" | /usr/bin/security -i >/dev/null
    printf 'Stored for this macOS account. Re-run key to replace it.\n' >&2
    ;;
  *) printf 'Usage: tunnel-key-macos.sh save|load postman|bbc-worker|muse-local-worker|muse-local-connector|tunnel_ID\n' >&2; exit 2 ;;
esac
