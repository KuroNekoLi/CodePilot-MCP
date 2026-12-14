#!/usr/bin/env bash
# Run only in the VPS Owner's interactive terminal, never through a Worker.
set +x
set -Eeuo pipefail
shopt -s inherit_errexit
umask 077

readonly ROOT=/opt/migration/apps/muse-staging
readonly NET=muse-staging-phase421
readonly FRONT=muse-staging-phase421-front
readonly COORD=muse-staging-coordinator
readonly GATEWAY=muse-staging-gateway
readonly LABEL=io.codepilot.muse.owner-provision
readonly MARKER=muse-owner-provision-v1
readonly PORT=18093
D=()
started_coord=0
started_gateway=0
temp_credential=
release=
stage=preflight

fail() { printf 'MUSE_PROVISION_FAILED stage=%s reason=%s\n' "$stage" "$1" >&2; exit 1; }
docker_local() { "${D[@]}" "$@"; }
private_dir() {
  [[ -d $1 && ! -L $1 && $(stat -c '%u:%a' "$1") == "$(id -u):700" ]]
}
private_file() {
  [[ -f $1 && ! -L $1 && $(stat -c '%u:%a:%h' "$1") == "$(id -u):600:1" ]]
}
verify_archive() {
  local archive=$1 digest=$2 revision=$3
  [[ -f $archive && ! -L $archive && $digest =~ ^[a-f0-9]{64}$ &&
     $revision =~ ^[a-f0-9]{40}$ ]] || return 1
  [[ $(sha256sum "$archive" | cut -d' ' -f1) == "$digest" ]] || return 1
  [[ $(git get-tar-commit-id < "$archive") == "$revision" ]]
}
check_network() {
  local actual member members
  actual=$(docker_local network inspect --format '{{.Internal}} {{index .Labels "io.codepilot.muse.owner-provision"}}' "$NET") || return 1
  [[ $actual == "true $MARKER" ]] || return 1
  members=$(docker_local network inspect --format '{{range .Containers}}{{println .Name}}{{end}}' "$NET") || return 1
  while IFS= read -r member; do
    [[ -z $member || $member == "$COORD" || $member == "$GATEWAY" ]] || return 1
  done <<< "$members"
}
check_front_network() {
  local actual members member
  actual=$(docker_local network inspect --format '{{.Internal}} {{index .Labels "io.codepilot.muse.owner-provision"}}' "$FRONT") || return 1
  [[ $actual == "false $MARKER" ]] || return 1
  members=$(docker_local network inspect --format '{{range .Containers}}{{println .Name}}{{end}}' "$FRONT") || return 1
  while IFS= read -r member; do
    [[ -z $member || $member == "$GATEWAY" ]] || return 1
  done <<< "$members"
}
owned_container() {
  local primary="$NET"
  [[ $1 != "$GATEWAY" ]] || primary="$FRONT"
  [[ $(docker_local container inspect --format '{{index .Config.Labels "io.codepilot.muse.owner-provision"}} {{.HostConfig.NetworkMode}}' "$1") == "$MARKER $primary" ]]
}
exact_networks() {
  local actual
  actual=$(docker_local container inspect --format '{{range $k,$v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$1" | awk 'NF' | sort) || return 1
  [[ $actual == "$2" ]]
}
cleanup() {
  local rc=$?
  trap - EXIT
  if (( rc != 0 )); then
    if (( started_gateway )); then docker_local rm -f "$GATEWAY" >/dev/null 2>&1 || true; fi
    if (( started_coord )); then docker_local rm -f "$COORD" >/dev/null 2>&1 || true; fi
    printf 'MUSE_PROVISION_STOPPED stage=%s; staging state preserved\n' "$stage" >&2
  fi
  [[ -z $temp_credential ]] || rm -f -- "$temp_credential"
  exit "$rc"
}
choose_docker() {
  if /usr/bin/docker --host unix:///var/run/docker.sock info >/dev/null 2>&1; then
    D=(/usr/bin/docker --host unix:///var/run/docker.sock)
  elif sudo -n /usr/bin/docker --host unix:///var/run/docker.sock info >/dev/null 2>&1; then
    D=(sudo -n /usr/bin/docker --host unix:///var/run/docker.sock)
  else fail DOCKER_OWNER_PERMISSION_REQUIRED; fi
}
# /proc/meminfo values are KiB. SwapFree (not SwapTotal) is the actual
# additional build headroom; swap never substitutes for runtime physical RAM.
memory_preflight() {
  local phase=$1 meminfo=${2:-/proc/meminfo}
  local available swap_free total min_ram min_combined
  case "$phase" in
    initial) min_ram=768; min_combined=768 ;;
    build) min_ram=768; min_combined=2560 ;;
    runtime) min_ram=960; min_combined=960 ;;
    gateway) min_ram=448; min_combined=448 ;;
    *) fail MEMORY_PHASE_INVALID ;;
  esac
  local sample
  sample=$(awk '
    $1=="MemTotal:" || $1=="MemAvailable:" || $1=="SwapFree:" || $1=="SwapTotal:" {
      if (NF!=3 || $2 !~ /^[0-9]+$/ || $3!="kB" || ++seen[$1]!=1) bad=1
      value[$1]=$2
    }
    END {
      if (bad || seen["MemTotal:"]!=1 || seen["MemAvailable:"]!=1 ||
          seen["SwapFree:"]!=1 || seen["SwapTotal:"]!=1 ||
          value["MemTotal:"]<=0 || value["MemAvailable:"]>value["MemTotal:"] ||
          value["SwapFree:"]>value["SwapTotal:"]) exit 1
      printf "%.0f %.0f %.0f\n", value["MemAvailable:"],value["SwapFree:"],value["MemTotal:"]
    }' "$meminfo") || fail MEMORY_INFO_INVALID
  read -r available swap_free total <<< "$sample"
  printf 'MUSE_MEMORY phase=%s available_mib=%s swap_free_mib=%s total_mib=%s min_ram_mib=%s min_combined_mib=%s\n' \
    "$phase" "$((available/1024))" "$((swap_free/1024))" "$((total/1024))" "$min_ram" "$min_combined" >&2
  (( available >= min_ram * 1024 )) || fail "MEMORY_PHYSICAL_INSUFFICIENT_$phase"
  (( available + swap_free >= min_combined * 1024 )) || fail "MEMORY_COMBINED_INSUFFICIENT_$phase"
}
image_for() {
  local dockerfile=$1 tag=$2 revision=$3 digest=$4
  local expected="$revision $digest" actual
  actual=$(docker_local image inspect --format '{{index .Config.Labels "io.codepilot.muse.release"}} {{index .Config.Labels "io.codepilot.muse.archive"}}' "$tag" 2>/dev/null || true)
  if [[ $actual != "$expected" ]]; then
    # Build one image at a time; check fresh host headroom before each uncached build.
    memory_preflight build
    docker_local build --build-arg "VCS_REF=$revision" --label "io.codepilot.muse.release=$revision" --label "io.codepilot.muse.archive=$digest" -f "$dockerfile" -t "$tag" . >&2 || return 1
  fi
  [[ $(docker_local image inspect --format '{{index .Config.Labels "io.codepilot.muse.release"}} {{index .Config.Labels "io.codepilot.muse.archive"}}' "$tag") == "$expected" ]] || return 1
  docker_local image inspect --format '{{.Id}}' "$tag"
}
main() {
  [[ $# == 3 ]] || fail 'usage: bash muse-owner-provision.sh RELEASE.tar SHA256 COMMIT'
  [[ $(uname -s) == Linux && $(id -u) != 0 && -t 0 ]] || fail OWNER_INTERACTIVE_LINUX_REQUIRED
  for c in git tar sha256sum stat realpath flock openssl df awk find; do command -v "$c" >/dev/null || fail "MISSING_$c"; done
  local archive digest=$2 revision=$3
  archive=$(realpath -e -- "$1") || fail ARCHIVE_MISSING
  private_dir "$ROOT" && [[ $(realpath -e "$ROOT") == "$ROOT" ]] || fail STAGING_ROOT_INVALID
  verify_archive "$archive" "$digest" "$revision" || fail RELEASE_INTEGRITY
  printf 'Authorize isolated Muse staging enrollment and read-only deployment for %s? Type MUSE-STAGING: ' "$revision" >&2
  local consent
  IFS= read -r consent </dev/tty
  [[ $consent == MUSE-STAGING ]] || fail OWNER_AUTH_REQUIRED

  choose_docker
  [[ $(df -Pk "$ROOT" | awk 'NR==2{print $4}') -ge 4194304 ]] || fail STAGING_DISK_BELOW_4GIB
  memory_preflight initial
  [[ $(docker_local info --format '{{.OSType}}') == linux ]] || fail LINUX_DOCKER_REQUIRED

  # A previously unmarked state/control directory is never adopted or modified.
  local control="$ROOT/control" state="$ROOT/state" releases="$ROOT/releases"
  if [[ -e $control || -L $control || -e $state || -L $state ]]; then
    private_dir "$control" && private_dir "$state" &&
      private_file "$control/owner.marker" &&
      [[ $(cat "$control/owner.marker") == "$MARKER" ]] || fail FOREIGN_STATE
  else
    mkdir -m 700 "$control" "$state"
    printf '%s\n' "$MARKER" > "$control/owner.marker"
  fi
  [[ ! -e $control/provision.lock && ! -L $control/provision.lock ]] || private_file "$control/provision.lock" || fail LOCK_INVALID
  exec 9>>"$control/provision.lock"
  flock -n 9 || fail PROVISION_ALREADY_RUNNING
  [[ ! -e $releases && ! -L $releases ]] && mkdir -m 700 "$releases"
  private_dir "$releases" || fail RELEASES_INVALID
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  stage=release
  release=$(mktemp -d "$releases/$revision.XXXXXX")
  cp -- "$archive" "$release/release.tar"
  verify_archive "$release/release.tar" "$digest" "$revision" || fail RELEASE_INTEGRITY
  mkdir -m 700 "$release/source"
  # The parent remains 0700; Docker COPY must preserve readable Git file modes.
  (umask 022; tar --extract --file "$release/release.tar" --directory "$release/source" --no-same-owner --no-same-permissions)
  local source="$release/source/0.1.0/CodePilot_MCP_Mac_Setup"
  local provider="$source/scripts/muse-worker-enrollment-provider.mjs"
  [[ -f $provider && ! -L $provider ]] || fail PROVIDER_MISSING
  cmp -s -- "${BASH_SOURCE[0]}" "$source/scripts/muse-owner-provision.sh" || fail RUNNING_SCRIPT_MISMATCH
  (cd "$source" && sha256sum scripts/muse-owner-provision.sh scripts/muse-worker-enrollment-provider.mjs scripts/muse-owner-provision.test.mjs Dockerfile.coordinator Dockerfile.muse-gateway) > "$release/files.sha256"
  rm -f -- "$release/release.tar"
  cd "$source"

  stage=isolation
  if docker_local network inspect "$NET" >/dev/null 2>&1; then
    check_network || fail FOREIGN_NETWORK
  else
    docker_local network create --internal --label "$LABEL=$MARKER" "$NET" >/dev/null
  fi
  check_network || fail NETWORK_NOT_ISOLATED
  if docker_local network inspect "$FRONT" >/dev/null 2>&1; then
    check_front_network || fail FOREIGN_FRONT_NETWORK
  else
    docker_local network create --label "$LABEL=$MARKER" --opt com.docker.network.bridge.host_binding_ipv4=127.0.0.1 "$FRONT" >/dev/null
  fi
  check_front_network || fail FRONT_NETWORK_NOT_ISOLATED
  local container
  for container in "$GATEWAY" "$COORD"; do
    if docker_local container inspect "$container" >/dev/null 2>&1; then
      owned_container "$container" || fail FOREIGN_CONTAINER
    fi
  done
  # Stop only the dedicated, ownership-verified staging containers.
  for container in "$GATEWAY" "$COORD"; do
    if docker_local container inspect "$container" >/dev/null 2>&1; then
      docker_local rm -f "$container" >/dev/null
    fi
  done
  check_network && check_front_network || fail NETWORK_NOT_ISOLATED

  local unsafe_state
  unsafe_state=$(find "$state" \( -type l -o \( -type f -links +1 \) -o \( ! -type d ! -type f \) \) -print -quit) || fail STATE_SCAN_FAILED
  [[ -z $unsafe_state ]] || fail STATE_LINK_OR_SPECIAL_FILE

  stage=credentials
  local admin="$control/admin" connector="$control/connector" hash="$control/connector.sha256" worker="$control/worker"
  for file in "$admin" "$connector" "$hash" "$worker"; do
    if [[ -e $file || -L $file ]]; then private_file "$file" || fail PRIVATE_FILE_PERMISSIONS; fi
  done
  if [[ ! -e $admin ]]; then
    [[ ! -e $worker && ! -e $state/coordinator.sqlite3 ]] || fail ADMIN_CREDENTIAL_LOST
    openssl rand -hex 32 > "$admin"
  fi
  if [[ ! -e $connector ]]; then
    local connector_input
    printf 'Enter a dedicated 40–64 character base64url/hex key from your password manager (hidden): ' >&2
    IFS= read -rs connector_input </dev/tty
    printf '\n' >&2
    [[ $connector_input =~ ^[A-Za-z0-9_-]{40,64}$ ]] || fail CONNECTOR_KEY_INVALID
    printf '%s\n' "$connector_input" > "$connector"
    unset connector_input
  fi
  grep -Eq '^[A-Za-z0-9_-]{40,64}$' "$admin" && grep -Eq '^[A-Za-z0-9_-]{40,64}$' "$connector" || fail PRIVATE_VALUE_INVALID
  ! cmp -s "$admin" "$connector" || fail CREDENTIAL_REUSE
  tr -d '\r\n' < "$connector" | sha256sum | cut -d' ' -f1 > "$hash"
  private_file "$admin" && private_file "$connector" && private_file "$hash" || fail PRIVATE_FILE_PERMISSIONS

  stage=build
  local coordinator_image gateway_image
  coordinator_image=$(image_for Dockerfile.coordinator "codepilot/muse-owner-coordinator:$revision" "$revision" "$digest")
  gateway_image=$(image_for Dockerfile.muse-gateway "codepilot/muse-owner-gateway:$revision" "$revision" "$digest")
  [[ $coordinator_image =~ ^sha256:[a-f0-9]{64}$ && $gateway_image =~ ^sha256:[a-f0-9]{64}$ ]] || fail IMAGE_ID_INVALID

  stage=coordinator
  # 512 + 192 MiB container limits plus 256 MiB host/probe reserve.
  memory_preflight runtime
  local uidgid="$(id -u):$(id -g)"
  local common=(--label "$LABEL=$MARKER" --user "$uidgid" --cap-drop ALL --security-opt no-new-privileges --init --restart no)
  docker_local run -d --name "$COORD" "${common[@]}" --network "$NET" --network-alias migration-workflow-coordinator \
    --memory 512m --pids-limit 128 \
    --mount "type=bind,src=$state,dst=/var/lib/workflow-coordinator" \
    --mount "type=bind,src=$admin,dst=/run/muse-owner/admin,readonly" \
    --mount "type=bind,src=$provider,dst=/run/muse-owner/provider.mjs,readonly" \
    -e WORKFLOW_COORDINATOR_PORT=8090 -e WORKFLOW_COORDINATOR_MAX_ARTIFACT_STORAGE_BYTES=1073741824 \
    "$coordinator_image" node /run/muse-owner/provider.mjs serve >/dev/null
  started_coord=1
  local ready=0
  for ((i=0;i<30;i++)); do
    if docker_local exec "$COORD" node -e 'fetch("http://127.0.0.1:8090/readyz").then(r=>r.json()).then(v=>{if(v.status!=="ready"||v.schema_version!==4)process.exit(1)}).catch(()=>process.exit(1))' >/dev/null 2>&1; then ready=1; break; fi
    sleep 2
  done
  (( ready )) || fail COORDINATOR_UNAVAILABLE
  [[ -f $state/coordinator.sqlite3 && ! -L $state/coordinator.sqlite3 ]] || fail SQLITE_NOT_INITIALIZED
  local coordinator_ports
  coordinator_ports=$(docker_local port "$COORD") || fail COORDINATOR_PORT_INSPECTION_FAILED
  [[ -z $coordinator_ports ]] || fail COORDINATOR_EXPOSED
  exact_networks "$COORD" "$NET" || fail COORDINATOR_NETWORK_MISMATCH

  stage=enrollment
  temp_credential=$(mktemp "$control/worker.XXXXXX")
  docker_local exec "$COORD" node /run/muse-owner/provider.mjs enroll > "$temp_credential" || fail ENROLLMENT_REJECTED
  private_file "$temp_credential" && grep -Eq '^[A-Za-z0-9_-]{40,64}$' "$temp_credential" || fail WORKER_DELIVERY_INVALID
  if [[ -e $worker ]]; then
    cmp -s "$worker" "$temp_credential" || fail WORKER_CREDENTIAL_CHANGED
    rm -f -- "$temp_credential"
  else
    mv -- "$temp_credential" "$worker"
  fi
  temp_credential=
  ! cmp -s "$worker" "$connector" || fail CREDENTIAL_REUSE

  stage=gateway
  # Recheck remaining physical RAM after Coordinator startup (192 + 256 MiB).
  memory_preflight gateway
  local flags=(MUSE_ENABLE_LEASE_WRITES MUSE_ENABLE_PIPELINE_TOOLS MUSE_ENABLE_NATIVE_VALIDATION MUSE_ENABLE_PUBLICATION MUSE_ENABLE_EXECUTION MUSE_ENABLE_COMPLETION)
  local flag_args=() flag
  for flag in "${flags[@]}"; do flag_args+=(-e "$flag=0"); done
  docker_local create --name "$GATEWAY" "${common[@]}" --network "$FRONT" --read-only \
    --memory 192m --cpus 0.25 --pids-limit 64 --tmpfs /tmp:size=64m,nosuid,nodev \
    -p "127.0.0.1:$PORT:8091" \
    -e MUSE_COORDINATOR_BASE=http://migration-workflow-coordinator:8090/ \
    -e MUSE_WORKER_ID=muse-staging-worker -e MUSE_ALLOWED_HOST=muse.kuronekoli.uk \
    -e MUSE_WORKER_CREDENTIAL_FILE=/run/secrets/muse_worker_credential \
    -e MUSE_CLIENT_KEY_SHA256_FILE=/run/secrets/muse_client_key_sha256 \
    "${flag_args[@]}" \
    --mount "type=bind,src=$worker,dst=/run/secrets/muse_worker_credential,readonly" \
    --mount "type=bind,src=$hash,dst=/run/secrets/muse_client_key_sha256,readonly" \
    "$gateway_image" >/dev/null
  started_gateway=1
  docker_local network connect "$NET" "$GATEWAY"
  docker_local start "$GATEWAY" >/dev/null
  exact_networks "$GATEWAY" "$(printf '%s\n' "$NET" "$FRONT" | sort)" || fail GATEWAY_NETWORK_MISMATCH
  [[ $(docker_local port "$GATEWAY" 8091/tcp) == "127.0.0.1:$PORT" ]] || fail GATEWAY_BIND_INVALID
  check_network && check_front_network || fail NETWORK_NOT_ISOLATED
  for flag in "${flags[@]}"; do
    docker_local container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$GATEWAY" | grep -Fx "$flag=0" >/dev/null || fail WRITE_FLAG_ENABLED
  done

  stage=probe
  local probe=0
  for ((i=0;i<5;i++)); do
    if docker_local run --rm --network host --user "$uidgid" --read-only --cap-drop ALL --security-opt no-new-privileges \
        --mount "type=bind,src=$provider,dst=/run/muse-owner/provider.mjs,readonly" \
        --mount "type=bind,src=$connector,dst=/run/muse-owner/connector,readonly" \
        "$coordinator_image" node /run/muse-owner/provider.mjs verify; then probe=1; break; fi
    sleep 2
  done
  (( probe )) || fail MCP_ACCEPTANCE_FAILED
  docker_local update --restart unless-stopped "$COORD" "$GATEWAY" >/dev/null
  stage=accepted
  local report="$release/acceptance.txt"
  printf 'status=PASS\nrevision=%s\narchive_sha256=%s\nworker_id=muse-staging-worker\nplatform=linux\ncoordinator_image=%s\ngateway_image=%s\ncoordinator=isolated\nfeature_flags=all_zero\nmcp_initialize=PASS\nmcp_tools_list=PASS\nmcp_worker_status=PASS\npublic_tls_and_connector=OWNER_PENDING\n' \
    "$revision" "$digest" "$coordinator_image" "$gateway_image" > "$report"
  cat "$report"
  printf 'Report: %s\nOwner: configure TLS proxy to 127.0.0.1:%s, preserve Host and Authorization, then register the dedicated key in the official connector UI.\n' "$report" "$PORT"
}
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
