#!/usr/bin/env bash
set -euo pipefail
umask 077

archive="${1:?Usage: restore-coordinator.sh BACKUP.tar.gz NEW_EMPTY_DESTINATION}"
destination="${2:?Usage: restore-coordinator.sh BACKUP.tar.gz NEW_EMPTY_DESTINATION}"
archive="$(realpath "$archive")"
destination="$(realpath -m "$destination")"
[[ ! -e "$destination" ]] || { echo 'restore destination already exists; choose a new isolated path' >&2; exit 2; }
parent="$(dirname "$destination")"
mkdir -p "$parent"
temp="$(mktemp -d "$parent/.coordinator-restore.XXXXXX")"
trap 'rm -rf "$temp"' EXIT

python3 - "$archive" <<'PY'
import sys,tarfile
with tarfile.open(sys.argv[1],'r:gz') as t:
    for member in t.getmembers():
        name=member.name
        while name.startswith('./'): name=name[2:]
        if name.startswith('/') or '..' in name.split('/') or member.issym() or member.islnk() or not (member.isfile() or member.isdir()):
            raise SystemExit('backup archive contains an unsafe path or entry')
PY
tar -xzf "$archive" -C "$temp" --no-same-owner
python3 - "$temp" <<'PY'
import hashlib,json,os,sys
root=sys.argv[1]
manifest=json.load(open(os.path.join(root,'backup-manifest.json'),encoding='utf8'))
if manifest.get('schema_version')!=1: raise SystemExit('unsupported backup manifest')
expected={item['path']:item for item in manifest['files']}
actual=set()
for current,dirs,names in os.walk(root,followlinks=False):
    if any(os.path.islink(os.path.join(current,d)) for d in dirs): raise SystemExit('restored path contains symlink')
    for name in names:
        path=os.path.join(current,name)
        if os.path.islink(path): raise SystemExit('restored file contains symlink')
        rel=os.path.relpath(path,root)
        if rel=='backup-manifest.json': continue
        actual.add(rel)
        item=expected.get(rel)
        if not item or os.path.getsize(path)!=item['size_bytes']: raise SystemExit('backup manifest size mismatch')
        digest=hashlib.sha256()
        with open(path,'rb') as f:
            for chunk in iter(lambda:f.read(1024*1024),b''): digest.update(chunk)
        if digest.hexdigest()!=item['sha256']: raise SystemExit('backup manifest hash mismatch')
if actual!=set(expected): raise SystemExit('backup manifest file set mismatch')
PY
if [[ -n "${COORDINATOR_VERIFY_IMAGE:-}" ]]; then
  docker run --rm --network none --user 0:0 -v "$temp:/restore:ro" "$COORDINATOR_VERIFY_IMAGE" node dist/coordinator/verify-backup.js /restore/coordinator.sqlite3 /restore/artifacts
else
  node dist/coordinator/verify-backup.js "$temp/coordinator.sqlite3" "$temp/artifacts"
fi
mv "$temp" "$destination"
trap - EXIT
printf '%s\n' "$destination"
