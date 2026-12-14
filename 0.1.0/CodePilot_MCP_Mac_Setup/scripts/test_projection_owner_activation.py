"""Host-free verification of the owner-local runner's recovery boundary."""
import copy
import hashlib
import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("projection_owner_activation", pathlib.Path(__file__).with_name("projection-owner-activation.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


class OwnerRunnerTest(unittest.TestCase):
    def test_owner_activation_bundle_is_complete_pinned_and_importable(self):
        scripts = pathlib.Path(__file__).parent
        expected = list(r.ACTIVATION_FILES)
        self.assertEqual((scripts / r.FILES_MANIFEST).read_text(encoding="utf-8").splitlines(), expected)
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            for name in expected:
                (root / name).write_bytes((scripts / name).read_bytes())
            (root / r.FILES_MANIFEST).write_bytes((scripts / r.FILES_MANIFEST).read_bytes())
            release = {"schemaVersion": 1, "sourceCommit": "a" * 40,
                       "files": [{"file": name, "sha256": hashlib.sha256((root / name).read_bytes()).hexdigest()} for name in expected]}
            r.verify_release_bundle(root, release)
            imported = subprocess.run(
                [sys.executable, "-B", "-c", "import importlib.util,sys; p=sys.argv[1]; s=importlib.util.spec_from_file_location('owner_bundle_test',p+'/projection-owner-activation.py'); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)", str(root)],
                cwd=root, capture_output=True, text=True, check=False)
            self.assertEqual(imported.returncode, 0, imported.stderr)

            (root / "publisher-first-activation.py").unlink()
            with self.assertRaisesRegex(RuntimeError, "PROJECTION_RELEASE_DEPENDENCY_MISSING"):
                r.verify_release_bundle(root, release)
            missing_import = subprocess.run(
                [sys.executable, "-B", "-c", "import importlib.util,sys; p=sys.argv[1]; s=importlib.util.spec_from_file_location('owner_bundle_missing_test',p+'/projection-owner-activation.py'); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)", str(root)],
                cwd=root, capture_output=True, text=True, check=False)
            self.assertNotEqual(missing_import.returncode, 0)

    def test_owner_activation_bundle_rejects_mixed_module_versions(self):
        scripts = pathlib.Path(__file__).parent
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            for name in r.ACTIVATION_FILES:
                (root / name).write_bytes((scripts / name).read_bytes())
            (root / r.FILES_MANIFEST).write_text("\n".join(r.ACTIVATION_FILES) + "\n", encoding="utf-8")
            release = {"schemaVersion": 1, "sourceCommit": "a" * 40,
                       "files": [{"file": name, "sha256": hashlib.sha256((root / name).read_bytes()).hexdigest()} for name in r.ACTIVATION_FILES]}
            (root / "publisher-first-activation.py").write_bytes(b"# different release\n")
            with self.assertRaisesRegex(RuntimeError, "PROJECTION_RELEASE_VERSION_MISMATCH"):
                r.verify_release_bundle(root, release)

    def test_recovery_does_not_release_on_ambiguous_request(self):
        journal = {"pending_request": {"key": "existing"}}
        with patch.object(r.host, "root_lock"), patch.object(r.host, "read_regular", return_value=json.dumps(journal).encode()), patch.object(r.d, "api") as api:
            with self.assertRaisesRegex(RuntimeError, "PROJECTION_AMBIGUOUS_REQUEST_REQUIRES_NATIVE_REVIEW"):
                r.restore_owned_rollback()
            api.assert_not_called()

    def test_recovery_refuses_foreign_session(self):
        journal = {"pending_request": None, "activation": {"kind": "PROJECTION_CONFIG_CUTOVER"}, "session": {"session_id": "old", "deployment_id": "d"}}
        status = {"global": {"active_session": {"session_id": "foreign", "state": "ROLLING_BACK", "owner_type": "ADMIN", "scope_type": "GLOBAL", "scope_id": "GLOBAL", "deployment_id": "d"}}}
        with patch.object(r.host, "root_lock"), patch.object(r.host, "read_regular", return_value=json.dumps(journal).encode()), patch.object(r.d, "api", return_value=status):
            with self.assertRaisesRegex(RuntimeError, "RECOVERY_SESSION_MISMATCH"):
                r.restore_owned_rollback()

    def test_activation_requires_reviewed_running_revisions(self):
        with patch.object(r.host, "root_lock"), patch.object(r.d, "inspect", return_value="not-reviewed"), patch.object(r.d, "main") as main:
            with self.assertRaisesRegex(RuntimeError, "PROJECTION_REVIEWED_RELEASE_MISMATCH"):
                r.activate("bbc_fixture", "a"*40, "b"*40)
            main.assert_not_called()

    def test_interrupted_recovery_enters_rollback_without_release(self):
        image = "sha256:"+"a"*64
        publisher = "sha256:"+"b"*64
        commitment = {"previous_sha256":"1"*64,"target_sha256":"2"*64,"material_id":"bbc_fixture","publisher_image_id":publisher}
        s = {"session_id":"s","generation":"old","deployment_id":"d","state_version":3,"state":"RECOVERY_REQUIRED",
             "owner_type":"ADMIN","scope_type":"GLOBAL","scope_id":"GLOBAL","reason_code":"PROJECTION_CONFIG_CUTOVER",
             "reason":json.dumps(commitment),"target_revision":image,"previous_revision":image}
        journal = {"session":dict(s),"pending_request":None,"activation":{"kind":"PROJECTION_CONFIG_CUTOVER","plan":{"previous_sha256":"1"*64,"target_sha256":"2"*64,"target_material":"bbc_fixture"},"publisher_image_id":publisher,"baseline":{"coordinator_image_id":image}}}
        observation={"config_sha256":"2"*64,"material_id":"bbc_fixture","publisher_image_id":publisher,"coordinator_mode":"CANARY","publisher_mode":"MISSING"}
        calls=[]
        def api(method,path,body=None,key=None):
            if method=="GET":
                return {"global":{"active_session":dict(s),"admission":"BLOCKED"},"central_leases":{"drained":True,"live_count":0,"unresolved_publisher":0}}
            self.assertEqual(body["evidence"]["projection_interrupted"],observation)
            self.assertEqual(body["evidence"]["generation"],s["generation"])
            self.assertEqual(body["evidence"]["disposition"],"ROLLBACK")
            if path.endswith("/takeover"):
                calls.append("takeover")
                s.update(generation="new",state_version=s["state_version"]+1)
            elif path.endswith("/transition"):
                self.assertEqual(body["action"],"begin-rollback")
                calls.append("begin-rollback")
                s.update(state="ROLLING_BACK",state_version=s["state_version"]+1)
            else:
                self.fail("unexpected native transition")
            return dict(s)
        with patch.object(r.host,"root_lock"),patch.object(r.host,"recovery_observation",return_value=observation),patch.object(r.d,"api",side_effect=api),patch.object(r.d,"write_json"):
            result=r.begin_owned_recovery(journal,dict(s))
        self.assertEqual(calls,["takeover","begin-rollback"])
        self.assertEqual(result["state"],"ROLLING_BACK")
        self.assertEqual(journal["session"]["generation"],"new")
        self.assertIsNone(journal["pending_request"])

    def test_restore_receipt_binds_exact_config_before_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)/"state"
            last = pathlib.Path(tmp)/"last"
            image = "sha256:"+"a"*64
            publisher = "sha256:"+"b"*64
            commitment = {"previous_sha256": "1"*64, "target_sha256": "2"*64, "material_id": "bbc_fixture", "publisher_image_id": publisher}
            s = {"session_id": "s", "deployment_id": "d", "generation": "g", "state_version": 5,
                 "state": "ROLLING_BACK", "owner_type": "ADMIN", "scope_type": "GLOBAL", "scope_id": "GLOBAL",
                 "reason_code": "PROJECTION_CONFIG_CUTOVER", "reason": json.dumps(commitment), "target_revision": image, "previous_revision": image,
                 "deadline_at_ms": 100000}
            journal = {"pending_request": None, "session": dict(s), "activation": {"kind": "PROJECTION_CONFIG_CUTOVER", "plan": {"previous_sha256": "1"*64, "target_sha256": "2"*64, "target_material": "bbc_fixture"}, "publisher_image_id": publisher, "baseline": {"coordinator_image_id": image}}}
            state.write_text(json.dumps(journal))
            calls = []
            def api(method, path, body=None, key=None):
                if method == "GET":
                    return {"global": {"active_session": dict(s), "admission": "BLOCKED"}, "central_leases": {"drained": True, "live_count": 0, "unresolved_publisher": 0}}
                if path.endswith("/heartbeat"):
                    return dict(s)
                calls.append(body["action"])
                if body["action"] == "verify-deploy":
                    self.assertEqual(body["evidence"]["phase"], "ROLLBACK_VERIFIED")
                    self.assertEqual(body["evidence"]["projection_config"], {"config_sha256": "1"*64, "mode": "OFF", "material_id": "", "publisher_image_id": publisher})
                    self.assertIsNotNone(json.loads(state.read_text())["projection_rollback_readback"])
                    s.update(state="VERIFYING", state_version=s["state_version"]+1)
                elif body["action"] == "complete":
                    s.update(state="ROLLED_BACK", state_version=s["state_version"]+1)
                return dict(s)
            proof = {"config_sha256": "1"*64, "mode": "OFF", "material_id": ""}
            with patch.object(r.host, "root_lock"), patch.object(r.host, "restore_configuration"), patch.object(r.host, "verify_restored", return_value=proof), patch.object(r.d, "api", side_effect=api), patch.object(r.d, "STATE", state), patch.object(r.d, "LAST", last), patch.object(r.d, "now", return_value=1), patch.object(r.d, "inspect", return_value=image), patch.object(r.d, "write_json", side_effect=lambda p,x: p.write_text(json.dumps(x))):
                r.restore_owned_rollback()
            self.assertEqual(calls, ["verify-deploy", "complete"])
            self.assertFalse(state.exists())
            self.assertEqual(json.loads(last.read_text())["state"], "ROLLED_BACK")

if __name__ == "__main__":
    unittest.main()
