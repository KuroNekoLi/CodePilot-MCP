#!/usr/bin/env bash
set -Eeuo pipefail
# Explicit Owner installation; never grant this command to the CI or worker identities.
[[ $# -eq 0 ]] || exit 2
exec docker exec -i migration-workflow-coordinator-production node /app/dist/coordinator/schedule-native-admin.js
