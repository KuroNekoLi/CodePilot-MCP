#!/usr/bin/env bash
set -Eeuo pipefail

command_line="${SSH_ORIGINAL_COMMAND:-}"
if [[ "$command_line" == "ghcr-login" ]]; then
  exec sudo -n /usr/local/sbin/codepilot-coordinator-ghcr-login
fi
read -r operation commit image revision fingerprint extra <<< "$command_line"
if [[ "$operation" == publisher-deploy ]]; then
  [[ -z "${extra:-}" ]] || { echo "Unsupported Publisher deployment command" >&2; exit 2; }
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid Publisher deployment commit" >&2; exit 2; }
  [[ "$image" =~ ^ghcr\.io/kuronekoli/codepilot-publisher@sha256:[a-f0-9]{64}$ ]] || { echo "Invalid Publisher registry digest" >&2; exit 2; }
  [[ "$revision" =~ ^[a-f0-9]{40}$ && "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid Publisher image metadata" >&2; exit 2; }
  exec sudo -n /usr/local/sbin/codepilot-publisher-deploy "$commit" "$image" "$revision" "$fingerprint"
fi
[[ "$operation" == deploy && -z "${extra:-}" ]] || { echo "Unsupported CI SSH command" >&2; exit 2; }
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid deployment commit" >&2; exit 2; }
[[ "$image" =~ ^ghcr\.io/kuronekoli/codepilot-coordinator@sha256:[a-f0-9]{64}$ ]] || { echo "Invalid registry digest" >&2; exit 2; }
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid image metadata" >&2; exit 2; }

exec sudo -n /usr/local/sbin/codepilot-coordinator-deploy \
  "$commit" "/tmp/codepilot-coordinator-$commit" "$image" "$revision" "$fingerprint"
