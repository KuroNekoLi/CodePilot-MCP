#!/usr/bin/env python3
"""Owner-local first activation of the independent Publisher.

No SSH forced-command dispatch. Requires an owner-approved local invocation,
a reviewed staged overlay, and already downloaded immutable CI images.
The existing GLOBAL deployment supervisor owns drain, backup and recovery.
"""
import argparse, copy, hashlib, importlib.util, json, os, pathlib, re, subprocess, sys

HERE=pathlib.Path(__file__).resolve().parent
def module(name,filename):
    spec=importlib.util.spec_from_file_location(name,HERE/filename)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    return m
d=module("coordinator_release","coordinator-deployment-v2.py")
p=module("activation_preflight","publisher-activation-preflight.py")
PUB="migration-firebase-publisher"
RECEIPT=d.BASE/".publisher-activation-receipt.json"
COORD_REF=re.compile(r"ghcr[.]io/kuronekoli/codepilot-coordinator@sha256:[a-f0-9]{64}")
PUB_REF=re.compile(r"ghcr[.]io/kuronekoli/codepilot-publisher@sha256:[a-f0-9]{64}")
FP=re.compile(r"[a-f0-9]{64}")
ALLOWED_ENV={"COORDINATOR_PUBLISHER_PROJECT","COORDINATOR_PUBLISHER_BUCKET","COORDINATOR_PUBLISHER_OWNER_UID","WORKFLOW_COORDINATOR_PUBLISHER_TOKEN_FILE","WORKFLOW_FIREBASE_PUBLISHER_URL"}
require=d.require

def compose_args(overlay):
    files=["-f",str(d.BASE/"compose.yml")]
    if overlay:files+=["-f",str(d.BASE/"compose.publisher.yml")]
    return ["docker","compose","--project-name",d.PROJECT,"--env-file",str(d.BASE/".env"),*files]

def config(overlay):
    return json.loads(d.run(*compose_args(overlay),"config","--format","json"))

def verify_delta(base,merged):
    """Permit only the declared Coordinator-side additions and one new service."""
    before=copy.deepcopy(base["services"]);after=copy.deepcopy(merged["services"])
    require(p.PUB not in before and set(after)==set(before)|{p.PUB},"ACTIVATION_SERVICE_DELTA_INVALID")
    after.pop(p.PUB)
    c0,c1=before[d.SERVICE],after[d.SERVICE]
    old,new=c0.pop("environment",{}),c1.pop("environment",{})
    require(set(new)-set(old)<=ALLOWED_ENV and all(new.get(k)==v for k,v in old.items() if k not in ALLOWED_ENV),"ACTIVATION_UNEXPECTED_ENV_DELTA")
    old_secrets,new_secrets=p.refs(c0),p.refs(c1)
    require(p.SHARED not in old_secrets and new_secrets in ({**old_secrets,p.SHARED:p.SHARED},{**old_secrets,p.SHARED:"/run/secrets/"+p.SHARED}),"ACTIVATION_UNEXPECTED_SECRET_DELTA")
    c0.pop("secrets",None);c1.pop("secrets",None)
    require(before==after,"ACTIVATION_UNEXPECTED_SERVICE_DELTA")
    for key in ("volumes","networks","configs","secrets"):
        require(all(merged.get(key,{}).get(k)==v for k,v in base.get(key,{}).items()),"ACTIVATION_UNEXPECTED_RESOURCE_DELTA")

def verify_mounts(before,after,shared_path):
    dest="/run/secrets/"+p.SHARED
    additions=[m.split("|") for m in after if m.split("|")[3]==dest]
    require(not any(m.split("|")[3]==dest for m in before),"ACTIVATION_ALREADY_MOUNTED")
    require(len(additions)==1 and additions[0][0]=="bind" and os.path.realpath(additions[0][2])==os.path.realpath(shared_path) and additions[0][4]=="false","ACTIVATION_SHARED_MOUNT_UNVERIFIED")
    require(sorted(m for m in after if m.split("|")[3]!=dest)==sorted(before),"ACTIVATION_UNEXPECTED_MOUNT_DELTA")

def verify_image(ref,revision,fingerprint,kind):
    pattern=COORD_REF if kind=="coordinator" else PUB_REF
    require(pattern.fullmatch(ref) and d.SHA.fullmatch(revision) and FP.fullmatch(fingerprint),"ACTIVATION_IMAGE_METADATA_INVALID")
    digests=json.loads(d.run("docker","image","inspect","--format","{{json .RepoDigests}}",ref))
    require(ref in digests,"ACTIVATION_PREPULL_REQUIRED")
    require(d.image_revision(ref)==revision and d.run("docker","image","inspect","--format",'{{ index .Config.Labels "io.codepilot.'+kind+'.build-fingerprint" }}',ref)==fingerprint,"ACTIVATION_IMAGE_METADATA_MISMATCH")
    return d.image_id(ref)

class Activation:
    def __init__(self,publisher_ref,publisher_revision,publisher_fp):
        self.ref=publisher_ref;self.revision=publisher_revision;self.fp=publisher_fp
    def config_stamp(self):
        return tuple(hashlib.sha256((d.BASE/name).read_bytes()).digest() for name in ("compose.yml","compose.publisher.yml",".env"))
    def preflight(self,previous,image):
        require(not RECEIPT.exists() and not (d.BASE/".publisher-deployment-last-receipt.json").exists(),"ACTIVATION_ALREADY_RECORDED")
        require(not any(line.split()[0]==PUB for line in d.others()),"ACTIVATION_PUBLISHER_ALREADY_EXISTS")
        for name in ("compose.yml","compose.publisher.yml",".env"):
            path=d.BASE/name
            require(path.is_file() and not path.is_symlink(),"ACTIVATION_CONFIG_FILE_INVALID")
        base,merged=config(False),config(True)
        require(base["services"][d.SERVICE]["image"]==previous and merged["services"][d.SERVICE]["image"]==previous,"ACTIVATION_PREVIOUS_IMAGE_MISMATCH")
        self.paths=p.validate(merged);p.check_files(self.paths);verify_delta(base,merged)
        require(merged["services"][p.PUB]["image"]==self.ref,"ACTIVATION_PUBLISHER_CANDIDATE_MISMATCH")
        self.publisher_id=verify_image(self.ref,self.revision,self.fp,"publisher")
        self.previous=previous;self.target=image;self.stamp=self.config_stamp()
        self.before_container=d.inspect("{{.Id}}")
        require(not any(m.split("|")[3]=="/run/secrets/"+p.SHARED for m in d.mounts()),"ACTIVATION_ALREADY_MOUNTED")
    def evidence(self):
        return {"kind":"PUBLISHER_FIRST_ACTIVATION","publisher_image":self.ref,"publisher_revision":self.revision,"publisher_fingerprint":self.fp,"previous_coordinator_image":self.previous,"target_coordinator_image":self.target}
    def assert_prepared(self):
        require(self.config_stamp()==self.stamp,"ACTIVATION_CONFIG_CHANGED")
        p.check_files(self.paths)
    def install(self):
        # GLOBAL remains drained; no publisher claim may start during this cutover.
        for service in (d.SERVICE,p.PUB):
            d.execute(*compose_args(True),"up","-d","--no-deps","--no-build","--pull","never","--force-recreate",service,timeout=300)
    def ready(self):
        try:
            return d.inspect("{{.State.Health.Status}}",PUB)=="healthy" and d.inspect("{{.Image}}",PUB)==self.publisher_id
        except (subprocess.SubprocessError,OSError):return False
    def verify_category(self):
        output=d.run("docker","exec",PUB,"node","dist/publisher/main.js","--verify-category-snapshot",timeout=60)
        rows=[]
        for line in output.splitlines():
            try:rows.append(json.loads(line))
            except ValueError:pass
        require(any(isinstance(x,dict) and x.get("event")=="firebase_publisher_atomic_category_verified" and x.get("status")=="PASS" for x in rows),"ACTIVATION_CATEGORY_VERIFICATION_FAILED")
    def verify(self,before_mounts,before_others):
        require(self.ready(),"ACTIVATION_PUBLISHER_NOT_READY")
        require(d.inspect("{{.Id}}")!=self.before_container,"ACTIVATION_COORDINATOR_NOT_RECREATED")
        verify_mounts(before_mounts,d.mounts(),self.paths[p.SHARED])
        require(sorted(x for x in d.others() if x.split()[0]!=PUB)==sorted(before_others),"ACTIVATION_UNRELATED_CONTAINER_CHANGED")
        mounts=json.loads(d.inspect("{{json .Mounts}}",PUB))
        for key,path in self.paths.items():
            matches=[m for m in mounts if m.get("Destination")=="/run/secrets/"+key]
            require(len(matches)==1 and matches[0].get("Type")=="bind" and not matches[0].get("RW") and os.path.realpath(matches[0].get("Source",""))==os.path.realpath(path),"ACTIVATION_PUBLISHER_MOUNT_UNVERIFIED")
    def complete(self,session):
        # Record only after the central owned session has completed.
        d.write_json(RECEIPT,{"schema_version":1,"service":p.PUB,"result":"ACTIVATED","maintenance_scope":"GLOBAL","first_activation":True,"publisher_image":self.ref,"publisher_revision":self.revision,"publisher_fingerprint":self.fp,"coordinator_image":self.target,"previous_coordinator_image":self.previous,"health":"PASS","readiness":"PASS","atomic_category_readonly":"PASS","session_id":session["session_id"],"generation":session["generation"],"deployed_at_ms":d.now()})
        print("Publisher first activation receipt recorded; live publication remains a separate gate.")

def main():
    require(os.geteuid()==0,"ACTIVATION_OWNER_LOCAL_AUTH_REQUIRED")
    cli=argparse.ArgumentParser(description=__doc__)
    for name in ("coordinator-image","coordinator-revision","coordinator-fingerprint","publisher-image","publisher-revision","publisher-fingerprint"):
        cli.add_argument("--"+name,required=True)
    cli.add_argument("--apply",action="store_true",help="explicit owner-approved cutover")
    a=cli.parse_args()
    require(a.apply,"ACTIVATION_EXPLICIT_APPLY_REQUIRED")
    import fcntl
    path="/run/lock/codepilot-coordinator-production-deploy.lock"
    fd=os.open(path,os.O_CREAT|os.O_RDWR,0o600)
    if fd!=9:os.dup2(fd,9);os.close(fd)
    try:
        fcntl.flock(9,fcntl.LOCK_EX|fcntl.LOCK_NB)
        require(not d.STATE.exists() and not (d.BASE/".publisher-deployment-state").exists() and not (d.BASE/".publisher-activation-state").exists(),"ACTIVATION_RECOVERY_REQUIRED")
        target_id=verify_image(a.coordinator_image,a.coordinator_revision,a.coordinator_fingerprint,"coordinator")
        previous=d.inspect("{{.Config.Image}}")
        require(d.IMAGE.fullmatch(previous) and d.image_id(previous)==d.inspect("{{.Image}}"),"ACTIVATION_PREVIOUS_IMAGE_UNVERIFIED")
        alias="codepilot/workflow-coordinator:production-"+a.coordinator_revision+"-"+a.coordinator_image.rsplit(":",1)[1]
        activation=Activation(a.publisher_image,a.publisher_revision,a.publisher_fingerprint)
        activation.preflight(previous,alias)
        d.execute("docker","tag",a.coordinator_image,alias,timeout=30)
        d.main(activation=activation,argv=[a.coordinator_revision,alias,previous,previous])
    finally:os.close(9)
if __name__=="__main__":
    try:main()
    except Exception as error:
        code=str(error)
        print(code if re.fullmatch(r"[A-Z0-9_]{1,100}",code) else "PUBLISHER_FIRST_ACTIVATION_FAILED",file=sys.stderr)
        sys.exit(1)
