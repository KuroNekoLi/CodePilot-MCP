#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

commit="${1:?commit SHA required}"
staging_root="${2:?source archive directory required}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid commit SHA" >&2; exit 2; }
[[ "$staging_root" == "/tmp/codepilot-coordinator-$commit" ]] || { echo "Unexpected staging path" >&2; exit 2; }

base=/opt/migration/apps/workflow-coordinator-production
compose_file="$base/compose.yml"
env_file="$base/.env"
project=workflow-coordinator-production
service=workflow-coordinator-production
container=migration-workflow-coordinator-production
registry_image="${3:-}"
image_revision="${4:-$commit}"
fingerprint="${5:-}"
if [[ -n "$registry_image" ]]; then
  [[ "$registry_image" =~ ^ghcr\.io/kuronekoli/codepilot-coordinator@sha256:[a-f0-9]{64}$ ]] || { echo "Invalid registry digest reference" >&2; exit 2; }
  [[ "$image_revision" =~ ^[a-f0-9]{40}$ && "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid image metadata" >&2; exit 2; }
  image="codepilot/workflow-coordinator:production-$image_revision-${registry_image##*:}"
else
  [[ "$image_revision" == "$commit" && -z "$fingerprint" ]] || exit 2
  image="codepilot/workflow-coordinator:production-$commit"
fi
state_file="$base/.deployment-state"
rollback_file="$base/rollback-image.txt"
lock_file=/run/lock/codepilot-coordinator-production-deploy.lock
source /usr/local/libexec/codepilot-coordinator-deployment-state.sh

exec 9>"$lock_file"
flock -n 9 || { echo "Coordinator deployment is already running" >&2; exit 1; }
[[ -f "$compose_file" && -f "$env_file" ]] || { echo "Production Compose files are missing" >&2; exit 1; }
source_dir="$staging_root/0.1.0/CodePilot_MCP_Mac_Setup"
[[ -n "$registry_image" || -f "$source_dir/Dockerfile.coordinator" ]] || { echo "Archived build context is missing" >&2; exit 1; }

compose_files=(-f "$compose_file")
publisher_overlay="$base/compose.publisher.yml"
[[ ! -e "$base/.publisher-deployment-state" ]] || { echo "PUBLISHER_DEPLOYMENT_RECOVERY_REQUIRED" >&2; exit 1; }
[[ ! -e "$base/.publisher-activation-state" ]] || { echo "PUBLISHER_FIRST_ACTIVATION_RECOVERY_REQUIRED" >&2; exit 1; }
if [[ -e "$publisher_overlay" ]]; then
  [[ -f "$publisher_overlay" && ! -L "$publisher_overlay" ]] || { echo "PUBLISHER_COMPOSE_OVERLAY_INVALID" >&2; exit 1; }
  [[ -f "$base/.publisher-activation-receipt.json" || -f "$base/.publisher-deployment-last-receipt.json" ]] || { echo "PUBLISHER_FIRST_ACTIVATION_REQUIRED" >&2; exit 1; }
  compose_files+=(-f "$publisher_overlay")
elif [[ -e "$base/.publisher-deployment-last-receipt.json" || -e "$base/.publisher-activation-receipt.json" ]]; then
  echo "PUBLISHER_COMPOSE_OVERLAY_MISSING" >&2; exit 1
fi
compose() { docker compose --project-name "$project" --env-file "$env_file" "${compose_files[@]}" "$@"; }
die() { echo "$*" >&2; exit 1; }
image_tag() {
  docker inspect --format '{{.Config.Image}}' "$container"
}
# Routine CI releases must never perform the breaking V3->V4 cutover.
curl --silent --show-error --fail http://127.0.0.1:18092/readyz | python3 -c 'import json,sys;x=json.load(sys.stdin);sys.exit(0 if x.get("status")=="ready" and x.get("schema_version")==4 and x.get("maintenance_protocol")==2 else 1)' || die "COORDINATOR_V2_CUTOVER_REQUIRED"
[[ ! -e "$state_file" ]] || die "NATIVE_DEPLOYMENT_RECOVERY_REQUIRED"
old_image="$(image_tag)"
[[ "$old_image" == codepilot/workflow-coordinator:* ]] || die "Unexpected current production image reference"
# Validate service/build/image explicitly without printing protected environment values.
configured_image="$(compose config --format json | python3 -c 'import json,sys;s=json.load(sys.stdin).get("services",{}).get("workflow-coordinator-production");sys.exit(1) if not s or s.get("build") or not isinstance(s.get("image"),str) else print(s["image"])')" || die "Production Compose must use the existing prebuilt image and expected service"
if [[ "$configured_image" != "$old_image" && "$configured_image" != "$image" ]]; then die "Production Compose image tag does not match the running or requested Coordinator"; fi
if [[ "$configured_image" == "$image" && "$configured_image" != "$old_image" && ! -f "$state_file" ]]; then die "Target image is configured without a matching deployment state"; fi
[[ "$(compose ps -q "$service")" != "" ]] || die "Production Coordinator service is not running"
[[ "$(docker inspect --format '{{.Name}}' "$container")" == "/$container" ]] || die "Unexpected production container identity"

if [[ -n "$registry_image" ]]; then
  echo "Pulling CI-built Coordinator image by immutable digest."
  docker pull "$registry_image"
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$registry_image")" == "$image_revision" ]] || die "Registry image revision mismatch"
  [[ "$(docker image inspect --format '{{ index .Config.Labels "io.codepilot.coordinator.build-fingerprint" }}' "$registry_image")" == "$fingerprint" ]] || die "Registry image fingerprint mismatch"
  # A digest-specific local alias preserves the existing Compose/rollback contract.
  docker tag "$registry_image" "$image"
else
  echo "Building Coordinator image for commit $commit (legacy manual fallback)."
  docker build --pull --file "$source_dir/Dockerfile.coordinator" --build-arg "VCS_REF=$commit" --tag "$image" "$source_dir"
fi
[[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" == "$image_revision" ]] || die "Built image revision label mismatch"
docker run --rm --network none --entrypoint python3 "$image" -c 'from pathlib import Path;p=Path("/app/skills/learning-content/chatgpt-learning-kit/learning_kit.py");assert p.is_file() and p.stat().st_mode & 0o444;p.open("rb").read(1)'

# The parent holds the existing flock; the owner-installed supervisor owns V2.
python3 /usr/local/libexec/codepilot-coordinator-deployment-v2.py "$image_revision" "$image" "$old_image" "$configured_image"
if [[ -n "$registry_image" ]]; then
  python3 /usr/local/libexec/codepilot-coordinator-image-retention.py "$image" "$old_image" || echo "Coordinator image cleanup deferred; deployment remains healthy." >&2
fi
echo "Production Coordinator V4 deployment verified: $image"
