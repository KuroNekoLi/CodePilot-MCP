#!/usr/bin/env python3
"""Maintenance-only reverse cleanup of never-started BBC deferred jobs."""
import argparse
import collections
import datetime
import hashlib
import json
import os
import pathlib
import re
import sqlite3
import time

CHANNEL = "UC16niRr50-MSBwiO3YDb3RA"
WINDOW = 168 * 3600
p = argparse.ArgumentParser()
p.add_argument("--database", required=True)
p.add_argument("--manifest", required=True)
p.add_argument("--backup-dir")
p.add_argument("--apply", action="store_true")
a = p.parse_args()
m = json.loads(pathlib.Path(a.manifest).read_text(encoding="utf-8-sig"))
now = time.time()
assert m["channel_id"] == CHANNEL and m["boundary_complete"] is True
assert 0 <= now - m["captured_at"] <= 7200
assert m["cutoff"] == m["captured_at"] - WINDOW
entries = m["entries"]
assert len(entries) >= 100 and len({x["id"] for x in entries}) == len(entries)
assert all(re.fullmatch(r"[A-Za-z0-9_-]{11}", x["id"]) for x in entries)
assert all(isinstance(x["timestamp"], (int, float)) and x["timestamp"] < m["cutoff"] - 86400 for x in entries[-30:])
recent = {x["id"]: x["timestamp"] for x in entries if isinstance(x["timestamp"], (int,float)) and x["timestamp"] >= m["cutoff"]}
db = sqlite3.connect(a.database, timeout=30)
db.execute("PRAGMA foreign_keys=ON")
db.row_factory = sqlite3.Row
def drain():
    assert db.execute("SELECT enabled FROM coordinator_maintenance WHERE id=1").fetchone()[0] == 1, "maintenance required"
    assert db.execute("SELECT COUNT(*) FROM coordinator_jobs WHERE status='RUNNING' AND lease_until_ms>?", (int(time.time()*1000),)).fetchone()[0] == 0, "live jobs"
    assert db.execute("SELECT COUNT(*) FROM coordinator_publications WHERE state IN ('PUBLISHING','VERIFYING') AND publisher_lease_until_ms>?", (int(time.time()*1000),)).fetchone()[0] == 0, "live publications"
    assert db.execute("SELECT COUNT(*) FROM coordinator_bbc_batch_state WHERE discovery_lease_until_ms>?", (int(time.time()*1000),)).fetchone()[0] == 0, "live discovery"
def classify():
    rows = db.execute("""SELECT j.* FROM coordinator_jobs j JOIN coordinator_bbc_deferred_jobs d ON j.job_id=d.job_id WHERE j.workflow_id='bbc-pipeline-v1'""").fetchall()
    refs = set()
    for table in ("coordinator_artifact_refs","coordinator_quality_receipts","coordinator_publications","coordinator_bbc_agent_slots","coordinator_bbc_recovery_leases"):
        refs.update(x[0] for x in db.execute("SELECT DISTINCT job_id FROM "+table))
    refs.update(x[0] for x in db.execute("SELECT DISTINCT job_id FROM coordinator_events WHERE job_id IS NOT NULL AND event_type<>'JOB_CREATED'"))
    groups = collections.defaultdict(list)
    for row in rows:
        c=json.loads(row["checkpoint_json"]); provenance=c.get("migration_provenance") or {}
        key=row["job_key"]; video=key[4:] if len(key)==15 and key.startswith("bbc-") else key
        history = any(provenance.get(k) for k in ("legacy_stage","legacy_status","legacy_retry_count","legacy_firebase_sync_status","legacy_quality_review_status","legacy_updated_at","csv_status","historical_event_counts","checkpoint_field_names","historical_artifact_metadata","legacy_csv_row","historical_checkpoint","historical_events","reconciliation_required"))
        unexpected = set(c) - {"source_url","migration_provenance","published_at","source_channel_id"}
        if c.get("source_channel_id") not in (None, CHANNEL):
            groups["protected"].append(row)
        elif row["stage"]!="DISCOVERY" or row["status"] not in ("PENDING","RETRYABLE") or row["attempt"] or row["fencing_token"] or row["lease_owner"] or row["lease_until_ms"] or row["job_id"] in refs or history or unexpected:
            groups["protected"].append(row)
        elif video in recent:
            groups["recent"].append(row)
        else:
            groups["delete"].append(row)
    return groups

if a.apply:
    assert a.backup_dir, "backup directory required"
    drain()
    target=pathlib.Path(a.backup_dir); target.mkdir(mode=0o700,parents=True,exist_ok=True)
    stamp=datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup=target/("bbc-retention-"+stamp+".sqlite3")
    assert not backup.exists()
    os.umask(0o077)
    with sqlite3.connect(backup) as dst:
        db.backup(dst)
        assert dst.execute("PRAGMA integrity_check").fetchone()[0]=="ok"
        assert not dst.execute("PRAGMA foreign_key_check").fetchone()
    sha=hashlib.sha256(backup.read_bytes()).hexdigest()
    db.execute("BEGIN IMMEDIATE")
    drain()
    groups=classify()
    before=db.execute("SELECT COUNT(*) FROM coordinator_jobs").fetchone()[0]
    for row in groups["delete"]:
        job=row["job_id"]
        db.execute("DELETE FROM coordinator_bbc_deferred_jobs WHERE job_id=?",(job,))
        assert db.execute("DELETE FROM coordinator_jobs WHERE job_id=? AND stage='DISCOVERY' AND attempt=0 AND fencing_token=0 AND lease_owner IS NULL",(job,)).rowcount==1
    # Reactivate the recent untouched jobs; preserve their original checkpoint.
    for row in groups["recent"]:
        key=row["job_key"]; video=key[4:] if len(key)==15 and key.startswith("bbc-") else key
        c=json.loads(row["checkpoint_json"])
        c.update(source_channel_id=CHANNEL,published_at=datetime.datetime.fromtimestamp(recent[video],datetime.timezone.utc).isoformat())
        db.execute("UPDATE coordinator_jobs SET checkpoint_json=? WHERE job_id=?",(json.dumps(c),row["job_id"]))
        db.execute("DELETE FROM coordinator_bbc_deferred_jobs WHERE job_id=?",(row["job_id"],))
    after=db.execute("SELECT COUNT(*) FROM coordinator_jobs").fetchone()[0]
    assert before-after==len(groups["delete"])
    assert not db.execute("PRAGMA foreign_key_check").fetchone()
    db.commit()
    report={"before":before,"after":after,"backup":str(backup),"backup_sha256":sha,"counts":{k:len(v) for k,v in groups.items()},"deleted_job_ids":[x["job_id"] for x in groups["delete"]],"manifest":m}
    report_path=target/("bbc-retention-"+stamp+".json")
    report_path.write_text(json.dumps(report),encoding="utf-8")
    print(json.dumps({**{k:v for k,v in report.items() if k not in ("deleted_job_ids","manifest")},"report":str(report_path)}))
else:
    groups=classify()
    print(json.dumps({k:len(v) for k,v in groups.items()}))
db.close()
