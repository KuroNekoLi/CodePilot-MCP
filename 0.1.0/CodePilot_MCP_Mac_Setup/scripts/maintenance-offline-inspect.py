#!/usr/bin/env python3
"""Read-only inspection of a V4/V5 Coordinator SQLite database during API outage.
Run as the existing OS administrator. Never opens admission or edits SQLite."""
import argparse, json, sqlite3, pathlib, time
def inspect(path):
    uri=pathlib.Path(path).resolve().as_uri()+"?mode=ro"
    db=sqlite3.connect(uri,uri=True,timeout=5)
    db.row_factory=sqlite3.Row
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        version=db.execute("PRAGMA user_version").fetchone()[0]
        if version not in (4,5):raise RuntimeError("OFFLINE_SCHEMA_UNSUPPORTED")
        sessions=[dict(r) for r in db.execute("SELECT session_id,scope_type,scope_id,owner_type,generation,state,state_version,deployment_id,target_revision,previous_revision,heartbeat_at_ms,deadline_at_ms,last_error_code FROM maintenance_sessions WHERE state NOT IN ('COMPLETED','ROLLED_BACK','CANCELLED')")]
        now=int(time.time()*1000)
        jobs=db.execute("SELECT COUNT(*) FROM coordinator_jobs WHERE status='RUNNING' AND lease_until_ms>?",(now,)).fetchone()[0]
        pub=db.execute("SELECT COUNT(*) FROM coordinator_publications WHERE state IN ('PUBLISHING','VERIFYING')").fetchone()[0]
        discovery=db.execute("SELECT COUNT(*) FROM coordinator_bbc_batch_state WHERE discovery_sweep_id IS NOT NULL AND discovery_lease_until_ms>?",(now,)).fetchone()[0]
        return {"authority":"offline_database_observation","admission":"UNKNOWN","schema_version":version,"sessions":sessions,"live_jobs":jobs,"unresolved_or_live_publisher":pub,"live_discovery":discovery,"evaluated_at_ms":now,"mutation_performed":False,"next_action":"RESTORE_API_AND_RECONCILE_NATIVE_EVIDENCE"}
    finally:db.close()
if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("--database",required=True)
    print(json.dumps(inspect(p.parse_args().database),indent=2))
