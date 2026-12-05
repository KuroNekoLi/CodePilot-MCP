#!/usr/bin/env bash
set -euo pipefail

container_name="${COORDINATOR_CONTAINER_NAME:-migration-workflow-coordinator}"
backup_root="${COORDINATOR_BACKUP_DIR:-/opt/migration/backups/workflow-coordinator}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
snapshot="$(mktemp -d "${TMPDIR:-/tmp}/workflow-coordinator-backup.XXXXXX")"
trap 'rm -rf "$snapshot"' EXIT
mkdir -p "$backup_root"

docker exec "$container_name" node dist/coordinator/backup-db.js "/var/lib/workflow-coordinator/backup-${timestamp}.sqlite3"
docker cp "$container_name:/var/lib/workflow-coordinator/backup-${timestamp}.sqlite3" "$snapshot/coordinator.sqlite3"
docker exec "$container_name" rm -f "/var/lib/workflow-coordinator/backup-${timestamp}.sqlite3"
docker cp "$container_name:/var/lib/workflow-coordinator/artifacts" "$snapshot/artifacts"
tar -C "$snapshot" -czf "$backup_root/coordinator-${timestamp}.tar.gz" .
gzip -t "$backup_root/coordinator-${timestamp}.tar.gz"
find "$backup_root" -type f -name 'coordinator-*.tar.gz' -mtime +14 -delete
printf '%s\n' "$backup_root/coordinator-${timestamp}.tar.gz"
