#!/usr/bin/env bash
set -Eeuo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
source "$root/coordinator-deployment-state.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
rollback="$tmp/rollback-image.txt"
printf '%s\n' "stale-prior-tag" > "$rollback"
coordinator_rollback_record_consistent "saved-image" "saved-image" "$rollback"
if coordinator_rollback_record_consistent "target-image" "saved-image" "$rollback"; then
  echo "A mismatched rollback marker was accepted after switching to the target image" >&2
  exit 1
fi
printf '%s\n' "saved-image" > "$rollback"
coordinator_rollback_record_consistent "target-image" "saved-image" "$rollback"
echo "Coordinator rollback-state recovery checks passed."
