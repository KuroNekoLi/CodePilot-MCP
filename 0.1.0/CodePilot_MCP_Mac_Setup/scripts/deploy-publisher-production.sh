#!/usr/bin/env bash
set -Eeuo pipefail
commit="${1:-}"
image="${2:-}"
revision="${3:-}"
fingerprint="${4:-}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid Publisher commit" >&2; exit 2; }
[[ "$image" =~ ^ghcr\.io/kuronekoli/codepilot-publisher@sha256:[a-f0-9]{64}$ ]] || { echo "Invalid Publisher immutable digest" >&2; exit 2; }
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid Publisher image revision" >&2; exit 2; }
[[ "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid Publisher fingerprint" >&2; exit 2; }
exec python3 /usr/local/libexec/codepilot-publisher-deployment-v2.py "$commit" "$image" "$revision" "$fingerprint"
