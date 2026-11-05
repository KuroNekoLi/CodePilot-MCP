#!/usr/bin/env bash
set -Eeuo pipefail
set +x
tunnel_id='tunnel_6ae53a0f73ac8191b0a64ecfceadb501'
printf 'Store the Mac Tunnel Runtime API key in macOS Keychain.\n'
printf 'Enter it only at the hidden system prompt; do not paste it into chat.\n'
IFS= read -r -s -p 'Paste the full Runtime API key: ' runtime_key
printf '\n'
if [[ "${#runtime_key}" -eq 128 || "$runtime_key" != sk-* || ! "$runtime_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
  printf 'Input looks incomplete or malformed. Keychain was not updated.\n' >&2
  exit 1
fi
# Feed the command to security through stdin so the key stays out of process arguments.
printf 'add-generic-password -U -a "%s" -s "%s" -w "%s"\n' \
  "$(id -un)" "CodePilot-MCP-Runtime-$tunnel_id" "$runtime_key" | security -i >/dev/null
saved_key="$(security find-generic-password -a "$(id -un)" -s "CodePilot-MCP-Runtime-$tunnel_id" -w)"
if [[ "$saved_key" != "$runtime_key" ]]; then
  printf 'Keychain readback did not match the input.\n' >&2
  exit 1
fi
unset runtime_key saved_key
printf 'Stored. Future updates can use scripts/update-macos.sh without entering the key.\n'
