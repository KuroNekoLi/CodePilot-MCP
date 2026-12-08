from contextlib import closing
import hashlib
import importlib.util
from pathlib import Path
import sqlite3
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("backup", Path(__file__).with_name("backup-coordinator-incremental.py"))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

class IncrementalBackupTest(unittest.TestCase):
    def test_dedup_restore_and_corruption(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "live.sqlite3"
            payloads = {}
            with closing(sqlite3.connect(db)) as conn:
                conn.execute("CREATE TABLE coordinator_artifacts(sha256 TEXT,size_bytes INTEGER,storage_key TEXT)")
                def add(data):
                    sha = hashlib.sha256(data).hexdigest()
                    key = f"{sha[:2]}/{sha}"
                    conn.execute("INSERT INTO coordinator_artifacts VALUES(?,?,?)",(sha,len(data),key))
                    payloads[key] = data
                    conn.commit()
                    return key
                first = add(b"audio")
                pool = root / "backup"
                calls = []
                def copy(key, path):
                    calls.append(key)
                    path.write_bytes(payloads[key])
                one = backup.snapshot(pool,db,copy,"first",reserve=0)
                self.assertEqual(one["new_objects"],1)
                two = backup.snapshot(pool,db,copy,"second",reserve=0)
                self.assertEqual(two["new_objects"],0)
                second = add(b"subtitle")
                three = backup.snapshot(pool,db,copy,"third",reserve=0)
                self.assertEqual(three["new_objects"],1)
                self.assertEqual(calls,[first,second])
                self.assertEqual(backup.verify_snapshot(pool,Path(one["snapshot"])),1)
                self.assertEqual(backup.verify_snapshot(pool,Path(three["snapshot"])),2)
                (pool / "objects" / second).write_bytes(b"corrupt")
                with self.assertRaises(RuntimeError):
                    backup.snapshot(pool,db,copy,"bad",reserve=0)
                self.assertFalse((pool/"snapshots"/"bad").exists())
                self.assertEqual(backup.verify_snapshot(pool,Path(one["snapshot"])),1)

if __name__ == "__main__":
    unittest.main()
