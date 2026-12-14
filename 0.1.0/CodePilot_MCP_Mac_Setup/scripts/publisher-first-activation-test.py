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
    def test_projection_configuration_remains_disabled_during_first_activation(self):
        b,m=self.fixture();c=m["services"][d.SERVICE]["environment"];p=m["services"][a.p.PUB].setdefault("environment",{})
        c.update({"ELP_PUBLISHER_PROJECTION_REQUIRED":"false","ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID":""});p["ELP_PUBLISHER_PROJECTION_MODE"]="off"
        a.verify_delta(b,m)
        for service,key,value in ((d.SERVICE,"ELP_PUBLISHER_PROJECTION_REQUIRED","true"),(d.SERVICE,"ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID","fixture"),(a.p.PUB,"ELP_PUBLISHER_PROJECTION_MODE","enabled")):
            changed=copy.deepcopy(m);changed["services"][service]["environment"][key]=value
            with self.assertRaisesRegex(RuntimeError,"PROJECTION_MUST_BE_OFF"):a.verify_delta(b,changed)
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
    def legacy_fixture(self):
        b,m=self.fixture()
        source="/fixtures/legacy-account.json"
        c=b["services"][d.SERVICE]
        c["environment"]["COORDINATOR_FIREBASE_SERVICE_ACCOUNT_FILE"]=a.LEGACY_DEST
        c["environment"]["COORDINATOR_FIREBASE_PROJECT"]="fixture-project"
        c["volumes"].append({"type":"bind","source":source,"target":a.LEGACY_DEST,"read_only":True})
        return b,m,source
    def test_legacy_delta_requires_explicit_exact_source(self):
        b,m,source=self.legacy_fixture()
        a.verify_delta(b,m,source)
        for wrong in (None,"/fixtures/other.json"):
            with self.assertRaises(RuntimeError):a.verify_delta(b,m,wrong)
    def test_legacy_delta_preserves_other_environment_and_volumes(self):
        b,m,source=self.legacy_fixture()
        for edit in ("volume","env","legacy"):
            changed=copy.deepcopy(m)
            c=changed["services"][d.SERVICE]
            if edit=="volume":c["volumes"]=[]
            elif edit=="env":c["environment"]["EXISTING"]="changed"
            else:c["environment"]["COORDINATOR_FIREBASE_PROJECT"]="fixture-project"
            with self.assertRaises(RuntimeError):a.verify_delta(b,changed,source)
    def test_exact_legacy_bind_replaced_with_readonly_shared(self):
        source="/fixtures/legacy-account.json"
        data=["volume|data|/vol/data|/data|true","volume|artifacts|/vol/artifacts|/artifacts|true"]
        old="bind||"+source+"|"+a.LEGACY_DEST+"|false"
        shared="bind||/fixtures/shared|/run/secrets/"+a.p.SHARED+"|false"
        before=data+[old]
        a.verify_mounts(before,data+[shared],"/fixtures/shared",source)
        for invalid in (data+[old,shared],data[:1]+[shared],data+[shared.replace("|false","|true")]):
            with self.assertRaises(RuntimeError):a.verify_mounts(before,invalid,"/fixtures/shared",source)
class LegacyOverlay(unittest.TestCase):
    def test_renderer_preserves_exact_volume_metadata(self):
        spec=importlib.util.spec_from_file_location("overlay",pathlib.Path(__file__).with_name("publisher-legacy-overlay.py"))
        overlay=importlib.util.module_from_spec(spec);spec.loader.exec_module(overlay)
        source="/fixtures/legacy-account.json"
        data=[{"type":"volume","source":"data","target":"/data","volume":{"nocopy":True}},{"type":"volume","source":"artifacts","target":"/artifacts","read_only":False}]
        volumes=data+[{"type":"bind","source":source,"target":a.LEGACY_DEST,"read_only":True}]
        template=pathlib.Path(__file__).resolve().parent.parent.joinpath("docker-compose.publisher.yml").read_text(encoding="utf-8")
        actual=overlay.render(volumes,source,template)
        line=next(x for x in actual.splitlines() if "volumes: !override " in x)
        self.assertEqual(json.loads(line.split("!override ",1)[1]),data)
        self.assertTrue(all(k+": !reset null" in actual for k in a.LEGACY_ENV))
        self.assertNotIn(source,actual)
        with self.assertRaises(RuntimeError):overlay.render(volumes,"/fixtures/wrong.json",template)
    def test_renderer_selects_production_default_only(self):
        spec=importlib.util.spec_from_file_location("overlay",pathlib.Path(__file__).with_name("publisher-legacy-overlay.py"))
        overlay=importlib.util.module_from_spec(spec);spec.loader.exec_module(overlay)
        source="/fixtures/legacy-account.json"
        template=pathlib.Path(__file__).resolve().parent.parent.joinpath("docker-compose.publisher.yml").read_text(encoding="utf-8")
        volumes=[{"type":"bind","source":source,"target":a.LEGACY_DEST}]
        result=overlay.render(volumes,source,template,"default")
        self.assertIn("    networks:\n      - default\n",result)
        self.assertNotIn("      - migration\n",result)
        self.assertNotIn("\nnetworks:\n  migration:",result)
        with self.assertRaises(RuntimeError):overlay.render(volumes,source,template,"other")
    def test_compose_merge_of_legacy_overlay(self):
        self.exercise_compose("migration")
    def test_compose_merge_production_default_overlay(self):
        self.exercise_compose("default")
    def exercise_compose(self,network_key):
        import os, shutil, subprocess
        if os.name!="posix":self.skipTest("Linux Compose fixture runs on CI")
        if not shutil.which("docker"):
            if os.environ.get("GITHUB_ACTIONS")=="true":self.fail("Docker Compose required in CI")
            self.skipTest("Docker Compose unavailable on local test host")
        result=subprocess.run(["docker","compose","version","--short"],capture_output=True,text=True)
        if result.returncode:
            if os.environ.get("GITHUB_ACTIONS")=="true":self.fail("Docker Compose required in CI")
            self.skipTest("Docker Compose unavailable on local test host")
        spec=importlib.util.spec_from_file_location("overlay",pathlib.Path(__file__).with_name("publisher-legacy-overlay.py"))
        overlay=importlib.util.module_from_spec(spec);spec.loader.exec_module(overlay)
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp)
            source=str(root/"legacy.json")
            service={"image":"fixture-coordinator","environment":{"COORDINATOR_FIREBASE_SERVICE_ACCOUNT_FILE":a.LEGACY_DEST,"COORDINATOR_FIREBASE_PROJECT":"fixture-project","OTHER":"keep"},"networks":[network_key],"volumes":[{"type":"volume","source":"data","target":"/data","volume":{"nocopy":True}},{"type":"volume","source":"artifacts","target":"/artifacts"},{"type":"bind","source":source,"target":a.LEGACY_DEST,"read_only":True}]}
            base={"services":{d.SERVICE:service},"volumes":{"data":{},"artifacts":{}},"networks":{network_key:({"external":True} if network_key=="migration" else {})}}
            (root/"compose.json").write_text(json.dumps(base))
            env={"PUBLISHER_FIREBASE_PROJECT":"fixture-project","PUBLISHER_FIREBASE_BUCKET":"fixture-bucket","PUBLISHER_FIREBASE_OWNER_UID":"fixture-owner","PUBLISHER_ELP_SYNC_PROTOCOL":"3","FIREBASE_PUBLISHER_IMAGE":"ghcr.io/kuronekoli/codepilot-publisher@sha256:"+"a"*64,"COORDINATOR_PUBLISHER_TOKEN_FILE":str(root/"shared"),"PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE":str(root/"account")}
            (root/".env").write_text("".join(k+"="+v+"\n" for k,v in env.items()))
            def config(*extra):
                result=subprocess.run(["docker","compose","--project-name",d.PROJECT,"--env-file",str(root/".env"),"-f",str(root/"compose.json"),*extra,"config","--format","json"],capture_output=True,text=True)
                self.assertEqual(result.returncode,0,"Compose render failed")
                return json.loads(result.stdout)
            before=config()
            template=pathlib.Path(__file__).resolve().parent.parent.joinpath("docker-compose.publisher.yml").read_text(encoding="utf-8")
            out=root/"overlay.yml"
            out.write_text(overlay.render(before["services"][d.SERVICE]["volumes"],source,template,network_key))
            merged=config("-f",str(out))
            a.p.validate(merged)
            a.verify_delta(before,merged,source)
class Supervisor(unittest.TestCase):
    def exercise(self,fail=False,same_image=False,projected=False,bad_config=False):
        from contextlib import ExitStack
        with tempfile.TemporaryDirectory() as tmp,ExitStack() as stack:
            base=pathlib.Path(tmp);state=base/".deployment-state";last=base/".deployment-last-receipt.json"
            rev="a"*40;oldref="codepilot/workflow-coordinator:production-"+"b"*40;targetref="codepilot/workflow-coordinator:production-"+rev
            old="sha256:"+"b"*64;target=old if same_image or projected else "sha256:"+"a"*64
            if projected:oldref=targetref
            live={"image":old,"session":None};actions=[]
            def api(method,path,body=None,key=None):
                if method=="GET":
                    return {"maintenance_protocol":2,"global":{"admission":"BLOCKED" if live["session"] else "OPEN","active_session":live["session"]},"central_leases":{"drained":True,"live_count":0,"unresolved_publisher":0}}
                if path=="/sessions":
                    if projected:self.assertEqual(body["reason_code"],"PROJECTION_CONFIG_CUTOVER")
                    live["session"]={"session_id":"fixture-session","generation":"fixture-generation","state_version":1,"state":"DRAINING","owner_type":"ADMIN","scope_type":"GLOBAL","scope_id":"GLOBAL","deployment_id":body["deployment_id"],"target_revision":body["target_revision"],"previous_revision":body["previous_revision"],"deadline_at_ms":d.now()+120000}
                elif path.endswith("/heartbeat"):
                    return dict(live["session"])
                else:
                    action=body["action"];actions.append(action);v=live["session"]
                    if action=="verify-deploy":
                        self.assertEqual(body["evidence"]["phase"],"VERIFIED");self.assertTrue(body["evidence"]["mounts_verified"])
                        if projected:self.assertTrue(json.loads(state.read_text())["projection_readback"]["configuration_verified"])
                    v["state"]={"observe-drain":"DRAINED","begin-deploy":"DEPLOYING","verify-deploy":"VERIFYING","complete":"COMPLETED","request-recovery":"RECOVERY_REQUIRED"}[action];v["state_version"]+=1
                return dict(live["session"])
            replacements={"BASE":base,"STATE":state,"LAST":last,"assert_host_lock":lambda:None,"ready":lambda:True,"image_id":lambda x:old if x==oldref else target,"image_revision":lambda x:rev,"inspect":lambda fmt:live["image"] if fmt=="{{.Image}}" else rev,"mounts":lambda:["existing"],"others":lambda:["unrelated"],"api":api,"execute":MagicMock(),"set_image":MagicMock()}
            for k,v in replacements.items():stack.enter_context(patch.object(d,k,v))
            # Only the Windows test fixture substitutes Linux directory fsync/chown.
            if not hasattr(d.os,"O_DIRECTORY"):stack.enter_context(patch.object(d,"atomic",lambda path,value:path.write_bytes(value)))
            activation=MagicMock(spec=["preflight","evidence","assert_prepared","install","ready","verify_category","verify","readback","complete","backup_completed","intent_proof"]) if projected else MagicMock(spec=a.Activation)
            activation.evidence.return_value={"kind":"PUBLISHER_FIRST_ACTIVATION"};activation.ready.return_value=True
            if projected:
                from projection_cutover_evidence import plan
                from projection_config_delta import COORD,PUB,REQUIRED,CANARY,MODE
                before={"services":{COORD:{"environment":{REQUIRED:"false",CANARY:""}},PUB:{"environment":{MODE:"off"}}}}
                after=copy.deepcopy(before);after["services"][COORD]["environment"].update({REQUIRED:"true",CANARY:"bbc_fixture"});after["services"][PUB]["environment"][MODE]="enabled"
                intent=plan(before,after,"CANARY","bbc_fixture");intent["material_id"]="bbc_fixture";pub_image="sha256:"+"c"*64
                activation.evidence.return_value={"kind":"PROJECTION_CONFIG_CUTOVER","plan":intent,"publisher_image_id":pub_image}
                activation.intent_proof.return_value={"config_sha256":intent["previous_sha256"],"mode":"OFF","material_id":"","publisher_image_id":pub_image}
                def readback(session):
                    return {**{k:session[k] for k in ("session_id","generation","deployment_id")},"lock_held":True,"drained":True,"live_count":0,"unresolved_publisher":0,"config_sha256":intent["previous_sha256" if bad_config else "target_sha256"],"mode":"CANARY","material_id":"bbc_fixture","coordinator_required":True,"coordinator_canary":True,"publisher_mode":"enabled","coordinator_before_image":old,"coordinator_after_image":old,"publisher_before_image":pub_image,"publisher_after_image":pub_image,"coordinator_ready":True,"publisher_ready":True,"mounts_unchanged":True,"unrelated_services_unchanged":True,"publisher_identity_verified":True,"backup_verified":True}
                activation.readback.side_effect=readback
            def invoke():
                if projected:d.main(argv=[rev,targetref,oldref,oldref],projection=activation)
                else:d.main(activation,[rev,targetref,oldref,oldref])
            def install():
                live["image"]=target
                if fail:raise RuntimeError("TEST_ACTIVATION_FAILED")
            activation.install.side_effect=install
            if fail or bad_config:
                with self.assertRaisesRegex(ValueError if bad_config else RuntimeError,"CONFIG_READBACK_MISMATCH" if bad_config else "TEST_ACTIVATION_FAILED"):invoke()
                self.assertEqual(json.loads(state.read_text())["state"],"RECOVERY_REQUIRED")
                self.assertNotIn("complete",actions);activation.complete.assert_not_called()
                self.assertFalse(last.exists())
            else:
                invoke()
                self.assertEqual(actions,["observe-drain","begin-deploy","verify-deploy","complete"])
                self.assertFalse(state.exists());self.assertEqual(json.loads(last.read_text())["activation"]["kind"],"PROJECTION_CONFIG_CUTOVER" if projected else "PUBLISHER_FIRST_ACTIVATION")
                if projected:
                    self.assertEqual(json.loads(last.read_text())["projection_readback"]["mode"],"CANARY")
                    d.set_image.assert_not_called()
                activation.verify_category.assert_called_once();activation.verify.assert_called_once_with(["existing"],["unrelated"]);activation.complete.assert_called_once()
    def test_success_uses_existing_global_supervisor(self):self.exercise()
    def test_failed_cutover_keeps_owned_recovery(self):self.exercise(True)
    def test_same_image_first_activation_still_performs_verified_cutover(self):self.exercise(same_image=True)
    def test_projection_requires_durable_configuration_receipt(self):self.exercise(projected=True)
    def test_projection_wrong_config_keeps_recovery_required(self):self.exercise(projected=True,bad_config=True)
if __name__=="__main__":unittest.main()
