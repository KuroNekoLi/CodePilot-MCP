#!/usr/bin/env python3
"""Verified SQLite snapshots and a shared immutable content-addressed artifact pool."""
from contextlib import closing
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
from datetime import datetime, timezone

def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def sync_dir(path):
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

def verify(path, size, sha):
    if path.parent.is_symlink() or path.is_symlink() or not path.is_file() or path.stat().st_size != size or digest(path) != sha:
        raise RuntimeError(f"Invalid backup object: {sha}")

def refs(database):
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise RuntimeError("SQLite integrity check failed")
        rows = db.execute("SELECT sha256,size_bytes,storage_key FROM coordinator_artifacts ORDER BY sha256").fetchall()
    for sha, size, key in rows:
        if not re.fullmatch(r"[a-f0-9]{64}", sha) or key != f"{sha[:2]}/{sha}" or size < 0:
            raise RuntimeError("Invalid artifact identity")
    return rows

def snapshot(root, database, copy_object, stamp, reserve=512*1024*1024):
    root = root.resolve()
    objects, snapshots = root / "objects", root / "snapshots"
    objects.mkdir(parents=True, exist_ok=True)
    snapshots.mkdir(parents=True, exist_ok=True)
    rows = refs(database)
    missing = []
    for sha, size, key in rows:
        target = objects / key
        if target.exists() or target.is_symlink():
            verify(target, size, sha)
        else:
            missing.append((sha, size, key))
    required = sum(size for _,size,_ in missing) + database.stat().st_size + reserve
    if shutil.disk_usage(root).free < required:
        raise RuntimeError(f"Insufficient incremental backup space: need {required} bytes")
    for sha, size, key in missing:
        target = objects / key
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".object-", dir=target.parent) as tmp:
            part = Path(tmp) / "data"
            copy_object(key, part)
            verify(part, size, sha)
            with part.open("r+b") as stream:
                os.fsync(stream.fileno())
            os.replace(part, target)
            sync_dir(target.parent)
            sync_dir(objects)
    # A snapshot is independently restorable using only the immutable pool.
    with tempfile.TemporaryDirectory(prefix=".snapshot-", dir=snapshots) as tmp:
        stage = Path(tmp) / "snapshot"
        stage.mkdir()
        db = stage / "coordinator.sqlite3"
        shutil.copyfile(database, db)
        with db.open("r+b") as stream:
            os.fsync(stream.fileno())
        manifest = {"schema_version": 2, "created_at_utc": stamp, "database_sha256": digest(db),
                    "artifacts": [{"sha256": sha, "size_bytes": size, "storage_key": key} for sha,size,key in rows]}
        manifest_path = stage / "backup-manifest.json"
        with manifest_path.open("w", encoding="utf-8") as stream:
            json.dump(manifest, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        sync_dir(stage)
        final = snapshots / stamp
        if final.exists():
            raise RuntimeError("Snapshot already exists")
        os.rename(stage, final)
        sync_dir(snapshots)
    return {"snapshot": str(final), "verified_artifacts": len(rows), "new_objects": len(missing),
            "new_object_bytes": sum(size for _,size,_ in missing), "database_bytes": database.stat().st_size}

def verify_snapshot(root, path):
    db = path / "coordinator.sqlite3"
    manifest = json.loads((path / "backup-manifest.json").read_text())
    rows = refs(db)
    expected = [{"sha256": sha, "size_bytes": size, "storage_key": key} for sha,size,key in rows]
    if manifest["schema_version"] != 2 or manifest["database_sha256"] != digest(db) or manifest["artifacts"] != expected:
        raise RuntimeError("Snapshot manifest mismatch")
    for sha,size,key in rows:
        verify(root / "objects" / key, size, sha)
    return len(rows)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--container", required=True)
    parser.add_argument("--data-dir", default="/var/lib/workflow-coordinator")
    parser.add_argument("--artifact-dir", default="/var/lib/workflow-coordinator/artifacts")
    args = parser.parse_args()
    os.umask(0o077)
    args.root.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    remote = f"{args.data_dir}/.backup-{stamp}.sqlite3"
    with tempfile.TemporaryDirectory(prefix=".database-", dir=args.root) as tmp:
        db = Path(tmp) / "coordinator.sqlite3"
        try:
            subprocess.run(["docker","exec",args.container,"node","dist/coordinator/backup-db.js",remote], check=True)
            subprocess.run(["docker","cp",f"{args.container}:{remote}",str(db)], check=True)
        finally:
            subprocess.run(["docker","exec",args.container,"rm","-f",remote], check=True)
        def copy_object(key, target):
            subprocess.run(["docker","cp",f"{args.container}:{args.artifact_dir}/{key}",str(target)], check=True)
        result = snapshot(args.root, db, copy_object, stamp)
        assert verify_snapshot(args.root, Path(result["snapshot"])) == result["verified_artifacts"]
        print(json.dumps(result))
    # Retain all immutable objects; GC requires an independent reachability audit.
    # Keep seven verified SQLite manifests. Never rotate legacy tar archives here.
    saved = sorted(p for p in (args.root / "snapshots").iterdir() if p.is_dir() and re.fullmatch(r"[0-9]{8}T[0-9]{12}Z", p.name))
    for old in saved[:-7]:
        shutil.rmtree(old)
    sync_dir(args.root / "snapshots")

if __name__ == "__main__":
    main()
