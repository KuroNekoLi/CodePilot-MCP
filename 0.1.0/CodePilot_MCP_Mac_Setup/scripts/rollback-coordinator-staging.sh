#!/usr/bin/env bash
set -euo pipefail

compose_file="${COORDINATOR_COMPOSE_FILE:-/opt/migration/apps/workflow-coordinator-staging/docker-compose.coordinator.yml}"
env_file="${COORDINATOR_ENV_FILE:-/opt/migration/apps/workflow-coordinator-staging/.env}"
project="workflow-coordinator-staging"
action="${1:-stop}"

case "$action" in
  stop)
    docker compose --project-name "$project" --env-file "$env_file" -f "$compose_file" stop workflow-coordinator
    ;;
  image)
    rollback_image="${2:?Usage: rollback-coordinator-staging.sh image <previous-image-tag>}"
    export WORKFLOW_COORDINATOR_IMAGE="$rollback_image"
    docker compose --project-name "$project" --env-file "$env_file" -f "$compose_file" up -d --no-build --pull never workflow-coordinator
    ;;
  *)
    echo "Usage: rollback-coordinator-staging.sh [stop|image <previous-image-tag>]" >&2
    exit 2
    ;;
esac

# Deliberately preserve the staging database and artifact volume; do not use `down -v`.
