"""Host-free native adapter tests; no Docker operations on a real deployment."""
import contextlib
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from projection_config_delta import COORD, PUB, REQUIRED, CANARY, MODE
from projection_native_config import render_canary
from projection_cutover_evidence import verify_readback

spec = importlib.util.spec_from_file_location("native_host", pathlib.Path(__file__).with_name("projection-native-host.py"))
n = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n)


class HostTest(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = pathlib.Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.env = self.root / ".env"
        self.raw = b"OTHER=keep\n"
        self.env.write_bytes(self.raw)
        self.old = "sha256:" + "a" * 64
        self.pub = "sha256:" + "b" * 64
        self.ref = "fixture-coordinator"
        self.pubref = "fixture-publisher"
        self.enabled = False
        self.material = ""
        self.publisher_present = True
        self.publisher_enabled = False
        self.recreates = 0
        self.session = {"session_id": "s", "generation": "g", "deployment_id": "d", "state": "DEPLOYING", "state_version": 3,
                        "scope_type": "GLOBAL", "scope_id": "GLOBAL", "owner_type": "ADMIN"}

        def config(raw):
            env = dict(line.split("=", 1) for line in raw.decode().splitlines() if "=" in line)
            return {"services": {COORD: {"image": self.ref, "environment": {REQUIRED: env.get(REQUIRED, "false"), CANARY: env.get(CANARY, ""), "OTHER": env["OTHER"]}},
                                 PUB: {"image": self.pubref, "environment": {MODE: env.get(MODE, "off")}}}}

        def recreate():
            cfg = config(self.env.read_bytes())
            self.enabled = cfg["services"][COORD]["environment"][REQUIRED] == "true"
            self.material = cfg["services"][COORD]["environment"][CANARY]
            self.publisher_present = True
            self.publisher_enabled = cfg["services"][PUB]["environment"][MODE] == "enabled"
            self.recreates += 1

        def live_mode():
            return (("CANARY", self.material) if self.enabled else ("OFF", "")), "true" if self.enabled else "false", self.material, "enabled" if self.enabled else "off"

        def flag(target, key, default):
            if key == REQUIRED: return "true" if self.enabled else "false"
            if key == CANARY: return self.material
            if key == MODE:
                assert self.publisher_present
                return "enabled" if self.publisher_enabled else "off"
            raise AssertionError("unexpected flag")

        def run(*args):
            assert args[:3] == ("docker", "ps", "-a")
            if "--filter" in args: return ""
            return n.PUB if self.publisher_present else ""

        def readiness():
            return ({"status": "ready", "schema_version": 4, "maintenance_protocol": 2, "projection_config_recovery_contract": 1, "publisher_projection_required": self.enabled, "publisher_projection_canary": self.enabled},
                    {"status": "ready", "coordinator_ready": True, "content_projection_mode": "enabled" if self.enabled else "off"})

        def inspect(fmt, target=n.d.CONTAINER):
            if fmt == "{{.Image}}": return self.pub if target == n.PUB else self.old
            if fmt == "{{.Id}}": return target + str(self.recreates)
            raise AssertionError("unexpected inspect")

        def status(method, path):
            self.assertEqual((method, path), ("GET", "/status"))
            return {"global": {"active_session": dict(self.session), "admission": "BLOCKED"}, "central_leases": {"drained": True, "live_count": 0, "unresolved_publisher": 0}}

        for obj, attr, val in [
            (n.d, "BASE", self.root), (n, "root_lock", lambda: None), (n, "resolve", lambda path: config(path.read_bytes())),
            (n, "preview", config), (n, "config_ready", lambda cfg: None), (n, "verify_identity", lambda: None),
            (n, "live_mode", live_mode), (n, "flag", flag), (n.d, "run", run), (n, "ready_values", readiness), (n, "mount_rows", lambda target: ["publisher-mount"]),
            (n, "recreate", recreate), (n.d, "inspect", inspect), (n.d, "image_id", lambda ref: self.old if ref == self.ref else self.pub),
            (n.d, "mounts", lambda: ["coordinator-mount"]), (n.d, "others", lambda: ["unrelated id"] + ([n.PUB + " " + str(self.recreates)] if self.publisher_present else [])),
            (n.d, "atomic", lambda path, raw: path.write_bytes(raw)), (n.d, "api", status),
            (n.a.Activation, "verify_category", lambda self: None)]:
            self.stack.enter_context(patch.object(obj, attr, val))

    def prepare(self):
        host = n.NativeHost("bbc_fixture")
        host.preflight(self.ref, self.ref)
        host.backup_completed()
        return host

    def test_native_apply_and_exact_recovery(self):
        host = self.prepare()
        host.install()
        self.assertEqual(self.recreates, 1)
        host.verify_category()
        host.verify(["coordinator-mount"], ["unrelated id", n.PUB + " 0"])
        self.assertTrue(verify_readback(host.plan, self.session, host.readback(self.session), phase="TARGET")["configuration_verified"])
        journal = {"activation": host.evidence(), "session": dict(self.session), "projection_data_backup_verified": True}
        self.session.update(state="ROLLING_BACK", generation="recovery-g", state_version=5)
        n.restore_configuration(journal, self.session)
        self.assertEqual(self.env.read_bytes(), self.raw)
        self.assertEqual(self.recreates, 2)
        self.assertEqual(n.verify_restored(journal, self.session)["mode"], "OFF")

    def test_cancel_exact_canary_and_restore_on_interruption(self):
        initial = self.prepare()
        initial.install()
        canary_raw = self.env.read_bytes()
        with self.assertRaises(RuntimeError):
            n.NativeHost("bbc_other", "OFF").preflight(self.ref, self.ref)
        self.assertEqual(self.env.read_bytes(), canary_raw)
        with self.assertRaisesRegex(RuntimeError, "PROJECTION_ACCEPTANCE_REQUIRED"):
            n.NativeHost("bbc_fixture", "ON")
        host = n.NativeHost("bbc_fixture", "OFF")
        host.preflight(self.ref, self.ref)
        host.backup_completed()
        host.install()
        host.verify_category()
        host.verify(["coordinator-mount"], ["unrelated id", n.PUB + " 1"])
        self.assertEqual(verify_readback(host.plan, self.session, host.readback(self.session), phase="TARGET")["mode"], "OFF")
        journal = {"activation": host.evidence(), "session": dict(self.session), "projection_data_backup_verified": True}
        self.session.update(state="ROLLING_BACK", state_version=5)
        n.restore_configuration(journal, self.session)
        self.assertEqual(self.env.read_bytes(), canary_raw)
        self.assertEqual(n.verify_restored(journal, self.session)["mode"], "CANARY")
    def test_interrupted_between_recreates_and_missing_publisher(self):
        host = self.prepare()
        host.install()
        journal = {"activation": host.evidence(), "session": dict(self.session), "projection_data_backup_verified": True}
        self.publisher_enabled = False
        proof = n.recovery_observation(journal)
        self.assertEqual((proof["coordinator_mode"], proof["publisher_mode"]), ("CANARY", "OFF"))
        self.publisher_present = False
        self.assertEqual(n.recovery_observation(journal)["publisher_mode"], "MISSING")
        self.session.update(state="ROLLING_BACK", state_version=5)
        n.restore_configuration(journal, self.session)
        self.assertTrue(self.publisher_present)
        self.assertEqual(self.env.read_bytes(), self.raw)
        self.assertEqual(n.verify_restored(journal, self.session)["mode"], "OFF")

    def test_recreate_inherits_deployment_lock(self):
        # The fixture normally replaces recreate; exercise the actual function
        # loaded from the same source using a separate module.
        spec2 = importlib.util.spec_from_file_location("native_host_lock_fixture", pathlib.Path(__file__).with_name("projection-native-host.py"))
        module = importlib.util.module_from_spec(spec2);spec2.loader.exec_module(module)
        with patch.object(module.d, "compose") as compose:
            module.recreate()
            self.assertEqual(compose.call_count,2)
            for call in compose.call_args_list:
                self.assertTrue(call.kwargs["inherit_lock"])

    def test_no_backup_no_mutation(self):
        host = n.NativeHost("bbc_fixture")
        host.preflight(self.ref, self.ref)
        with self.assertRaisesRegex(RuntimeError, "PROJECTION_DATA_BACKUP_REQUIRED"): host.install()
        self.assertEqual(self.env.read_bytes(), self.raw)
        self.assertEqual(self.recreates, 0)

    def test_drift_no_mutation(self):
        host = self.prepare()
        self.env.write_bytes(b"OTHER=changed\n")
        with self.assertRaisesRegex(RuntimeError, "PROJECTION_CONFIG_DRIFT"): host.install()
        self.assertEqual(self.recreates, 0)

    def test_foreign_config_rollback_blocked(self):
        host = self.prepare()
        host.install()
        journal = {"activation": host.evidence(), "session": dict(self.session), "projection_data_backup_verified": True}
        self.session.update(state="ROLLING_BACK", generation="recovery-g", state_version=5)
        self.env.write_bytes(b"OTHER=foreign\n")
        with self.assertRaisesRegex(RuntimeError, "PROJECTION_FOREIGN_CONFIG"): n.restore_configuration(journal, self.session)
        self.assertEqual(self.recreates, 1)

    def test_wrong_session_rollback_blocked(self):
        host = self.prepare()
        host.install()
        journal = {"activation": host.evidence(), "session": dict(self.session), "projection_data_backup_verified": True}
        self.session.update(state="ROLLING_BACK", deployment_id="foreign")
        with self.assertRaisesRegex(RuntimeError, "RECOVERY_SESSION_MISMATCH"): n.restore_configuration(journal, self.session)
        self.assertEqual(self.recreates, 1)


class IdentityResolutionFixture(unittest.TestCase):
    def test_identity_probe_uses_package_exports_and_fails_closed(self):
        node = shutil.which("node")
        if not node:
            if os.environ.get("GITHUB_ACTIONS") == "true": self.fail("Node required in CI")
            self.skipTest("Node unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            package = root / "node_modules" / "firebase-admin"
            (package / "lib").mkdir(parents=True)
            (package / "package.json").write_text('{"exports":{"./app":"./lib/app.js"}}', encoding="utf-8")
            (package / "lib" / "app.js").write_text(
                "exports.cert=(file)=>({file,projectId:'fixture-project'});", encoding="utf-8")
            runtime = root / "content-publisher-projection-runtime.cjs"
            runtime.write_text(
                "exports.validatePublisherIdentity=(credential,project)=>{"
                "if(credential.file!=='fixture-account'||credential.projectId!==project)throw Error('mismatch');"
                "};", encoding="utf-8")
            env = dict(os.environ, PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE="fixture-account",
                       PUBLISHER_FIREBASE_PROJECT="fixture-project")

            def run(*args, timeout):
                self.assertEqual(args[:5], ("docker", "exec", n.PUB, "node", "-e"))
                self.assertEqual(args[6], "/opt/elp-private-projection/content-publisher-projection-runtime.cjs")
                return subprocess.check_output([node, "-e", args[5], str(runtime)],
                                               text=True, env=env, timeout=timeout).strip()

            with patch.object(n.d, "run", run):
                n.verify_identity()
                env["PUBLISHER_FIREBASE_PROJECT"] = "foreign-project"
                with self.assertRaises(subprocess.CalledProcessError):
                    n.verify_identity()



class PromotionReceiptFixture(unittest.TestCase):
    def test_receipt_probe_uses_coordinator_service_port_and_fails_closed(self):
        node = shutil.which("node")
        if not node:
            if os.environ.get("GITHUB_ACTIONS") == "true": self.fail("Node required in CI")
            self.skipTest("Node unavailable")
        publication, material = "fixture-publication", "bbc_fixture"
        digest = "a" * 64
        receipt = {"schema_version": 1, "source": "coordinator-external-publisher",
                   "publication_id": publication, "publication_generation": 1,
                   "manifest_hash": digest, "quality_receipt_id": "fixture-quality",
                   "verified_at": "2026-01-01T00:00:00Z",
                   "result": {"firebase_sync_status": "VERIFIED", "owner_uid": "fixture-owner",
                              "material_id": material, "readback": {k: digest for k in
                                  ("media", "subtitle", "reviewed_learning_content", "learning_content")}},
                   "content_projection": {"schema_version": 1, "scope": "private",
                       "materialId": material, "publicationId": publication, "publicationGeneration": 1,
                       "executionAttempt": 1, "releaseId": "fixture-release", "manifestSha256": digest,
                       "generation": 1, "pageCount": 1}}
        body = {"publication": {"publication_id": publication, "state": "COMPLETED",
                "publication_generation": 1, "execution_attempt": 1, "manifest_hash": digest,
                "receipt": receipt}}
        env = dict(os.environ, WORKFLOW_COORDINATOR_ADMIN_TOKEN="fixture-" + "x" * 32,
                   COORDINATOR_PUBLISHER_OWNER_UID="fixture-owner")

        def run(*args, timeout):
            self.assertEqual(args[:5], ("docker", "exec", n.d.CONTAINER, "node", "-e"))
            self.assertEqual(args[6:], (publication, material))
            # Execute the real probe against a synthetic response, checking the service port
            # and header forwarding without a network request or production credential.
            prefix = (
                "global.fetch=async (url,options)=>{"
                "if(url!=='http://127.0.0.1:8090/api/v1/admin/publications/fixture-publication'"
                "||options.redirect!=='error'"
                "||options.headers['x-coordinator-admin-token']!==process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN)"
                "throw Error('unexpected endpoint');"
                "return {ok:true,json:async()=>(" + json.dumps(body) + ")};};"
            )
            return subprocess.check_output([node, "-e", prefix + args[5], *args[6:]],
                                           text=True, env=env, timeout=timeout).strip()

        with patch.object(n.d, "run", run):
            accepted = n.verify_canary_acceptance(publication, material)
            self.assertEqual(accepted["publication_id"], publication)
            self.assertEqual(accepted["material_id"], material)
            self.assertRegex(accepted["acceptance_sha256"], r"^[a-f0-9]{64}$")
            receipt["content_projection"]["pageCount"] = 0
            with self.assertRaises(subprocess.CalledProcessError) as ctx:
                n.verify_canary_acceptance(publication, material)
            self.assertEqual(ctx.exception.returncode, 4)

class ComposeFixture(unittest.TestCase):
    def test_real_compose_render_only(self):
        # Compose config does not require a running Docker daemon or images.
        available = shutil.which("docker") and subprocess.run(["docker", "compose", "version"], capture_output=True).returncode == 0
        if not available:
            if os.environ.get("GITHUB_ACTIONS") == "true": self.fail("Docker Compose required in CI")
            self.skipTest("Docker Compose unavailable")
        with tempfile.TemporaryDirectory() as tmp, patch.object(n.d, "BASE", pathlib.Path(tmp)):
            root = pathlib.Path(tmp)
            (root / "compose.yml").write_text("services:\n  workflow-coordinator-production:\n    image: fixture-coordinator\n")
            (root / "compose.publisher.yml").write_text(
                "services:\n  workflow-coordinator-production:\n    environment:\n      " + REQUIRED + ': "${' + REQUIRED + ':-false}"\n      ' +
                CANARY + ': "${' + CANARY + ':-}"\n  firebase-publisher:\n    image: fixture-publisher\n    environment:\n      ' + MODE + ': "${' + MODE + ':-off}"\n')
            raw = b"OTHER=keep\n"
            (root / ".env").write_bytes(raw)
            before, after = n.resolve(root / ".env"), n.preview(render_canary(raw, "bbc_fixture"))
            self.assertEqual(n.plan(before, after, "CANARY", "bbc_fixture")["target_mode"], "CANARY")
            self.assertEqual((root / ".env").read_bytes(), raw)

if __name__ == "__main__": unittest.main()
