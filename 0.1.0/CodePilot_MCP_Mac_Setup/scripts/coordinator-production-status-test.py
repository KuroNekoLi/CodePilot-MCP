import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("status", Path(__file__).with_name("coordinator-production-status.py"))
status = importlib.util.module_from_spec(spec)
spec.loader.exec_module(status)

class StatusTest(unittest.TestCase):
    def test_docker_socket_permission_fallback(self):
        denial = status.subprocess.CalledProcessError(1, ["docker"], stderr="permission denied while trying to connect to the Docker daemon socket")
        with patch.object(status.os, "geteuid", return_value=1000, create=True), patch.object(status.subprocess, "check_output", side_effect=[denial, "ok"]) as run:
            self.assertEqual(status.command("docker", "inspect", "container"), "ok")
            self.assertEqual(run.call_args.args[0], ("/usr/bin/sudo", "-n", "/usr/bin/docker", "inspect", "container"))
        with patch.object(status.os, "geteuid", return_value=1000, create=True), patch.object(status.subprocess, "check_output", side_effect=[denial, denial]) as run:
            self.assertIsNone(status.command("docker", "inspect", "container"))
            self.assertEqual(run.call_count, 2)
    def test_no_fallback_for_unrelated_failure(self):
        failure = status.subprocess.CalledProcessError(1, ["docker"], stderr="No such container")
        with patch.object(status.os, "geteuid", return_value=1000, create=True), patch.object(status.subprocess, "check_output", side_effect=failure) as run:
            self.assertIsNone(status.command("docker", "inspect", "container"))
            self.assertEqual(run.call_count, 1)
    def test_direct_docker_success(self):
        with patch.object(status.subprocess, "check_output", return_value="ok") as run:
            self.assertEqual(status.command("docker", "inspect", "container"), "ok")
            self.assertEqual(run.call_count, 1)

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
            self.assertIsNone(status.maintenance_control())
        with patch.object(status.LOCK.__class__, "stat", side_effect=PermissionError):
            self.assertEqual(status.lock_status(), "unknown")
    def test_maintenance_result(self):
        payload={"maintenance_protocol":2,"authority":"vps-coordinator","global":{"admission":"BLOCKED","active_session":{"generation":"g"}},"central_leases":{"live_count":1,"drained":False}}
        with patch.object(status, "command", return_value=status.json.dumps(payload)) as command:
            snapshot=status.maintenance_control()
            self.assertEqual(status.maintenance(snapshot)["running_count"], 1)
            self.assertEqual(command.call_count,1)
        self.assertIsNone(status.maintenance(None))
    def test_bad_payload(self):
        with patch.object(status, "command", return_value="invalid"):
            self.assertIsNone(status.maintenance_control())

if __name__ == "__main__":
    unittest.main()
