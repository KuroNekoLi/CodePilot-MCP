#!/usr/bin/env bash
set -Eeuo pipefail
# Deliberate Owner action; no sudoers or SSH enrollment changes.
[[ "$EUID" -eq 0 && $# -eq 0 ]] || { echo "Run as the authorized VPS owner." >&2; exit 2; }
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# Require an already-deployed compatible Coordinator image.
docker exec migration-workflow-coordinator-production test -f /app/dist/coordinator/schedule-native-admin.js
install -o root -g root -m 0755 "$script_dir/coordinator-schedule-admin.sh" /usr/local/sbin/codepilot-coordinator-schedule-admin
echo "Installed the fixed Owner schedule helper; existing SSH and Coordinator authorization remain mandatory."
