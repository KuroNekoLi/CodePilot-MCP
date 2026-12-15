#!/usr/bin/env python3
"""V4 Coordinator release supervisor; caller holds existing production flock."""
import json, os, pathlib, re, subprocess, sys, tempfile, threading, time, uuid, urllib.request
BASE=pathlib.Path("/opt/migration/apps/workflow-coordinator-production")
CONTAINER="migration-workflow-coordinator-production"
SERVICE=PROJECT="workflow-coordinator-production"
STATE=BASE/".deployment-state"
LAST=BASE/".deployment-last-receipt.json"
PREFIX="/api/v2/maintenance"
HELPER="/usr/local/sbin/codepilot-coordinator-maintenance-v2"
SHA=re.compile(r"[a-f0-9]{40}\Z")
DIGEST=re.compile(r"sha256:[a-f0-9]{64}\Z")
IMAGE=re.compile(r"codepilot/workflow-coordinator:production-[a-f0-9]{40}(?:-[a-f0-9]{64})?\Z")
def require(condition,code):
    if not condition: raise RuntimeError(code)
def now(): return int(time.time()*1000)
def run(*args,timeout=60):
    return subprocess.check_output(args,text=True,stderr=subprocess.DEVNULL,timeout=timeout).strip()
def execute(*args,timeout=1800,pass_fds=()):
    subprocess.run(args,check=True,timeout=timeout,**({"pass_fds":pass_fds} if pass_fds else {}))
def atomic(path,value):
    fd,name=tempfile.mkstemp(prefix=path.name+".",dir=path.parent)
    try:
        with os.fdopen(fd,"wb") as out:
            out.write(value);out.flush();os.fsync(out.fileno())
        if path.exists():
            st=path.stat();os.chown(name,st.st_uid,st.st_gid);os.chmod(name,st.st_mode & 0o777)
        os.replace(name,path)
        d=os.open(path.parent,os.O_DIRECTORY)
        try:os.fsync(d)
        finally:os.close(d)
    finally:
        if os.path.exists(name):os.unlink(name)
def write_json(path,data):atomic(path,(json.dumps(data,indent=2)+"\n").encode())
def api(method,path,body=None,key=None):
    req={"method":method,"path":PREFIX+path}
    if method=="POST":req.update(body=body,key=key or str(uuid.uuid4()))
    r=subprocess.run([HELPER],input=json.dumps(req),text=True,capture_output=True,timeout=25)
    require(r.returncode==0,"MAINTENANCE_SCOPE_CONFLICT" if r.stderr.strip()=="MAINTENANCE_SCOPE_CONFLICT" else "NATIVE_ADMIN_REQUEST_FAILED")
    return json.loads(r.stdout)
def inspect(template,target=CONTAINER):return run("docker","inspect","--format",template,target)
def image_id(image):return run("docker","image","inspect","--format","{{.Id}}",image)
def image_revision(image):return run("docker","image","inspect","--format",'{{ index .Config.Labels "org.opencontainers.image.revision" }}',image)
def ready():
    with urllib.request.urlopen("http://127.0.0.1:18092/healthz",timeout=3) as r:h=json.load(r)
    with urllib.request.urlopen("http://127.0.0.1:18092/readyz",timeout=3) as r:v=json.load(r)
    return h.get("status")=="ok" and v.get("status")=="ready" and v.get("schema_version")==4 and v.get("maintenance_protocol")==2
def mounts():return sorted(inspect('{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}|{{.Destination}}|{{.RW}}{{println}}{{end}}').splitlines())
def others():return sorted(line for line in run("docker","ps","-a","--format","{{.Names}} {{.ID}}").splitlines() if line.split()[0]!=CONTAINER)
def set_image(image):
    p=BASE/".env";raw=p.read_text(encoding="utf-8")
    matches=list(re.finditer(r"(?m)^WORKFLOW_COORDINATOR_IMAGE=.*$",raw))
    require(len(matches)==1,"NATIVE_DEPLOYMENT_ENV_INVALID")
    m=matches[0];atomic(p,(raw[:m.start()]+"WORKFLOW_COORDINATOR_IMAGE="+image+raw[m.end():]).encode())
def compose(*args,inherit_lock=False):
    files=["-f",str(BASE/"compose.yml")]
    overlay=BASE/"compose.publisher.yml"
    if overlay.exists():
        require(overlay.is_file() and not overlay.is_symlink(),"PUBLISHER_COMPOSE_OVERLAY_INVALID")
        require((BASE/".publisher-activation-receipt.json").is_file() or (BASE/".publisher-deployment-last-receipt.json").is_file(),"PUBLISHER_FIRST_ACTIVATION_REQUIRED")
        files+=["-f",str(overlay)]
    elif (BASE/".publisher-deployment-last-receipt.json").exists() or (BASE/".publisher-activation-receipt.json").exists():
        raise RuntimeError("PUBLISHER_COMPOSE_OVERLAY_MISSING")
    # A projection compose child retains the same flock if its parent exits.
    # The next recovery process must not run while this mutation is in flight.
    if inherit_lock:assert_host_lock()
    execute("docker","compose","--project-name",PROJECT,"--env-file",str(BASE/".env"),*files,*args,timeout=300,**({"pass_fds":(9,)} if inherit_lock else {}))
def assert_host_lock():
    import fcntl
    lock=pathlib.Path("/run/lock/codepilot-coordinator-production-deploy.lock")
    actual=os.fstat(9);expected=lock.stat()
    require((actual.st_dev,actual.st_ino)==(expected.st_dev,expected.st_ino),"NATIVE_DEPLOYMENT_LOCK_REQUIRED")
    fcntl.flock(9,fcntl.LOCK_EX|fcntl.LOCK_NB)
def main(activation=None,argv=None,*,projection=None,configuration=None):
    # Configuration adapters are available only to owner-local callers holding the host lock.
    require(sum(x is not None for x in (activation,projection,configuration))<=1,"ACTIVATION_CONFLICT")
    projected=projection is not None
    if projected:activation=projection
    if configuration is not None:activation=configuration
    assert_host_lock()
    args=sys.argv[1:] if argv is None else argv
    require(len(args)==4,"NATIVE_DEPLOYMENT_ARGUMENTS_INVALID")
    commit,image,previous,configured=args
    require(SHA.fullmatch(commit) and IMAGE.fullmatch(image) and IMAGE.fullmatch(previous) and configured==previous,"NATIVE_DEPLOYMENT_ARGUMENTS_INVALID")
    require(ready(),"COORDINATOR_V2_CUTOVER_REQUIRED")
    require(not STATE.exists(),"NATIVE_DEPLOYMENT_RECOVERY_REQUIRED")
    require(not (BASE/".publisher-deployment-state").exists(),"PUBLISHER_DEPLOYMENT_RECOVERY_REQUIRED")
    require(not (BASE/".publisher-activation-state").exists(),"PUBLISHER_FIRST_ACTIVATION_RECOVERY_REQUIRED")
    old=image_id(previous);target=image_id(image)
    require(DIGEST.fullmatch(old) and DIGEST.fullmatch(target) and inspect("{{.Image}}")==old and image_revision(image)==commit,"NATIVE_DEPLOYMENT_TARGET_UNVERIFIED")
    status=api("GET","/status")
    require(status.get("maintenance_protocol")==2 and status["global"]["admission"]=="OPEN","NATIVE_DEPLOYMENT_SCOPE_UNAVAILABLE")
    if activation is not None:
        activation.preflight(previous,image)
    if projected:
        require(old==target and previous==image,"PROJECTION_SAME_IMAGE_REQUIRED")
        projection_intent=activation.evidence()
        require(projection_intent.get("kind")=="PROJECTION_CONFIG_CUTOVER","PROJECTION_INTENT_REQUIRED")
        require(DIGEST.fullmatch(projection_intent.get("publisher_image_id","")),"PROJECTION_PUBLISHER_IMAGE_REQUIRED")
        from projection_cutover_evidence import HEX, verify_readback
        planned=projection_intent.get("plan",{})
        material=planned.get("material_id","")
        canary_start=(planned.get("previous_mode")=="OFF" and planned.get("target_mode")=="CANARY" and planned.get("previous_material")=="" and planned.get("target_material")==material)
        canary_promote=(planned.get("previous_mode")=="CANARY" and planned.get("target_mode")=="ON" and planned.get("previous_material")==material and planned.get("target_material")=="")
        canary_cancel=(planned.get("previous_mode")=="CANARY" and planned.get("target_mode")=="OFF" and planned.get("previous_material")==material and planned.get("target_material")=="")
        require((canary_start or canary_promote or canary_cancel) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}",material) and planned.get("rollback") is False,"PROJECTION_TRANSITION_INTENT_REQUIRED")
        acceptance=projection_intent.get("promotion_acceptance")
        if canary_promote:
            require(isinstance(acceptance,dict) and set(acceptance)=={"publication_id","material_id","acceptance_sha256","publication_generation","manifest_hash"} and
                    acceptance.get("material_id")==material and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,159}",acceptance.get("publication_id","")) and
                    HEX.fullmatch(acceptance.get("acceptance_sha256","")) and HEX.fullmatch(acceptance.get("manifest_hash","")) and
                    isinstance(acceptance.get("publication_generation"),int) and acceptance["publication_generation"]>0,
                    "PROJECTION_CANARY_ACCEPTANCE_REQUIRED")
        else:
            require(acceptance is None,"PROJECTION_CANARY_ACCEPTANCE_UNEXPECTED")
        require(all(isinstance(planned.get(k),str) and HEX.fullmatch(planned[k]) for k in ("previous_sha256","target_sha256")) and planned["previous_sha256"]!=planned["target_sha256"],"PROJECTION_CONFIG_HASH_REQUIRED")
    if old==target and activation is None:
        require(ready() and image_revision(previous)==commit,"NATIVE_DEPLOYMENT_TARGET_UNVERIFIED")
        print("Coordinator already runs the verified V4 image.");return
    before_mounts,before_others=mounts(),others()
    data={"scope":{"type":"GLOBAL","id":"GLOBAL"},"operation_kind":"DEPLOY","reason_code":"PROJECTION_CONFIG_CUTOVER" if projected else "COORDINATOR_CONFIG_ACTIVATION" if configuration is not None else "PUBLISHER_FIRST_ACTIVATION" if activation is not None else "COORDINATOR_RELEASE","deployment_id":str(uuid.uuid4()),"target_revision":target,"previous_revision":old}
    if projected:
        commitment={"previous_sha256":planned["previous_sha256"],"target_sha256":planned["target_sha256"],"material_id":planned["material_id"],"publisher_image_id":projection_intent["publisher_image_id"],"previous_mode":planned["previous_mode"],"target_mode":planned["target_mode"]}
        if projection_intent.get("promotion_acceptance"):
            commitment.update(publication_id=projection_intent["promotion_acceptance"]["publication_id"],acceptance_sha256=projection_intent["promotion_acceptance"]["acceptance_sha256"])
        data["reason"]=json.dumps(commitment,separators=(",",":"))
        require(len(data["reason"]) <= 500, "PROJECTION_MAINTENANCE_REASON_TOO_LARGE")
    journal={"schema_version":2,"target_commit":commit,"target_image":image,"previous_image":previous,"input":data,"session":None,"pending_request":None}
    if activation is not None:journal["activation"]=projection_intent if projected else activation.evidence()
    s=None;stop=threading.Event();thread=None;last_heartbeat=0;heartbeat_error=[]
    def record(state,**extra):
        journal.update(state=state,session=s,updated_at_ms=now(),**extra);write_json(STATE,journal)
    def check_session(v):
        require(v.get("deployment_id")==data["deployment_id"] and v.get("scope_type")=="GLOBAL" and v.get("scope_id")=="GLOBAL" and v.get("target_revision")==target and v.get("previous_revision")==old and v.get("owner_type")=="ADMIN","NATIVE_DEPLOYMENT_SESSION_MISMATCH")
        return v
    def transition(action,evidence=None):
        nonlocal s,last_heartbeat
        key=str(uuid.uuid4());body={"generation":s["generation"],"expected_state_version":s["state_version"],"action":action}
        if evidence is not None:body["evidence"]=evidence
        record("TRANSITION_REQUESTED",pending_request={"key":key,"body":body})
        s=check_session(api("POST","/sessions/"+s["session_id"]+"/transition",body,key))
        last_heartbeat=now();record(s["state"],pending_request=None)
    def heartbeat():
        nonlocal last_heartbeat
        r=api("POST","/sessions/"+s["session_id"]+"/heartbeat",{"generation":s["generation"],"expected_state_version":s["state_version"]})
        require(r["session_id"]==s["session_id"] and r["generation"]==s["generation"] and r["state_version"]==s["state_version"],"NATIVE_DEPLOYMENT_OWNERSHIP_LOST");last_heartbeat=now()
    def pulse():
        while not stop.wait(15):
            try:heartbeat()
            except Exception:
                if now()-last_heartbeat>=90_000:heartbeat_error.append("NATIVE_DEPLOYMENT_HEARTBEAT_LOST");return
    def receipt(phase):
        observed=inspect("{{.Image}}")
        require(observed==(old if phase=="INTENT" else target),"NATIVE_DEPLOYMENT_TARGET_UNVERIFIED")
        e={"kind":"NATIVE_RECEIPT","phase":phase,"receipt_id":str(uuid.uuid4()),"session_id":s["session_id"],"generation":s["generation"],"deployment_id":s["deployment_id"],"scope_type":"GLOBAL","scope_id":"GLOBAL","target_revision":target,"observed_revision":observed,"observed_at_ms":now(),"lock_held":True}
        if projected and phase=="INTENT":
            e["projection_config"]=projection.intent_proof()
        if phase=="VERIFIED":
            check=api("GET","/status")
            require(ready() and inspect('{{ index .Config.Labels "org.opencontainers.image.revision" }}')==commit and check["global"]["active_session"]["session_id"]==s["session_id"],"NATIVE_DEPLOYMENT_TARGET_UNVERIFIED")
            if activation is None:require(mounts()==before_mounts and others()==before_others,"NATIVE_DEPLOYMENT_TARGET_UNVERIFIED")
            else:activation.verify(before_mounts,before_others)
            if projected:
                observation=projection.readback(s)
                require(observation.get("coordinator_before_image")==old and observation.get("publisher_before_image")==projection_intent["publisher_image_id"],"PROJECTION_IMAGE_BINDING_MISMATCH")
                proof=verify_readback(planned,s,observation,phase="TARGET")
                # Persist evidence before any central completion transition.
                record(s["state"],projection_readback=proof)
                e["projection_config"]={"config_sha256":proof["config_sha256"],"mode":proof["mode"],"material_id":proof["material_id"],"publisher_image_id":projection_intent["publisher_image_id"]}
            e.update(health_ready=True,protocol=2,round_trip=True,mounts_verified=True,unrelated_services_verified=True)
        return e
    try:
        key=str(uuid.uuid4());record("BEGIN_REQUESTED",pending_request={"key":key,"body":data})
        s=check_session(api("POST","/sessions",data,key));last_heartbeat=now();record(s["state"],pending_request=None)
        while True:
            require(now()<s["deadline_at_ms"],"NATIVE_DEPLOYMENT_DRAIN_TIMEOUT")
            v=api("GET","/status");active=v["global"]["active_session"]
            require(active["session_id"]==s["session_id"] and active["generation"]==s["generation"] and active["state_version"]==s["state_version"],"NATIVE_DEPLOYMENT_OWNERSHIP_LOST")
            c=v["central_leases"]
            if c["drained"] and c["live_count"]==0 and c["unresolved_publisher"]==0:break
            if now()-last_heartbeat>=30_000:heartbeat()
            time.sleep(5)
        transition("observe-drain");transition("begin-deploy",receipt("INTENT"))
        thread=threading.Thread(target=pulse,daemon=True);thread.start()
        atomic(BASE/"rollback-image.txt",(previous+"\n").encode())
        execute("python3","/usr/local/libexec/codepilot-coordinator-incremental-backup.py","--root","/opt/migration/backups/workflow-coordinator-production/incremental-v1","--container",CONTAINER)
        require(not heartbeat_error and now()-last_heartbeat<90_000,"NATIVE_DEPLOYMENT_HEARTBEAT_LOST")
        v=api("GET","/status");a=v["global"]["active_session"]
        require(a["session_id"]==s["session_id"] and a["generation"]==s["generation"] and a["state"]=="DEPLOYING" and v["central_leases"]["drained"],"NATIVE_DEPLOYMENT_OWNERSHIP_LOST")
        if projected:
            projection.backup_completed()
            record(s["state"],projection_data_backup_verified=True)
        if activation is None:
            set_image(image);compose("up","-d","--no-deps","--no-build","--pull","never","--force-recreate",SERVICE)
        else:
            activation.assert_prepared()
            if configuration is not None:require(old==target and previous==image,"CONFIGURATION_SAME_IMAGE_REQUIRED")
            if not projected and configuration is None:set_image(image)
            activation.install()
        while True:
            require(now()<s["deadline_at_ms"] and not heartbeat_error and now()-last_heartbeat<120_000,"NATIVE_DEPLOYMENT_HEARTBEAT_LOST")
            try:
                if ready() and (activation is None or activation.ready()):break
            except Exception:pass
            time.sleep(2)
        if activation is not None:activation.verify_category()
        stop.set();thread.join();thread=None
        require(not heartbeat_error,"NATIVE_DEPLOYMENT_HEARTBEAT_LOST");heartbeat()
        transition("verify-deploy",receipt("VERIFIED"));transition("complete")
        require(s["state"]=="COMPLETED","NATIVE_DEPLOYMENT_COMPLETION_UNVERIFIED")
        if activation is not None:activation.complete(s)
        os.replace(STATE,LAST)
        print("Verified V4 Coordinator deployment and released owned maintenance session.")
    except Exception as error:
        stop.set()
        if thread is not None:thread.join()
        code=str(error) if re.fullmatch(r"[A-Z0-9_]{1,100}",str(error)) else "NATIVE_DEPLOYMENT_FAILED"
        if s is None and code=="MAINTENANCE_SCOPE_CONFLICT":
            record("NOT_STARTED",error_code=code,pending_request=None);os.replace(STATE,LAST)
        else:
            if s is not None and journal.get("pending_request") is None and s["state"] not in ("COMPLETED","ROLLED_BACK","CANCELLED","RECOVERY_REQUIRED"):
                try:transition("request-recovery")
                except Exception:pass
            record("RECOVERY_REQUIRED",error_code=code)
        raise
if __name__=="__main__":
    try:main()
    except Exception as e:
        print(str(e) if re.fullmatch(r"[A-Z0-9_]{1,100}",str(e)) else "NATIVE_DEPLOYMENT_FAILED",file=sys.stderr)
        sys.exit(1)
