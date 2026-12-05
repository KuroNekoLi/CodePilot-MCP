#!/usr/bin/env bash
set -euo pipefail

compose_file="${COORDINATOR_COMPOSE_FILE:-/opt/migration/apps/workflow-coordinator-staging/docker-compose.coordinator.yml}"
env_file="${COORDINATOR_ENV_FILE:-/opt/migration/apps/workflow-coordinator-staging/.env}"
project="workflow-coordinator-staging"
action="${1:-stop}"
volume_dir="${COORDINATOR_VOLUME_PATH:-/var/lib/docker/volumes/migration_workflow_coordinator_data/_data}"
volume_backup="${COORDINATOR_VOLUME_BACKUP:-$(dirname "$compose_file")/volume-pre-phase4a.tar.gz}"

docker_compose() {
  if docker info >/dev/null 2>&1; then
    docker compose "$@"
  else
    sudo -n docker compose "$@"
  fi
}

case "$action" in
  stop)
    docker_compose --project-name "$project" --env-file "$env_file" -f "$compose_file" stop workflow-coordinator
    ;;
  image)
    rollback_image="${2:?Usage: rollback-coordinator-staging.sh image <previous-image-tag>}"
    export WORKFLOW_COORDINATOR_IMAGE="$rollback_image"
    docker_compose --project-name "$project" --env-file "$env_file" -f "$compose_file" up -d --no-build --pull never workflow-coordinator
    ;;
  restore)
    rollback_image="${2:-codepilot/workflow-coordinator:phase2-v1}"
    [[ -f "$volume_backup" ]] || { echo "Staging volume backup not found: $volume_backup" >&2; exit 1; }
    docker_compose --project-name "$project" --env-file "$env_file" -f "$compose_file" stop workflow-coordinator
    sudo -n tar -xzf "$volume_backup" -C "$volume_dir"
    export WORKFLOW_COORDINATOR_IMAGE="$rollback_image"
    docker_compose --project-name "$project" --env-file "$env_file" -f "$compose_file" up -d --no-build --pull never workflow-coordinator
    ;;
  *)
    echo "Usage: rollback-coordinator-staging.sh [stop|image <previous-image-tag>|restore [previous-image-tag]]" >&2
    exit 2
    ;;
esac

# Deliberately preserve the staging database and artifact volume; do not use `down -v`.
