#!/usr/bin/env bash
set -euo pipefail
umask 077

container_name="${COORDINATOR_CONTAINER_NAME:-migration-workflow-coordinator}"
backup_root="${COORDINATOR_BACKUP_DIR:-/opt/migration/backups/workflow-coordinator}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
snapshot="$(mktemp -d "${TMPDIR:-/tmp}/workflow-coordinator-backup.XXXXXX")"
archive_tmp=""
trap 'rm -rf "$snapshot"; if [ -n "$archive_tmp" ]; then rm -f "$archive_tmp"; fi' EXIT
mkdir -p "$backup_root"
suffix="$timestamp-$(basename "$snapshot")"
archive="$backup_root/coordinator-$suffix.tar.gz"
archive_tmp="$(mktemp "$backup_root/.coordinator-$suffix.XXXXXX")"

docker exec "$container_name" node dist/coordinator/backup-db.js "/var/lib/workflow-coordinator/backup-$suffix.sqlite3"
docker cp "$container_name:/var/lib/workflow-coordinator/backup-$suffix.sqlite3" "$snapshot/coordinator.sqlite3"
docker exec "$container_name" rm -f "/var/lib/workflow-coordinator/backup-$suffix.sqlite3"
docker cp "$container_name:/var/lib/workflow-coordinator/artifacts" "$snapshot/artifacts"
COPYFILE_DISABLE=1 tar -C "$snapshot" -czf "$archive_tmp" .
gzip -t "$archive_tmp"
chmod 600 "$archive_tmp"
# Publish only a fully written, verified archive on the same filesystem.
mv "$archive_tmp" "$archive"
archive_tmp=""
find "$backup_root" -type f -name 'coordinator-*.tar.gz' -mtime +14 -delete
printf '%s\n' "$archive"
