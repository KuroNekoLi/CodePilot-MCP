"""Host-free regression tests for the Publisher deployment entrypoint."""
import contextlib
import importlib.util
import io
import json
import pathlib
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

# flock is a Linux production dependency. Do not execute real host operations.
spec=importlib.util.spec_from_file_location("publisher_deployment",pathlib.Path(__file__).with_name("publisher-deployment-v2.py"))
d=importlib.util.module_from_spec(spec)
fake=types.SimpleNamespace(flock=lambda *a:None,LOCK_EX=1,LOCK_NB=2)
with patch.dict(sys.modules,{"fcntl":fake}): spec.loader.exec_module(d)

class DeploymentTest(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        base=pathlib.Path(temp.name)
        self.image="ghcr.io/kuronekoli/codepilot-publisher@sha256:"+"a"*64
        self.revision="b"*40;self.commit="c"*40;self.fp="d"*64
        self.last=base/"last.json";self.last.write_text('{"previous_digest":"preserve"}')
        overlay=base/"compose.publisher.yml";overlay.write_text("fixture")
        env=base/"fixture.env";env.write_text("FIREBASE_PUBLISHER_IMAGE="+self.image)
        stack=contextlib.ExitStack();self.addCleanup(stack.close)
        for k,v in {"BASE":base,"OVERLAY":overlay,"ENV":env,"STATE":base/"state","LAST":self.last,"LOCK":base/"lock"}.items():
            stack.enter_context(patch.object(d,k,v))
        self.inspect=stack.enter_context(patch.object(d,"inspect",side_effect=lambda fmt: self.image if fmt=="{{.Config.Image}}" else "sha256:"+"e"*64))
        self.config=stack.enter_context(patch.object(d,"configured",return_value=json.dumps({"services":{"firebase-publisher":{"image":self.image}}})))
        self.status=stack.enter_context(patch.object(d,"status",return_value={"maintenance_protocol":2,"global":{"admission":"OPEN"},"publisher":{"admission":"OPEN","leases":{"unresolved_publisher":0}}}))
        self.label=stack.enter_context(patch.object(d,"image_label",side_effect=lambda image,key: self.revision if key=="org.opencontainers.image.revision" else self.fp))
        self.id=stack.enter_context(patch.object(d,"image_id",return_value="sha256:"+"e"*64))
        self.ready=stack.enter_context(patch.object(d,"ready",return_value=True))
        self.pull=stack.enter_context(patch.object(d,"pull_image"))
        self.compose=stack.enter_context(patch.object(d,"compose"))
        self.api=stack.enter_context(patch.object(d,"api"))
        stack.enter_context(patch.object(sys,"argv",["deploy",self.commit,self.image,self.revision,self.fp]))
    def test_reused_image_revision_and_noop_preserve_previous_cutover(self):
        out=io.StringIO()
        with contextlib.redirect_stdout(out): d.main()
        receipt=json.loads(out.getvalue())
        self.assertEqual(receipt["result"],"NOOP")
        self.assertEqual(receipt["image_revision"],self.revision)
        self.assertEqual(receipt["commit"],self.commit)
        self.assertTrue(receipt["coordinator_unchanged"])
        self.assertEqual(json.loads(self.last.read_text()),{"previous_digest":"preserve"})
        self.pull.assert_not_called();self.compose.assert_not_called();self.api.assert_not_called()
    def test_same_digest_not_ready_is_not_success(self):
        self.ready.return_value=False
        with self.assertRaisesRegex(RuntimeError,"PUBLISHER_SAME_DIGEST_NOT_READY"): d.main()
        self.compose.assert_not_called()
    def test_first_activation_requires_owner_provisioned_overlay(self):
        d.OVERLAY.unlink()
        with self.assertRaisesRegex(RuntimeError,"PUBLISHER_FIRST_INITIALIZATION_REQUIRED"): d.main()
        self.compose.assert_not_called();self.api.assert_not_called()
    def test_invalid_service_key_fails_before_maintenance(self):
        self.config.return_value=json.dumps({"services":{"publisher":{"image":self.image}}})
        with self.assertRaisesRegex(RuntimeError,"PUBLISHER_COMPOSE_OVERLAY_INVALID"): d.main()
        self.api.assert_not_called()

if __name__=="__main__": unittest.main()
