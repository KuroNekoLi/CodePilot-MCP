#!/usr/bin/env python3
"""Owner-local, read-only configuration validation. Never print configuration values."""
import json, pathlib, re, stat, subprocess, sys
BASE=pathlib.Path("/opt/migration/apps/workflow-coordinator-production")
COORD="workflow-coordinator-production"
PUB="firebase-publisher"
SHARED="coordinator_publisher_token"
ACCOUNT="firebase_service_account"
def require(ok,code):
    if not ok: raise RuntimeError(code)
def refs(service):
    return {v if isinstance(v,str) else v["source"]:v if isinstance(v,str) else v.get("target",v["source"]) for v in service.get("secrets",[])}
def validate(config):
    services=config.get("services",{})
    require(COORD in services and PUB in services,"ACTIVATION_SERVICE_MISSING")
    c,p=services[COORD],services[PUB]
    require(not c.get("build") and not p.get("build"),"ACTIVATION_PREBUILT_IMAGES_REQUIRED")
    require(re.fullmatch(r"ghcr[.]io/kuronekoli/codepilot-publisher@sha256:[a-f0-9]{64}",p.get("image","")),"ACTIVATION_PUBLISHER_IMAGE_INVALID")
    require(p.get("container_name")=="migration-firebase-publisher" and not p.get("ports") and not p.get("privileged") and p.get("read_only") is True,"ACTIVATION_PUBLISHER_ISOLATION_INVALID")
    # Publisher must join one existing Coordinator network, never the unrelated
    # shared migration bridge when production uses its project default bridge.
    cn=set(c.get("networks") or {})
    pn=set(p.get("networks") or {})
    require(len(pn)==1 and pn<=cn and pn<= {"migration","default"} and not p.get("network_mode"),"ACTIVATION_INTERNAL_NETWORK_MISSING")
    key=next(iter(pn))
    network=config.get("networks",{}).get(key,{})
    expected=COORD+"_default" if key=="default" else "migration"
    require(network.get("name")==expected and (key!="default" or not network.get("external")),"ACTIVATION_INTERNAL_NETWORK_IDENTITY_INVALID")
    ce,pe=c.get("environment",{}),p.get("environment",{})
    for name in ("PROJECT","BUCKET","OWNER_UID"):
        require(bool(pe.get("PUBLISHER_FIREBASE_"+name)) and ce.get("COORDINATOR_PUBLISHER_"+name)==pe.get("PUBLISHER_FIREBASE_"+name),"ACTIVATION_FIREBASE_TARGET_MISMATCH")
    require(str(pe.get("PUBLISHER_ELP_SYNC_PROTOCOL"))=="3","ACTIVATION_SYNC_V3_REQUIRED")
    require(ce.get("WORKFLOW_FIREBASE_PUBLISHER_URL","").rstrip("/")=="http://firebase-publisher:8091","ACTIVATION_PUBLISHER_URL_INVALID")
    require(pe.get("WORKFLOW_COORDINATOR_URL","").rstrip("/")=="http://workflow-coordinator-production:8090","ACTIVATION_COORDINATOR_URL_INVALID")
    for env in (ce,pe):
        require(not env.get("WORKFLOW_COORDINATOR_PUBLISHER_TOKEN") and env.get("WORKFLOW_COORDINATOR_PUBLISHER_TOKEN_FILE")=="/run/secrets/"+SHARED,"ACTIVATION_SHARED_MOUNT_INVALID")
    require(pe.get("PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE")=="/run/secrets/"+ACCOUNT,"ACTIVATION_ACCOUNT_MOUNT_INVALID")
    require(not any(value and "FIREBASE" in key.upper() and ("SERVICE_ACCOUNT" in key.upper() or "CREDENTIAL" in key.upper()) for key,value in ce.items()),"ACTIVATION_COORDINATOR_LEGACY_CREDENTIAL")
    cs,ps=refs(c),refs(p)
    require(cs.get(SHARED) in (SHARED,"/run/secrets/"+SHARED) and ACCOUNT not in cs,"ACTIVATION_COORDINATOR_SECRET_SCOPE")
    require(ps.get(SHARED) in (SHARED,"/run/secrets/"+SHARED) and ps.get(ACCOUNT) in (ACCOUNT,"/run/secrets/"+ACCOUNT),"ACTIVATION_PUBLISHER_SECRET_SCOPE")
    secrets=config.get("secrets",{})
    paths={}
    for name in (SHARED,ACCOUNT):
        value=secrets.get(name,{})
        require(isinstance(value.get("file"),str) and not value.get("external"),"ACTIVATION_OWNER_LOCAL_FILE_REQUIRED")
        path=pathlib.Path(value["file"])
        require(path.is_absolute(),"ACTIVATION_ABSOLUTE_FILE_REQUIRED")
        paths[name]=path
    require(paths[SHARED]!=paths[ACCOUNT],"ACTIVATION_DISTINCT_FILES_REQUIRED")
    for service in (c,p):
        require(not any("docker.sock" in str(v) for v in service.get("volumes",[])),"ACTIVATION_DOCKER_SOCKET_FORBIDDEN")
    for v in c.get("volumes",[]):
        source=v.get("source") if isinstance(v,dict) else v.split(":",1)[0]
        destination=v.get("target") if isinstance(v,dict) else (v.split(":")+[""])[1]
        require(source!=str(paths[ACCOUNT]) and destination!="/run/secrets/firebase-publisher.json","ACTIVATION_COORDINATOR_LEGACY_CREDENTIAL")
    return paths
def check_files(paths):
    for p in paths.values():
        info=p.lstat()
        require(stat.S_ISREG(info.st_mode),"ACTIVATION_FILE_INVALID")
        # Compose file-backed secrets are bind mounts; these images use node UID 1000.
        require(info.st_uid==1000 and bool(info.st_mode&stat.S_IRUSR) and not info.st_mode&0o077,"ACTIVATION_FILE_NOT_PRIVATE_NODE_READABLE")
        parent=p.parent.lstat()
        require(stat.S_ISDIR(parent.st_mode) and parent.st_uid==0 and not parent.st_mode&0o077,"ACTIVATION_FILE_PARENT_NOT_PRIVATE")
def main():
    require(len(sys.argv)==1,"ACTIVATION_ARGUMENTS_INVALID")
    require((BASE/"compose.publisher.yml").is_file(),"ACTIVATION_OVERLAY_NOT_PROVISIONED")
    require(not any((BASE/name).exists() for name in (".deployment-state",".publisher-deployment-state",".publisher-activation-state")),"ACTIVATION_RECOVERY_REQUIRED")
    cmd=["docker","compose","--project-name",COORD,"--env-file",str(BASE/".env"),"-f",str(BASE/"compose.yml"),"-f",str(BASE/"compose.publisher.yml"),"config","--format","json"]
    result=subprocess.run(cmd,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,timeout=30)
    require(result.returncode==0,"ACTIVATION_COMPOSE_CONFIG_INVALID")
    check_files(validate(json.loads(result.stdout)))
    print(json.dumps({"schema_version":1,"service":PUB,"result":"CONFIG_READY","production_deployed":False}))
if __name__=="__main__":
    try: main()
    except Exception as exc:
        code=str(exc)
        print(code if re.fullmatch(r"[A-Z0-9_]{1,100}",code) else "ACTIVATION_PREFLIGHT_FAILED",file=sys.stderr)
        sys.exit(1)
