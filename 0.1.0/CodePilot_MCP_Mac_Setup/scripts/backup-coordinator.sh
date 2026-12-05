#!/usr/bin/env bash
set -euo pipefail
umask 077

container_name="${COORDINATOR_CONTAINER_NAME:-migration-workflow-coordinator}"
backup_root="${COORDINATOR_BACKUP_DIR:-/opt/migration/backups/workflow-coordinator}"
data_dir="${COORDINATOR_CONTAINER_DATA_DIR:-/var/lib/workflow-coordinator}"
artifact_dir="${COORDINATOR_CONTAINER_ARTIFACT_DIR:-/var/lib/workflow-coordinator/artifacts}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
remote_db="${data_dir}/.backup-${timestamp}.sqlite3"
snapshot="$(mktemp -d "${TMPDIR:-/tmp}/workflow-coordinator-backup.XXXXXX")"
trap 'rm -rf "$snapshot"' EXIT
mkdir -p "$backup_root"

docker exec "$container_name" node dist/coordinator/backup-db.js "$remote_db"
docker cp "$container_name:$remote_db" "$snapshot/coordinator.sqlite3"
docker exec "$container_name" rm -f "$remote_db"
docker cp "$container_name:$artifact_dir" "$snapshot/artifacts"
verify_image="${COORDINATOR_VERIFY_IMAGE:-$(docker inspect --format '{{.Config.Image}}' "$container_name")}"
docker run --rm --network none --user 0:0 -v "$snapshot:/restore" "$verify_image" node dist/coordinator/verify-backup.js /restore/coordinator.sqlite3 /restore/artifacts
python3 - "$snapshot/coordinator.sqlite3" <<'PY'
from pathlib import Path
import sys
database=Path(sys.argv[1])
for suffix in ("-wal","-shm","-journal"):
    Path(f"{database}{suffix}").unlink(missing_ok=True)
PY

python3 - "$snapshot" "$timestamp" <<'PY'
import hashlib,json,os,sys
root,stamp=sys.argv[1:]
files=[]
for current,dirs,names in os.walk(root,followlinks=False):
    if any(os.path.islink(os.path.join(current,d)) for d in dirs): raise SystemExit('backup contains a symlink')
    for name in names:
        path=os.path.join(current,name)
        if os.path.islink(path) or not os.path.isfile(path): raise SystemExit('backup contains an unsafe entry')
        rel=os.path.relpath(path,root); digest=hashlib.sha256()
        with open(path,'rb') as f:
            for chunk in iter(lambda:f.read(1024*1024),b''): digest.update(chunk)
        files.append({'path':rel,'size_bytes':os.path.getsize(path),'sha256':digest.hexdigest()})
manifest={'schema_version':1,'created_at_utc':stamp,'consistency':'SQLite online backup plus its complete artifact directory','files':sorted(files,key=lambda x:x['path']),'offsite_copy_configured':bool(os.environ.get('COORDINATOR_OFFSITE_DEST'))}
with open(os.path.join(root,'backup-manifest.json'),'w',encoding='utf8') as f: json.dump(manifest,f,ensure_ascii=False,indent=2)
PY

archive="$backup_root/coordinator-${timestamp}.tar.gz"
tar -C "$snapshot" -czf "$archive" .
gzip -t "$archive"
if [[ -n "${COORDINATOR_OFFSITE_DEST:-}" ]]; then
  command -v rclone >/dev/null || { echo 'COORDINATOR_OFFSITE_DEST requires rclone' >&2; exit 2; }
  rclone copyto "$archive" "${COORDINATOR_OFFSITE_DEST%/}/$(basename "$archive")" --immutable
fi
find "$backup_root" -type f -name 'coordinator-*.tar.gz' -mtime +14 -delete
printf '%s\n' "$archive"
