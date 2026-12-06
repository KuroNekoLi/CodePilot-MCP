#!/usr/bin/env bash
set -euo pipefail

# Root-owned target for a single authorized_keys forced command. The only
# privileged operation is the existing, device-bound enrollment provider.
readonly config=/etc/codepilot-bbc-enrollment.env
readonly provider=/opt/migration/apps/bbc-worker-enrollment-provider/scripts/bbc-worker-enrollment-provider.mjs

fail() { printf '%s\n' 'BBC_ENROLLMENT_NOT_GRANTED' >&2; exit 1; }

[[ $# -eq 0 && -f $config && ! -L $config ]] || fail
[[ $(stat -c '%U:%G:%a' "$config") == 'root:root:600' ]] || fail
[[ -r $provider && ! -L $provider ]] || fail

# This file contains only the administrator-assigned device identity and fixed
# service paths. The Coordinator admin token stays inside its running container.
# shellcheck disable=SC1090
source "$config"
[[ ${BBC_ENROLLMENT_ASSIGNED_PLATFORM:-} == win32 || ${BBC_ENROLLMENT_ASSIGNED_PLATFORM:-} == darwin ]] || fail
[[ ${BBC_ENROLLMENT_ASSIGNED_WORKER_ID:-} =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$ ]] || fail
[[ ${BBC_ENROLLMENT_ASSIGNED_DEVICE_ID:-} =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$ ]] || fail
[[ ${BBC_ENROLLMENT_COORDINATOR_CONTAINER:-} =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || fail

# Bound the untrusted SSH request before it reaches the provider.
request="$(head -c 4097)" || fail
[[ ${#request} -gt 0 && ${#request} -le 4096 ]] || fail

readonly nonce="$(cat /proc/sys/kernel/random/uuid)"
readonly temp="/tmp/codepilot-bbc-enrollment-${nonce}"
cleanup() {
  docker exec --user 0 "$BBC_ENROLLMENT_COORDINATOR_CONTAINER" rm -rf -- "$temp" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker exec --user 0 "$BBC_ENROLLMENT_COORDINATOR_CONTAINER" mkdir -m 755 -p "$temp/scripts" >/dev/null 2>&1 || fail
docker exec --user 0 "$BBC_ENROLLMENT_COORDINATOR_CONTAINER" ln -s /app/dist "$temp/dist" >/dev/null 2>&1 || fail
docker exec --user 0 -i "$BBC_ENROLLMENT_COORDINATOR_CONTAINER" \
  sh -c "cat > '$temp/scripts/bbc-worker-enrollment-provider.mjs'" < "$provider" || fail

readonly runner='process.env.BBC_WORKFLOW_COORDINATOR_URL="http://127.0.0.1:8090"; process.env.BBC_WORKFLOW_COORDINATOR_ADMIN_TOKEN=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN||""; process.env.BBC_ENROLLMENT_ASSIGNED_WORKER_ID=process.env.BBC_ENROLLMENT_WORKER_ID||""; process.env.BBC_ENROLLMENT_ASSIGNED_DEVICE_ID=process.env.BBC_ENROLLMENT_DEVICE_ID||""; process.env.BBC_ENROLLMENT_ASSIGNED_PLATFORM=process.env.BBC_ENROLLMENT_PLATFORM||""; process.env.NODE_OPTIONS=""; await import(process.env.BBC_ENROLLMENT_PROVIDER_MODULE);'
result="$(printf '%s\n' "$request" | docker exec -i \
  -e "BBC_ENROLLMENT_PROVIDER_MODULE=$temp/scripts/bbc-worker-enrollment-provider.mjs" \
  -e "BBC_ENROLLMENT_WORKER_ID=$BBC_ENROLLMENT_ASSIGNED_WORKER_ID" \
  -e "BBC_ENROLLMENT_DEVICE_ID=$BBC_ENROLLMENT_ASSIGNED_DEVICE_ID" \
  -e "BBC_ENROLLMENT_PLATFORM=$BBC_ENROLLMENT_ASSIGNED_PLATFORM" \
  "$BBC_ENROLLMENT_COORDINATOR_CONTAINER" node --input-type=module -e "$runner" 2>/dev/null)" || fail

# The provider validates the Coordinator response and emits this one JSON
# credential packet only to the authenticated SSH caller's stdout.
[[ $result == *'"worker_id"'* && $result == *'"credential"'* ]] || fail
printf '%s\n' "$result"
