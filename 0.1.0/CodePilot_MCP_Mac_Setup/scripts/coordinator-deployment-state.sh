#!/usr/bin/env bash
# A stale rollback marker is safe only while the container still runs the
# rollback image saved in deployment-state; the deploy writes a fresh marker
# after the existing leases drain and before it changes the Compose image.
coordinator_rollback_record_consistent() {
  local running_image="$1" saved_rollback_image="$2" rollback_path="$3" recorded_image
  [[ -f "$rollback_path" ]] || return 0
  recorded_image="$(<"$rollback_path")"
  [[ "$recorded_image" == "$saved_rollback_image" || "$running_image" == "$saved_rollback_image" ]]
}
