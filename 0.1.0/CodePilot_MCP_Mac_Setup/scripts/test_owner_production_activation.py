import copy
import importlib.util
import pathlib
import unittest
from unittest.mock import patch

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("owner_activation", HERE / "owner-production-activation.py")
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)


class FakeHost:
    def __init__(self):
        self.wrapper = "/protected/muse-native-validate.py"
        self.base = HERE
        self.calls = []
        self.value = {
            "coordinator_health_ready": True, "coordinator_revision": "a" * 40, "publisher_revision": "b" * 40,
            "config_sha256": "c" * 64, "native": {"configured": False},
            "projection": {"required": "false", "legacy_canary": "", "unified_canary_material_id": "",
                           "publisher_mode": "off", "private_mode": "off"},
            "coordinator": {"status": "ready", "publisher_projection_required": False, "publisher_projection_canary": False},
            "publisher": {"status": "ready", "coordinator_ready": True, "content_projection_mode": "off"},
            "original": {"enabled": False, "material_id": ""}, "maintenance": "OPEN",
            "deployment_lock": "FREE", "recovery": "NONE", "unresolved_publisher": 0}
        self.canary = {"ref": {"materialId": "content_" + "d" * 64, "releaseId": "release_" + "e" * 64},
                       "jobKey": "content:test", "requestHash": "f" * 64, "jobId": None,
                       "budget": {"canGenerate": True},
                       "blockers": ["ORIGINAL_GENERATION_DISABLED", "ORIGINAL_CANARY_NATIVE_NOT_READY",
                                    "ORIGINAL_CANARY_MATERIAL_NOT_ENABLED"]}

    def configuration_path(self):
        return self.base / "compose.yml"

    def status(self):
        self.calls.append("status")
        return copy.deepcopy(self.value)

    def admin(self, op, body=None, id=None):
        self.calls.append(op)
        if op != "plan":
            raise AssertionError("unexpected write")
        return copy.deepcopy(self.canary)


class ActivationTests(unittest.TestCase):
    def setUp(self):
        # Host mutation is mocked in these tests on Windows.
        p = patch.object(a.os, "O_NOFOLLOW", getattr(a.os, "O_NOFOLLOW", 0), create=True)
        p.start()
        self.addCleanup(p.stop)

    def autonomous_plan(self, host, created=None):
        with patch.object(a, "preview_configuration", return_value=(b"next", {"target_config_sha256": "3" * 64})), \
             patch("projection_native_config.read_regular", return_value=b"compose"):
            return a.build_plan(host, "autonomous-publication", {}, created)

    def test_autonomous_publication_plan_uses_exact_flag_and_existing_gate(self):
        h = FakeHost()
        h.autonomous_publication = lambda: {"flag": "false", "enabled": False, "publisher_configured": True, "schedule_count": 0}
        with patch.object(a, "preview_configuration", return_value=(b"next", {"target_config_sha256": "3" * 64})) as preview, \
             patch("projection_native_config.read_regular", return_value=b"compose"):
            p = a.build_plan(h, "autonomous-publication", {})
        self.assertEqual(p["operations"], ["ENABLE_AUTONOMOUS_PUBLICATION"])
        self.assertFalse(p["blocking_reasons"])
        self.assertEqual(preview.call_args.args[2:4], ({a.AUTONOMOUS_ENV: "true"}, []))
        self.assertEqual(p["expected_downtime_scope"], "COORDINATOR_GLOBAL_SAFE_DRAIN")
        self.assertEqual(h.calls, ["status"])

    def test_autonomous_publication_rejects_missing_publisher_or_existing_schedule(self):
        h = FakeHost()
        h.autonomous_publication = lambda: {"flag": "false", "enabled": False, "publisher_configured": False, "schedule_count": 1}
        p = self.autonomous_plan(h)
        self.assertIn("AUTONOMOUS_PUBLICATION_PREREQUISITES_REQUIRED", p["blocking_reasons"])
        self.assertIn("EXISTING_SCHEDULE_REVIEW_REQUIRED", p["blocking_reasons"])
        self.assertEqual(p["operations"], [])
        with patch.object(a, "configure") as configure:
            with self.assertRaisesRegex(RuntimeError, "PLAN_INTEGRITY_MISMATCH"):
                a.apply_plan(h, p)
            configure.assert_not_called()

    def test_autonomous_publication_noop_and_verified_apply(self):
        h = FakeHost()
        state = {"flag": "false", "enabled": False, "publisher_configured": True, "schedule_count": 0}
        h.autonomous_publication = lambda: copy.deepcopy(state)
        p = self.autonomous_plan(h)
        def configured(host, env, mounts, expected):
            self.assertEqual(env, {a.AUTONOMOUS_ENV: "true"})
            self.assertEqual(mounts, [])
            self.assertEqual(expected, "c" * 64)
            h.value["config_sha256"] = "3" * 64
            state.update(flag="true", enabled=True)
            return "3" * 64
        with patch.object(a, "preview_configuration", return_value=(b"next", {"target_config_sha256": "3" * 64})), \
             patch("projection_native_config.read_regular", return_value=b"compose"), \
             patch.object(a, "configure", side_effect=configured) as configure:
            self.assertEqual(a.apply_plan(h, p)["state"], "APPLIED")
            configure.assert_called_once()
        p2 = self.autonomous_plan(h)
        self.assertEqual(p2["operations"], [])
        with patch.object(a, "configure") as configure:
            self.assertEqual(a.apply_plan(h, p2)["state"], "ALREADY_APPLIED")
            configure.assert_not_called()

    def request(self):
        return {"bundle": "/opt/muse-elp", "dart_root": "/opt/dart-sdk",
                "manifest_sha256": "1" * 64, "elp_revision": "2" * 40,
                "workerId": "worker", "topicId": "topic", "title": "Peru studies Antarctica", "revision": "r1"}

    def plan(self, host):
        with patch.object(a, "verify_bundle"), patch.object(a, "verify_dart"), \
             patch.object(a, "preview_configuration", return_value=(b"next", {"target_config_sha256": "3" * 64})), \
             patch("projection_native_config.read_regular", return_value=b"compose"):
            return a.build_plan(host, "all", self.request(), 1000)

    def test_status_and_plan_read_only(self):
        h = FakeHost()
        p = self.plan(h)
        self.assertEqual(h.calls, ["status", "plan"])
        self.assertFalse(p["blocking_reasons"])
        self.assertIn("MOUNT_NATIVE_BUNDLE", p["operations"])
        self.assertNotIn("activate", h.calls)

    def test_stale_and_tampered_plan_rejected(self):
        h = FakeHost()
        p = self.plan(h)
        with self.assertRaisesRegex(RuntimeError, "PLAN_EXPIRED"):
            a.validate_plan(h, p)
        p["created_at_ms"] = 0
        with self.assertRaisesRegex(RuntimeError, "PLAN_INTEGRITY_MISMATCH"):
            a.validate_plan(h, p)

    def test_foreign_lock_and_journal_block(self):
        h = FakeHost()
        h.value.update(deployment_lock="HELD", recovery="REQUIRED")
        self.assertIn("PRODUCTION_BUSY_OR_RECOVERY_REQUIRED", self.plan(h)["blocking_reasons"])

    def test_foreign_projection_blocks(self):
        h = FakeHost()
        h.value["projection"].update(required="true", legacy_canary="another", publisher_mode="enabled")
        self.assertIn("LEGACY_PROJECTION_CANARY_CONFLICT", self.plan(h)["blocking_reasons"])

    def test_completed_native_is_skipped(self):
        h = FakeHost()
        h.value["native"] = {"self_test": "PASS", "mount_readonly": True, "manifest_sha256": "1" * 64,
                             "elp_revision": "2" * 40}
        self.assertNotIn("MOUNT_NATIVE_BUNDLE", self.plan(h)["operations"])

    def test_manifest_mismatch_fails_closed(self):
        with patch.object(a, "verify_bundle", side_effect=RuntimeError("BUNDLE_MANIFEST_MISMATCH")):
            with self.assertRaisesRegex(RuntimeError, "BUNDLE_MANIFEST_MISMATCH"):
                a.build_plan(FakeHost(), "native-bundle", self.request())

    def test_changed_config_rejected(self):
        h = FakeHost()
        p = self.plan(h)
        h.value["config_sha256"] = "9" * 64
        with patch.object(a.time, "time", return_value=1), patch.object(a, "verify_bundle"), \
             patch.object(a, "verify_dart"), patch.object(a, "preview_configuration", return_value=(b"next", {})), \
             patch("projection_native_config.read_regular", return_value=b"compose"):
            with self.assertRaisesRegex(RuntimeError, "PLAN_STATE_CHANGED"):
                a.validate_plan(h, p)

    def test_repeated_activation_does_not_write(self):
        h = FakeHost()
        p = self.plan(h)
        h.value["native"] = {"self_test": "PASS", "mount_readonly": True, "manifest_sha256": "1" * 64,
                             "elp_revision": "2" * 40}
        h.value["original"] = {"enabled": True, "material_id": h.canary["ref"]["materialId"]}
        h.value["projection"]["unified_canary_material_id"] = h.canary["ref"]["materialId"]
        h.value["coordinator"]["unified_content_canary_protocol"] = 1
        h.value["publisher"]["unified_content_canary_protocol"] = 1
        h.canary["jobId"] = "job-1"
        self.assertEqual(a.apply_plan(h, p)["state"], "ALREADY_APPLIED")
        self.assertNotIn("activate", h.calls)

    def test_projection_and_original_gate(self):
        h = FakeHost()
        h.value["projection"].update(required="true", publisher_mode="enabled")
        h.value["coordinator"]["publisher_projection_required"] = True
        h.value["publisher"]["content_projection_mode"] = "enabled"
        material = h.canary["ref"]["materialId"]
        plan = self.plan(h)
        self.assertFalse(plan["blocking_reasons"])
        self.assertIn("CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY", plan["operations"])
        self.assertNotIn("CANCEL_EXACT_LEGACY_CANARY", plan["operations"])
        self.assertFalse(a.compatible(h.value, material))
        h.value["projection"]["unified_canary_material_id"] = material
        h.value["coordinator"]["unified_content_canary_protocol"] = 1
        h.value["publisher"]["unified_content_canary_protocol"] = 1
        self.assertTrue(a.compatible(h.value, material))
        self.assertFalse(a.compatible(h.value, "content_" + "9" * 64))
        with self.assertRaisesRegex(RuntimeError, "REVIEW_INPUT_INVALID"):
            a.publish(h, self.plan(h), {"job_id": "job"})

    def test_delta_rejects_unrelated_changes(self):
        before = {"services": {"coordinator": {"environment": {"X": "old"}}, "other": {"image": "one"}}}
        after = {"services": {"coordinator": {"environment": {"X": "new"}}, "other": {"image": "two"}}}
        with self.assertRaisesRegex(RuntimeError, "COMPOSE_UNEXPECTED_DELTA"):
            a.verify_delta(before, after, "coordinator", {"X": "new"}, [])

    def test_render_preserves_other_services(self):
        raw = b"services:\n  coordinator:\n    image: example\n    environment:\n      X: old\n  other:\n    image: other\n"
        rendered = a.render_service(raw, {"X": "new", "Y": "value"}, [("/opt/a", "/opt/b")], "coordinator")
        self.assertIn(b'X: "new"', rendered)
        self.assertIn(b'Y: "value"', rendered)
        self.assertTrue(rendered.endswith(b"  other:\n    image: other\n"))

    def test_failed_recreate_uses_only_its_own_recovery(self):
        import json
        import re
        import sys
        import types
        from unittest.mock import Mock
        h = FakeHost()
        d = Mock()
        h.d = d
        d.SHA = re.compile("[a-f0-9]{40}")
        d.IMAGE = re.compile("image")
        d.inspect.side_effect = lambda fmt: "image" if fmt == "{{.Config.Image}}" else "a" * 40
        d.main.side_effect = RuntimeError("RECREATE_FAILED")
        d.STATE.exists.return_value = True
        d.STATE.read_bytes.return_value = json.dumps({"activation": {"backup_id": "own"}}).encode()
        d.SERVICE = "coordinator"
        h.config = lambda: {"services": {d.SERVICE: {"volumes": []}}}
        config = types.SimpleNamespace(backup_id="own")
        lock = types.SimpleNamespace(flock=Mock(), LOCK_EX=2, LOCK_NB=4)
        with patch.dict(sys.modules, {"fcntl": lock}), patch.object(a.os, "open", return_value=9), \
             patch.object(a.os, "close"), patch.object(a, "Configuration", return_value=config), \
             patch.object(a, "recover") as recover:
            expected = a.digest(a.canonical(h.config()))
            with self.assertRaisesRegex(RuntimeError, "RECREATE_FAILED"):
                a.configure(h, {}, [], expected)
            recover.assert_called_once_with(h, expected_backup_id="own")

    def test_foreign_recovery_is_never_started(self):
        import json
        import re
        import sys
        import types
        from unittest.mock import Mock
        h = FakeHost()
        d = Mock()
        h.d = d
        d.SHA = re.compile("[a-f0-9]{40}")
        d.IMAGE = re.compile("image")
        d.inspect.side_effect = lambda fmt: "image" if fmt == "{{.Config.Image}}" else "a" * 40
        d.main.side_effect = RuntimeError("RECREATE_FAILED")
        d.STATE.exists.return_value = True
        d.STATE.read_bytes.return_value = json.dumps({"activation": {"backup_id": "foreign"}}).encode()
        d.SERVICE = "coordinator"
        h.config = lambda: {"services": {d.SERVICE: {"volumes": []}}}
        lock = types.SimpleNamespace(flock=Mock(), LOCK_EX=2, LOCK_NB=4)
        with patch.dict(sys.modules, {"fcntl": lock}), patch.object(a.os, "open", return_value=9), \
             patch.object(a.os, "close"), patch.object(a, "Configuration", return_value=types.SimpleNamespace(backup_id="own")), \
             patch.object(a, "recover") as recover:
            with self.assertRaisesRegex(RuntimeError, "RECREATE_FAILED"):
                a.configure(h, {}, [], a.digest(a.canonical(h.config())))
            recover.assert_not_called()

    def test_compose_override_overlay_resolved_delta_and_preserves_services(self):
        import json
        import os
        import shutil
        import subprocess
        import tempfile
        from pathlib import Path
        from types import SimpleNamespace
        configured = os.environ.get("DOCKER_COMPOSE_CLI")
        if configured:
            compose = [configured]
        elif shutil.which("docker"):
            compose = ["docker", "compose"]
        elif shutil.which("docker-compose"):
            compose = ["docker-compose"]
        else:
            self.skipTest("Docker Compose is unavailable")
        version = subprocess.run([*compose, "version"], capture_output=True)
        if version.returncode:
            self.skipTest("Docker Compose is unavailable")
        base = """services:
  workflow-coordinator-production:
    image: example/coordinator
    environment:
      BASE_CONTRACT: preserved
    volumes:
      - coordinator_sqlite:/var/lib/workflow-coordinator
  firebase-publisher:
    image: example/publisher
    environment:
      PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE: /run/secrets/firebase_service_account
      PUBLISHER_ELP_SYNC_PROTOCOL: "3"
    secrets:
      - firebase_service_account
volumes:
  coordinator_sqlite:
  coordinator_artifacts:
secrets:
  firebase_service_account:
    file: ./firebase-service-account.json
"""
        overlay = """services:
  workflow-coordinator-production:
    environment:
      ELP_PUBLISHER_PROJECTION_REQUIRED: "false"
    volumes: !override [{"type":"volume","source":"coordinator_sqlite","target":"/var/lib/workflow-coordinator","volume":{}},{"type":"volume","source":"coordinator_artifacts","target":"/var/lib/workflow-coordinator/artifacts","volume":{}},{"type":"bind","source":"/opt/owner-artifacts","target":"/srv/artifacts","read_only":true,"bind":{"create_host_path":false}}]
  firebase-publisher:
    environment:
      ELP_PUBLISHER_PROJECTION_MODE: enabled
"""
        env = {"MUSE_NATIVE_BUNDLE": "/opt/codepilot-native/bundle",
               "MUSE_NATIVE_DART": "/opt/codepilot-native/dart"}
        mounts = [("/opt/elp-bundle", "/opt/codepilot-native/bundle"),
                  ("/opt/dart-sdk", "/opt/codepilot-native/dart")]

        def resolve(base_path, overlay_path):
            result = subprocess.run([*compose, "--project-name", "activation-test",
                                     "-f", str(base_path), "-f", str(overlay_path),
                                     "config", "--format", "json"], capture_output=True, check=True)
            return json.loads(result.stdout)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "firebase-service-account.json").write_text("{}", encoding="utf-8")
            base_path, overlay_path = root / "compose.yml", root / "compose.publisher.yml"
            base_path.write_text(base, encoding="utf-8")
            overlay_path.write_text(overlay, encoding="utf-8")
            before = resolve(base_path, overlay_path)
            target = a.render_service(overlay.encode(), env, mounts, "workflow-coordinator-production")
            self.assertIn(b"volumes: !override", target)
            overlay_path.write_bytes(target)
            host = a.Host.__new__(a.Host)
            host.base = root
            host.d = SimpleNamespace(SERVICE="workflow-coordinator-production")
            with patch("projection_native_config.read_regular", side_effect=lambda path: path.read_bytes()):
                self.assertEqual(host.configuration_path(), overlay_path)
            after = resolve(base_path, overlay_path)

        a.verify_delta(before, after, "workflow-coordinator-production", env, mounts)
        coordinator = after["services"]["workflow-coordinator-production"]
        targets = {volume["target"]: volume for volume in coordinator["volumes"]}
        self.assertIn("/var/lib/workflow-coordinator", targets)
        self.assertIn("/var/lib/workflow-coordinator/artifacts", targets)
        self.assertIn("/srv/artifacts", targets)
        for _, destination in mounts:
            self.assertIs(targets[destination]["read_only"], True)
        self.assertEqual(after["services"]["firebase-publisher"], before["services"]["firebase-publisher"])
        self.assertNotIn("PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE", coordinator["environment"])
        self.assertNotIn("/run/secrets/firebase_service_account", str(coordinator.get("secrets", [])))

    def test_missing_owner_apply_never_writes(self):
        h = FakeHost()
        p = self.plan(h)
        with self.assertRaisesRegex(RuntimeError, "PLAN_EXPIRED"):
            a.apply_plan(h, p)
        self.assertNotIn("activate", h.calls)


if __name__ == "__main__":
    unittest.main()
