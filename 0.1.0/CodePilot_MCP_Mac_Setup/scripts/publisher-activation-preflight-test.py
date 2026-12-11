import copy, importlib.util, pathlib, tempfile, unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location("activation",pathlib.Path(__file__).with_name("publisher-activation-preflight.py"))
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
def fixture():
    t={"PROJECT":"demo","BUCKET":"demo-bucket","OWNER_UID":"demo-owner"}
    shared={"WORKFLOW_COORDINATOR_PUBLISHER_TOKEN_FILE":"/run/secrets/"+a.SHARED}
    c={"image":"fixture-coordinator","networks":{"migration":None},"environment":{**shared,"WORKFLOW_FIREBASE_PUBLISHER_URL":"http://firebase-publisher:8091/",**{"COORDINATOR_PUBLISHER_"+k:v for k,v in t.items()}},"secrets":[a.SHARED]}
    p={"image":"ghcr.io/kuronekoli/codepilot-publisher@sha256:"+"b"*64,"container_name":"migration-firebase-publisher","read_only":True,"networks":{"migration":None},"environment":{**shared,"WORKFLOW_COORDINATOR_URL":"http://workflow-coordinator-production:8090","PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE":"/run/secrets/"+a.ACCOUNT,"PUBLISHER_ELP_SYNC_PROTOCOL":"3",**{"PUBLISHER_FIREBASE_"+k:v for k,v in t.items()}},"secrets":[a.SHARED,a.ACCOUNT]}
    base=pathlib.Path.cwd().resolve()
    return {"services":{a.COORD:c,a.PUB:p},"networks":{"migration":{"name":"migration","external":True}},"secrets":{a.SHARED:{"file":str(base/"fixture-shared")},a.ACCOUNT:{"file":str(base/"fixture-account")}}}
class Preflight(unittest.TestCase):
    def test_valid(self): self.assertEqual(set(a.validate(fixture())),{a.SHARED,a.ACCOUNT})
    def test_production_default_network(self):
        x=fixture()
        for service in x["services"].values():service["networks"]={"default":None}
        x["networks"]={"default":{"name":a.COORD+"_default"}}
        a.validate(x)
        x["services"][a.PUB]["networks"]={"migration":None}
        with self.assertRaisesRegex(RuntimeError,"NETWORK_MISSING"):a.validate(x)
        x["services"][a.PUB]["networks"]={"default":None,"migration":None}
        with self.assertRaisesRegex(RuntimeError,"NETWORK_MISSING"):a.validate(x)
        x["services"][a.PUB]["networks"]={"default":None}
        x["networks"]["default"]["name"]="unrelated_default"
        with self.assertRaisesRegex(RuntimeError,"NETWORK_IDENTITY_INVALID"):a.validate(x)
        x["networks"]["default"]={"name":a.COORD+"_default","external":True}
        with self.assertRaisesRegex(RuntimeError,"NETWORK_IDENTITY_INVALID"):a.validate(x)
    def test_target_mismatch(self):
        x=fixture();x["services"][a.PUB]["environment"]["PUBLISHER_FIREBASE_OWNER_UID"]="other"
        with self.assertRaisesRegex(RuntimeError,"TARGET_MISMATCH"): a.validate(x)
    def test_v2_rejected(self):
        x=fixture();x["services"][a.PUB]["environment"]["PUBLISHER_ELP_SYNC_PROTOCOL"]="2"
        with self.assertRaisesRegex(RuntimeError,"SYNC_V3_REQUIRED"): a.validate(x)
    def test_legacy_credential_rejected(self):
        x=fixture();x["services"][a.COORD]["secrets"].append(a.ACCOUNT)
        with self.assertRaisesRegex(RuntimeError,"COORDINATOR_SECRET_SCOPE"): a.validate(x)
    def test_no_public_port_or_socket(self):
        for key,value in (("ports",["8091:8091"]),("volumes",["/var/run/docker.sock:/var/run/docker.sock"])):
            x=fixture();x["services"][a.PUB][key]=value
            with self.assertRaisesRegex(RuntimeError,"ISOLATION_INVALID|SOCKET_FORBIDDEN"): a.validate(x)
    def test_shared_file_cannot_be_account(self):
        x=fixture();x["secrets"][a.ACCOUNT]=copy.deepcopy(x["secrets"][a.SHARED])
        with self.assertRaisesRegex(RuntimeError,"DISTINCT_FILES"): a.validate(x)
class OverlayPersistence(unittest.TestCase):
    def test_coordinator_requires_first_activation_receipt_and_preserves_overlay(self):
        spec=importlib.util.spec_from_file_location("coord_deploy",pathlib.Path(__file__).with_name("coordinator-deployment-v2.py"))
        d=importlib.util.module_from_spec(spec);spec.loader.exec_module(d)
        with tempfile.TemporaryDirectory() as temp, patch.object(d,"BASE",pathlib.Path(temp)), patch.object(d,"execute") as execute:
            overlay=d.BASE/"compose.publisher.yml"
            overlay.write_text("fixture")
            with self.assertRaisesRegex(RuntimeError,"PUBLISHER_FIRST_ACTIVATION_REQUIRED"): d.compose("ps")
            execute.assert_not_called()
            (d.BASE/".publisher-activation-receipt.json").write_text("{}")
            d.compose("ps")
            self.assertIn(str(overlay),execute.call_args.args)
            overlay.unlink()
            with self.assertRaisesRegex(RuntimeError,"PUBLISHER_COMPOSE_OVERLAY_MISSING"): d.compose("ps")

if __name__=="__main__": unittest.main()
