#!/usr/bin/env bash
set -Eeuo pipefail
# Unified Owner-side VPS helper installer. Does not modify sudoers or SSH identities.
[[ "$EUID" -eq 0 && $# -eq 0 ]] || { echo "Run as the authorized VPS owner." >&2; exit 2; }
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
container="migration-workflow-coordinator-production"

docker exec "$container" test -f /app/dist/coordinator/maintenance-native-admin.js
docker exec "$container" test -f /app/dist/coordinator/schedule-native-admin.js

install -o root -g root -m 0755 "$script_dir/coordinator-maintenance-v2-admin.sh" /usr/local/sbin/codepilot-coordinator-maintenance-v2
install -o root -g root -m 0755 "$script_dir/coordinator-schedule-admin.sh" /usr/local/sbin/codepilot-coordinator-schedule-admin

echo "Installed unified Owner VPS helpers (maintenance-v2, schedule-admin)."
