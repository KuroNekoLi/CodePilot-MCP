import importlib.util
import pathlib
import unittest
import sys
from unittest.mock import MagicMock

# fcntl is Linux-only; pure contract tests run on Windows too.
if sys.platform == "win32":
    sys.modules.setdefault("fcntl", MagicMock())
spec = importlib.util.spec_from_file_location("readback", pathlib.Path(__file__).with_name("runtime-service-readback.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
rev = "a" * 40
fp = "b" * 64
digest = "c" * 64
actual = "sha256:" + "d" * 64
c = "codepilot/workflow-coordinator:production-" + rev + "-" + digest
ci = "ghcr.io/kuronekoli/codepilot-coordinator@sha256:" + digest
p = "ghcr.io/kuronekoli/codepilot-publisher@sha256:" + digest

class TestReadback(unittest.TestCase):
    def test_valid_images(self):
        self.assertEqual(m.check_image("coordinator", c, c, rev, fp, fp, actual, actual, [ci])["image"], ci)
        self.assertEqual(m.check_image("publisher", p, p, rev, fp, fp, actual, actual, [p])["image"], p)
    def test_wrong_fingerprint(self):
        with self.assertRaisesRegex(RuntimeError, "SERVICE_FINGERPRINT_MISMATCH"):
            m.check_image("coordinator", c, c, rev, fp, digest, actual, actual, [ci])
    def test_drift_or_wrong_digest(self):
        for config, image_id, digests in [(p, actual, [ci]), (c, "sha256:"+fp, [ci]), (c, actual, [p])]:
            with self.assertRaises(RuntimeError):
                m.check_image("coordinator", c, config, rev, fp, fp, image_id, actual, digests)
    def test_mutable_publisher_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "PUBLISHER_IMAGE_NOT_IMMUTABLE"):
            m.check_image("publisher", "latest", "latest", rev, fp, fp, actual, actual, [])
    def test_health_and_maintenance(self):
        health = {"status":"ok"}
        ready = {"status":"ready","schema_version":4,"maintenance_protocol":2}
        status = {"maintenance_protocol":2,"global":{"admission":"OPEN","active_session":None},
                  "publisher":{"admission":"OPEN","active_session":None,"leases":{"unresolved_publisher":0}}}
        m.check_status(health, ready, status)
        for key, value in [("admission","CLOSED"),("active_session",{"id":"active"}),("leases",{"unresolved_publisher":1})]:
            with self.assertRaises(RuntimeError):
                m.check_status(health, ready, {**status,"publisher":{**status["publisher"],key:value}})
        with self.assertRaises(RuntimeError):
            m.check_status(health, {**ready,"schema_version":3}, status)

if __name__ == "__main__":
    unittest.main()
