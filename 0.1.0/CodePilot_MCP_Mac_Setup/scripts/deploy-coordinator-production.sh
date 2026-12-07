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

compose() { docker compose --project-name "$project" --env-file "$env_file" -f "$compose_file" "$@"; }
die() { echo "$*" >&2; exit 1; }
maintenance_get() {
  docker exec "$container" node -e 'const t=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;if(!t)process.exit(21);fetch("http://127.0.0.1:8090/api/v1/admin/maintenance",{headers:{"x-coordinator-admin-token":t}}).then(async r=>{if(!r.ok)process.exit(22);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(23))'
}
live_lease_count() {
  docker exec "$container" node -e 'const Database=require("better-sqlite3"),path=require("node:path"),dir=process.env.WORKFLOW_COORDINATOR_DATA_DIR||".workflow-coordinator-data",db=new Database(path.join(dir,"coordinator.sqlite3"),{readonly:true,fileMustExist:true}),now=Date.now();try{let count=Number(db.prepare("SELECT COUNT(*) AS count FROM coordinator_jobs WHERE status=\u0027RUNNING\u0027 AND lease_until_ms>?").get(now).count);count+=Number(db.prepare("SELECT COUNT(*) AS count FROM coordinator_publications WHERE state IN (\u0027PUBLISHING\u0027,\u0027VERIFYING\u0027) AND publisher_lease_until_ms>?").get(now).count);const hasBatch=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type=\u0027table\u0027 AND name=\u0027coordinator_bbc_batch_state\u0027").get();if(hasBatch)count+=Number(db.prepare("SELECT COUNT(*) AS count FROM coordinator_bbc_batch_state WHERE id=1 AND discovery_sweep_id IS NOT NULL AND discovery_lease_until_ms>?").get(now).count);console.log(count)}finally{db.close()}'
}
maintenance_set() {
  local enabled="$1" generation="${2:-}"
  docker exec "$container" node -e 'const [enabled,generation]=process.argv.slice(1);const t=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;if(!t)process.exit(21);fetch("http://127.0.0.1:8090/api/v1/admin/maintenance",{method:"POST",headers:{"content-type":"application/json","x-coordinator-admin-token":t},body:JSON.stringify(generation?{enabled:enabled==="true",generation}:{enabled:enabled==="true"})}).then(async r=>{const b=await r.json();if(!r.ok){console.error(JSON.stringify(b));process.exit(22)}console.log(JSON.stringify(b))}).catch(()=>process.exit(23))' "$enabled" "$generation"
}
wait_drained() {
  local i status live
  for i in $(seq 1 180); do
    status="$(maintenance_get)"
    live="$(live_lease_count)"
    if python3 -c 'import json,sys;x=json.loads(sys.argv[1]);sys.exit(0 if x.get("enabled") and int(sys.argv[2])==0 else 1)' "$status" "$live"; then
      echo "Coordinator Safe Drain completed."
      return 0
    fi
    sleep 10
  done
  echo "Safe Drain timed out; deployment will leave maintenance active for remaining live leases." >&2
  return 1
}
image_tag() {
  docker inspect --format '{{.Config.Image}}' "$container"
}
mount_snapshot() {
  docker inspect --format '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}|{{.Destination}}|{{.RW}}{{println}}{{end}}' "$container" | sort
}
other_containers_snapshot() {
  docker ps -a --format '{{.Names}} {{.ID}}' | awk -v excluded="$container" '$1!=excluded' | sort
}
healthy() {
  local expected_revision="$1" response
  response="$(curl --silent --show-error --fail http://127.0.0.1:18092/healthz)" || return 1
  python3 -c 'import json,sys;sys.exit(0 if json.loads(sys.argv[1]).get("status")=="ok" else 1)' "$response" || return 1
  response="$(curl --silent --show-error --fail http://127.0.0.1:18092/readyz)" || return 1
  python3 -c 'import json,sys;x=json.loads(sys.argv[1]);sys.exit(0 if x.get("status")=="ready" and x.get("schema_version")==3 else 1)' "$response" || return 1
  [[ "$(docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$container")" == "$expected_revision" ]] || return 1
}
set_env_image() {
  local tag="$1"
  python3 - "$env_file" "$tag" <<'PY'
import os, pathlib, re, sys, tempfile
path=pathlib.Path(sys.argv[1]); tag=sys.argv[2]
raw=path.read_bytes(); text=raw.decode("utf-8")
matches=list(re.finditer(r"(?m)^WORKFLOW_COORDINATOR_IMAGE=.*$", text))
if len(matches)!=1: raise SystemExit("Expected exactly one WORKFLOW_COORDINATOR_IMAGE assignment")
updated=text[:matches[0].start()]+"WORKFLOW_COORDINATOR_IMAGE="+tag+text[matches[0].end():]
fd,name=tempfile.mkstemp(prefix=".env.deploy.",dir=path.parent)
try:
    with os.fdopen(fd,"wb") as out: out.write(updated.encode("utf-8")); out.flush(); os.fsync(out.fileno())
    st=path.stat(); os.chown(name,st.st_uid,st.st_gid); os.chmod(name,st.st_mode & 0o777)
    os.replace(name,path)
finally:
    if os.path.exists(name): os.unlink(name)
PY
}
recreate() {
  compose up -d --no-deps --no-build --pull never --force-recreate "$service"
}
disable_maintenance() {
  local generation="$1" status
  status="$(maintenance_set false "$generation")"
  python3 -c 'import json,sys;sys.exit(1 if json.loads(sys.argv[1]).get("enabled") else 0)' "$status"
}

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

before_mounts="$(mount_snapshot)"
before_others="$(other_containers_snapshot)"
maintenance="$(maintenance_get)"
already_enabled="$(python3 -c 'import json,sys;print("yes" if json.loads(sys.argv[1]).get("enabled") else "no")' "$maintenance")"
if [[ "$already_enabled" == no && ! -e "$state_file" && "$configured_image" == "$old_image" && -n "$registry_image" ]] &&
   [[ "$(docker inspect --format '{{.Image}}' "$container")" == "$(docker image inspect --format '{{.Id}}' "$image")" ]] &&
   healthy "$image_revision"; then
  echo "Coordinator already runs the requested digest; no restart or maintenance required."
  exit 0
fi
if [[ "$already_enabled" == yes ]]; then
  [[ -f "$state_file" ]] || die "Maintenance is already enabled without a deployment state; refusing to take ownership"
  read -r state_commit generation state_old_image < "$state_file"
  [[ -n "$generation" && "$generation" == "$(python3 -c 'import json,sys;print(json.loads(sys.argv[1]).get("generation", ""))' "$maintenance")" ]] || die "Existing maintenance generation does not match deployment state"
  [[ "$old_image" == "$state_old_image" || "$old_image" == "$image" ]] || die "Current image is neither the saved rollback image nor this target"
  [[ "$configured_image" == "$state_old_image" || "$configured_image" == "$image" ]] || die "Compose image does not match the saved rollback image or this target"
  coordinator_rollback_record_consistent "$old_image" "$state_old_image" "$rollback_file" || die "Rollback image record is inconsistent with the active image state"
  # Resume a prior failed backup/build attempt only while production still runs
  # the saved rollback image. The fenced Maintenance generation remains owned.
  printf '%s %s %s\n' "$commit" "$generation" "$state_old_image" > "$state_file"
  chmod 600 "$state_file"
  old_image="$state_old_image"
else
  maintenance="$(maintenance_set true)"
  generation="$(python3 -c 'import json,sys;x=json.loads(sys.argv[1]);sys.exit(1) if not x.get("enabled") or not x.get("generation") else print(x["generation"])' "$maintenance")"
  printf '%s %s %s\n' "$commit" "$generation" "$old_image" > "$state_file"
  chmod 600 "$state_file"
fi

updated=0
rollback() {
  local original="$1"
  echo "Deployment verification failed; restoring previous Coordinator image." >&2
  set_env_image "$old_image" || return 1
  recreate || return 1
  for _ in $(seq 1 60); do healthy "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$old_image" 2>/dev/null || true)" && break; sleep 5; done
  if ! healthy "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$old_image")" || [[ "$(docker inspect --format '{{.Image}}' "$container")" != "$(docker image inspect --format '{{.Id}}' "$old_image")" ]]; then
    echo "Rollback readiness failed; maintenance remains enabled." >&2
    return 1
  fi
  [[ "$(mount_snapshot)" == "$before_mounts" ]] || { echo "Rollback mount verification failed; maintenance remains enabled." >&2; return 1; }
  [[ "$(other_containers_snapshot)" == "$before_others" ]] || { echo "Unrelated container changed; maintenance remains enabled." >&2; return 1; }
  disable_maintenance "$generation" || { echo "Could not release maintenance after rollback." >&2; return 1; }
  rm -f "$state_file"
  echo "Previous image restored and Coordinator is ready." >&2
  return 0
}
on_error() {
  local code=$?
  trap - ERR
  if [[ "$updated" == 1 ]]; then rollback "$code" || true; fi
  exit "$code"
}
trap on_error ERR

wait_drained
printf '%s\n' "$old_image" > "$rollback_file"
chmod 600 "$rollback_file"
backup_tmp=/opt/migration/backups/workflow-coordinator-production/.tmp
install -d -m 700 "$backup_tmp"
available_bytes="$(df -PB1 "$backup_tmp" | awk 'NR==2 {print $4}')"
[[ "$available_bytes" =~ ^[0-9]+$ ]] && (( available_bytes >= 5 * 1024 * 1024 * 1024 )) || die "Insufficient filesystem space for consistent Coordinator backup"
COORDINATOR_CONTAINER_NAME="$container" \
COORDINATOR_BACKUP_DIR=/opt/migration/backups/workflow-coordinator-production \
TMPDIR="$backup_tmp" \
  bash "$base/backup-coordinator.sh"
updated=1
set_env_image "$image"
recreate
for _ in $(seq 1 60); do if healthy "$image_revision"; then break; fi; sleep 5; done
if ! healthy "$image_revision" || [[ "$(docker inspect --format '{{.Image}}' "$container")" != "$(docker image inspect --format '{{.Id}}' "$image")" ]]; then echo "New Coordinator image/health verification failed" >&2; false; fi
if [[ "$(mount_snapshot)" != "$before_mounts" ]]; then echo "SQLite/artifact volume mounts changed" >&2; false; fi
if [[ "$(other_containers_snapshot)" != "$before_others" ]]; then echo "An unrelated service container changed" >&2; false; fi
disable_maintenance "$generation"
updated=0
rm -f "$state_file"
echo "Production Coordinator deployed: $image"
echo "Verified: healthz, readyz schema v3, commit label, unchanged volumes and unrelated containers, maintenance disabled."
