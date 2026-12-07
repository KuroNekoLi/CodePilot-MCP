import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("status", Path(__file__).with_name("coordinator-production-status.py"))
status = importlib.util.module_from_spec(spec)
spec.loader.exec_module(status)

class StatusTest(unittest.TestCase):
    def test_revision(self):
        self.assertEqual(status.revision("a"*40), "a"*40)
        self.assertIsNone(status.revision("unknown"))
    def test_running_registry_digest_matches_actual_image(self):
        digest="a"*64
        alias="codepilot/workflow-coordinator:production-"+"b"*40+"-"+digest
        image_id="sha256:"+"c"*64
        with patch.object(status,"command",side_effect=[alias,image_id,'["ghcr.io/kuronekoli/codepilot-coordinator@sha256:'+digest+'"]']):
            self.assertEqual(status.running_registry_digest(),"sha256:"+digest)
        with patch.object(status,"command",side_effect=[alias,image_id,"[]"]):
            self.assertIsNone(status.running_registry_digest())
        with patch.object(status,"command",return_value=None):
            self.assertIsNone(status.running_registry_digest())
    def test_denied_permissions(self):
        with patch.object(status, "command", return_value=None):
            self.assertIsNone(status.maintenance())
        with patch.object(status.LOCK.__class__, "stat", side_effect=PermissionError):
            self.assertEqual(status.lock_status(), "unknown")
    def test_maintenance_result(self):
        with patch.object(status, "command", return_value='{"enabled":true,"generation":"g","running_count":1,"drained":false}'):
            self.assertEqual(status.maintenance()["running_count"], 1)
    def test_bad_payload(self):
        with patch.object(status, "command", return_value="invalid"):
            self.assertIsNone(status.maintenance())

if __name__ == "__main__":
    unittest.main()
