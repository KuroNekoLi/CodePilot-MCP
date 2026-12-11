"""Host-free first-activation tests; no Docker or privileged commands."""
import copy, importlib.util, json, pathlib, tempfile, unittest
from unittest.mock import MagicMock, patch
spec=importlib.util.spec_from_file_location("first_activation",pathlib.Path(__file__).with_name("publisher-first-activation.py"))
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
d=a.d
class Contract(unittest.TestCase):
    def fixture(self):
        b={"services":{d.SERVICE:{"image":"previous","environment":{"EXISTING":"unchanged"},"secrets":["admin"],"volumes":[{"source":"data","target":"/data"}]},"unrelated":{"image":"other"}},"secrets":{"admin":{"file":"existing"}},"volumes":{"data":{"name":"data"}}}
        m=copy.deepcopy(b)
        c=m["services"][d.SERVICE]
        c["environment"].update({"COORDINATOR_PUBLISHER_PROJECT":"project","WORKFLOW_FIREBASE_PUBLISHER_URL":"http://firebase-publisher:8091/"})
        c["secrets"].append(a.p.SHARED)
        m["services"][a.p.PUB]={"image":"new"}
        m["secrets"][a.p.SHARED]={"file":"fixture"}
        return b,m
    def test_only_declared_configuration_changes(self):
        b,m=self.fixture();a.verify_delta(b,m)
    def test_reject_unrelated_service_changes(self):
        b,m=self.fixture();m["services"]["unrelated"]["image"]="different"
        with self.assertRaisesRegex(RuntimeError,"SERVICE_DELTA"):a.verify_delta(b,m)
    def test_reject_removed_volume(self):
        b,m=self.fixture();m["services"][d.SERVICE]["volumes"]=[]
        with self.assertRaisesRegex(RuntimeError,"SERVICE_DELTA"):a.verify_delta(b,m)
    def test_reject_changed_existing_secret(self):
        b,m=self.fixture();m["secrets"]["admin"]["file"]="changed"
        with self.assertRaisesRegex(RuntimeError,"RESOURCE_DELTA"):a.verify_delta(b,m)
    def test_reject_unrelated_environment_change(self):
        b,m=self.fixture();m["services"][d.SERVICE]["environment"]["EXISTING"]="changed"
        with self.assertRaisesRegex(RuntimeError,"ENV_DELTA"):a.verify_delta(b,m)
    def test_mount_delta_exact_and_readonly(self):
        before=["volume|data|/vol/data|/data|true"]
        dest="/run/secrets/"+a.p.SHARED
        added="bind||/fixtures/shared|"+dest+"|false"
        a.verify_mounts(before,before+[added],"/fixtures/shared")
        for after in ([added],before+[added.replace("|false","|true")],before+[added,"bind||/other|/other|false"]):
            with self.assertRaises(RuntimeError):a.verify_mounts(before,after,"/fixtures/shared")
class Supervisor(unittest.TestCase):
    def exercise(self,fail=False,same_image=False):
        from contextlib import ExitStack
        with tempfile.TemporaryDirectory() as tmp,ExitStack() as stack:
            base=pathlib.Path(tmp);state=base/".deployment-state";last=base/".deployment-last-receipt.json"
            rev="a"*40;oldref="codepilot/workflow-coordinator:production-"+"b"*40;targetref="codepilot/workflow-coordinator:production-"+rev
            old="sha256:"+"b"*64;target=old if same_image else "sha256:"+"a"*64
            live={"image":old,"session":None};actions=[]
            def api(method,path,body=None,key=None):
                if method=="GET":
                    return {"maintenance_protocol":2,"global":{"admission":"BLOCKED" if live["session"] else "OPEN","active_session":live["session"]},"central_leases":{"drained":True,"live_count":0,"unresolved_publisher":0}}
                if path=="/sessions":
                    live["session"]={"session_id":"fixture-session","generation":"fixture-generation","state_version":1,"state":"DRAINING","owner_type":"ADMIN","scope_type":"GLOBAL","scope_id":"GLOBAL","deployment_id":body["deployment_id"],"target_revision":body["target_revision"],"previous_revision":body["previous_revision"],"deadline_at_ms":d.now()+120000}
                elif path.endswith("/heartbeat"):
                    return dict(live["session"])
                else:
                    action=body["action"];actions.append(action);v=live["session"]
                    if action=="verify-deploy":self.assertEqual(body["evidence"]["phase"],"VERIFIED");self.assertTrue(body["evidence"]["mounts_verified"])
                    v["state"]={"observe-drain":"DRAINED","begin-deploy":"DEPLOYING","verify-deploy":"VERIFYING","complete":"COMPLETED","request-recovery":"RECOVERY_REQUIRED"}[action];v["state_version"]+=1
                return dict(live["session"])
            replacements={"BASE":base,"STATE":state,"LAST":last,"assert_host_lock":lambda:None,"ready":lambda:True,"image_id":lambda x:old if x==oldref else target,"image_revision":lambda x:rev,"inspect":lambda fmt:live["image"] if fmt=="{{.Image}}" else rev,"mounts":lambda:["existing"],"others":lambda:["unrelated"],"api":api,"execute":MagicMock(),"set_image":MagicMock()}
            for k,v in replacements.items():stack.enter_context(patch.object(d,k,v))
            # Only the Windows test fixture substitutes Linux directory fsync/chown.
            if not hasattr(d.os,"O_DIRECTORY"):stack.enter_context(patch.object(d,"atomic",lambda path,value:path.write_bytes(value)))
            activation=MagicMock(spec=a.Activation);activation.evidence.return_value={"kind":"PUBLISHER_FIRST_ACTIVATION"};activation.ready.return_value=True
            def install():
                live["image"]=target
                if fail:raise RuntimeError("TEST_ACTIVATION_FAILED")
            activation.install.side_effect=install
            if fail:
                with self.assertRaisesRegex(RuntimeError,"TEST_ACTIVATION_FAILED"):d.main(activation,[rev,targetref,oldref,oldref])
                self.assertEqual(json.loads(state.read_text())["state"],"RECOVERY_REQUIRED")
                self.assertNotIn("complete",actions);activation.complete.assert_not_called()
                self.assertFalse(last.exists())
            else:
                d.main(activation,[rev,targetref,oldref,oldref])
                self.assertEqual(actions,["observe-drain","begin-deploy","verify-deploy","complete"])
                self.assertFalse(state.exists());self.assertEqual(json.loads(last.read_text())["activation"]["kind"],"PUBLISHER_FIRST_ACTIVATION")
                activation.verify_category.assert_called_once();activation.verify.assert_called_once_with(["existing"],["unrelated"]);activation.complete.assert_called_once()
    def test_success_uses_existing_global_supervisor(self):self.exercise()
    def test_failed_cutover_keeps_owned_recovery(self):self.exercise(True)
    def test_same_image_first_activation_still_performs_verified_cutover(self):self.exercise(same_image=True)
if __name__=="__main__":unittest.main()
