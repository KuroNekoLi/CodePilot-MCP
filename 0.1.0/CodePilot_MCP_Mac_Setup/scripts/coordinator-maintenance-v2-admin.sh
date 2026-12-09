#!/usr/bin/env bash
set -Eeuo pipefail
# Owner-installed fixed helper. Accepts only the V2 native admin JSON contract.
[[ $# -eq 0 ]] || exit 2
exec docker exec -i migration-workflow-coordinator-production node /app/dist/coordinator/maintenance-native-admin.js
