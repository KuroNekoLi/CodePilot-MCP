#!/usr/bin/env python3
"""Owner-installed Publisher-only cutover using Maintenance V2 PUBLISHER scope."""
import fcntl, json, os, pathlib, re, subprocess, sys, tempfile, threading, time, urllib.request, uuid

BASE=pathlib.Path('/opt/migration/apps/workflow-coordinator-production')
CONTAINER='migration-firebase-publisher'
PROJECT='workflow-coordinator-production'
SERVICE='firebase-publisher'
OVERLAY=BASE/'compose.publisher.yml'
ENV=BASE/'.env'
STATE=BASE/'.publisher-deployment-state'
LAST=BASE/'.publisher-deployment-last-receipt.json'
HELPER='/usr/local/sbin/codepilot-coordinator-maintenance-v2'
LOCK=pathlib.Path('/run/lock/codepilot-coordinator-production-deploy.lock')
PREFIX='/api/v2/maintenance'
IMAGE=re.compile(r'ghcr\.io/kuronekoli/codepilot-publisher@sha256:[a-f0-9]{64}\Z')
SHA=re.compile(r'[a-f0-9]{40}\Z')
FP=re.compile(r'[a-f0-9]{64}\Z')

def require(ok,code):
    if not ok: raise RuntimeError(code)
def now(): return int(time.time()*1000)
def run(*args,timeout=60): return subprocess.check_output(args,text=True,stderr=subprocess.DEVNULL,timeout=timeout).strip()
def execute(*args,timeout=1800): subprocess.run(args,check=True,timeout=timeout)
def pull_image(image):
    delays=(2,5,)
    for attempt in range(3):
        started=time.monotonic()
        try:
            p=subprocess.run(['docker','pull',image],text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=1200)
            if p.stdout: print(p.stdout,end='' if p.stdout.endswith('\n') else '\n',flush=True)
            if p.returncode==0:
                print(json.dumps({'event':'publisher_pull_complete','attempt':attempt+1,'duration_ms':int((time.monotonic()-started)*1000)}),flush=True)
                return
            message=p.stdout.lower()
            if any(x in message for x in ('unauthorized','authentication required','denied: requested access')):
                raise RuntimeError('REGISTRY_AUTH_FAILED')
            if any(x in message for x in ('manifest unknown','not found','name unknown')):
                raise RuntimeError('IMAGE_NOT_FOUND')
            transient=any(x in message for x in ('i/o timeout','connection reset','temporary failure','tls handshake timeout','unexpected eof','net/http: request canceled'))
            if not transient: raise RuntimeError('REGISTRY_PULL_FAILED')
            failure='PULL_NETWORK_TIMEOUT'
        except subprocess.TimeoutExpired:
            failure='PULL_TIMEOUT'
        if attempt==2: raise RuntimeError(failure)
        wait=delays[attempt]
        print(json.dumps({'event':'publisher_pull_retry','attempt':attempt+1,'classification':failure,'backoff_seconds':wait}),flush=True)
        time.sleep(wait)
def atomic(path,data):
    fd,name=tempfile.mkstemp(prefix=path.name+'.',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as out: out.write(data);out.flush();os.fsync(out.fileno())
        if path.exists():
            st=path.stat();os.chown(name,st.st_uid,st.st_gid);os.chmod(name,st.st_mode&0o777)
        os.replace(name,path);d=os.open(path.parent,os.O_DIRECTORY)
        try: os.fsync(d)
        finally: os.close(d)
    finally:
        if os.path.exists(name): os.unlink(name)
def write_json(path,value): atomic(path,(json.dumps(value,indent=2)+'\n').encode())
def api(method,path,body=None,key=None):
    request={'method':method,'path':PREFIX+path}
    if method=='POST': request.update(body=body,key=key or str(uuid.uuid4()))
    p=subprocess.run([HELPER],input=json.dumps(request),text=True,capture_output=True,timeout=25)
    require(p.returncode==0,'MAINTENANCE_SCOPE_CONFLICT' if p.stderr.strip()=='MAINTENANCE_SCOPE_CONFLICT' else 'MAINTENANCE_ADMIN_REQUEST_FAILED')
    return json.loads(p.stdout)
def compose(*args): execute('docker','compose','--project-name',PROJECT,'--env-file',str(ENV),'-f',str(BASE/'compose.yml'),'-f',str(OVERLAY),*args,timeout=300)
def inspect(fmt,target=CONTAINER): return run('docker','inspect','--format',fmt,target)
def alias(image,revision): return f"codepilot/firebase-publisher:production-{revision}-{image.rsplit(':',1)[1]}"
def image_id(image): return run('docker','image','inspect','--format','{{.Id}}',image)
def image_label(image,key): return run('docker','image','inspect','--format',f'{{{{ index .Config.Labels "{key}" }}}}',image)
def configured():
    return run('docker','compose','--project-name',PROJECT,'--env-file',str(ENV),'-f',str(BASE/'compose.yml'),'-f',str(OVERLAY),'config','--format','json')
def set_env(image):
    raw=ENV.read_text(encoding='utf-8');matches=list(re.finditer(r'(?m)^FIREBASE_PUBLISHER_IMAGE=.*$',raw))
    require(len(matches)==1,'PUBLISHER_PRODUCTION_ENV_INVALID')
    m=matches[0];atomic(ENV,(raw[:m.start()]+'FIREBASE_PUBLISHER_IMAGE='+image+raw[m.end():]).encode())
def ready():
    try:
        health=inspect('{{.State.Health.Status}}')
        with urllib.request.urlopen('http://127.0.0.1:18092/readyz',timeout=4) as r: c=json.load(r)
        return health=='healthy' and c.get('status')=='ready' and c.get('schema_version')==4 and c.get('maintenance_protocol')==2
    except Exception: return False
def receipt(s,phase,observed,health=False):
    return {'kind':'NATIVE_RECEIPT','phase':phase,'receipt_id':str(uuid.uuid4()),'session_id':s['session_id'],'generation':s['generation'],'deployment_id':s['deployment_id'],'scope_type':'PUBLISHER','scope_id':'PUBLISHER','target_revision':s['target_revision'],'observed_revision':observed,'observed_at_ms':now(),'lock_held':True,**({'health_ready':True,'protocol':2,'round_trip':True} if health else {})}
def status(): return api('GET','/status')
def main():
    require(len(sys.argv)==5,'PUBLISHER_DEPLOY_ARGUMENTS_INVALID')
    commit,image,revision,fingerprint=sys.argv[1:]
    require(SHA.fullmatch(commit) and IMAGE.fullmatch(image) and SHA.fullmatch(revision) and FP.fullmatch(fingerprint),'PUBLISHER_DEPLOY_ARGUMENTS_INVALID')
    # A fingerprint hit may reuse an older source revision; verify the immutable image metadata below.
    target_digest=image.rsplit('@',1)[1]
    require(BASE.is_dir() and OVERLAY.is_file() and ENV.is_file(),'PUBLISHER_FIRST_INITIALIZATION_REQUIRED')
    require(not STATE.exists(),'PUBLISHER_DEPLOYMENT_RECOVERY_REQUIRED')
    lock_path=LOCK;lock_path.parent.mkdir(parents=True,exist_ok=True)
    with lock_path.open('a') as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise RuntimeError('PUBLISHER_DEPLOYMENT_ALREADY_RUNNING')
        require(OVERLAY.read_bytes() and SERVICE in json.loads(configured())['services'],'PUBLISHER_COMPOSE_OVERLAY_INVALID')
        require(not (BASE/'.deployment-state').exists(),'COORDINATOR_DEPLOYMENT_RECOVERY_REQUIRED')
        require(not (BASE/'.publisher-activation-state').exists(),'PUBLISHER_FIRST_ACTIVATION_RECOVERY_REQUIRED')
        require((BASE/'.publisher-activation-receipt.json').is_file() or LAST.is_file(),'PUBLISHER_FIRST_ACTIVATION_REQUIRED')
        current_config=json.loads(configured())['services'][SERVICE]['image']
        initial=status();require(initial.get('maintenance_protocol')==2 and initial['global']['admission']=='OPEN' and initial['publisher']['admission']=='OPEN','PUBLISHER_MAINTENANCE_UNAVAILABLE')
        require(initial['publisher']['leases']['unresolved_publisher']==0,'PUBLISHER_RECONCILIATION_REQUIRED')
        current_digest=inspect('{{.Image}}')
        old_ref=inspect('{{.Config.Image}}')
        require(IMAGE.fullmatch(old_ref) and current_config==old_ref,'PUBLISHER_CURRENT_IMAGE_INVALID')
        old_digest=old_ref.rsplit('@',1)[1]
        old_revision=image_label(old_ref,'org.opencontainers.image.revision')
        old_fingerprint=image_label(old_ref,'io.codepilot.publisher.build-fingerprint')
        if old_digest==target_digest:
            require(image_label(old_ref,'org.opencontainers.image.revision')==revision and image_label(old_ref,'io.codepilot.publisher.build-fingerprint')==fingerprint,'PUBLISHER_SAME_DIGEST_METADATA_MISMATCH')
            require(image_id(old_ref)==current_digest and ready(),'PUBLISHER_SAME_DIGEST_NOT_READY')
            result={'schema_version':1,'service':'firebase-publisher','result':'NOOP','commit':commit,'image':image,'image_digest':target_digest,'image_revision':revision,'fingerprint':fingerprint,'maintenance_scope':None,'health':'PASS','readiness':'PASS','coordinator_unchanged':True,'deployed_at_ms':now()}
            # Keep the last actual cutover receipt and its rollback target intact.
            print(json.dumps(result,separators=(',',':')));return
        require(old_revision and old_fingerprint and image_id(old_ref)==current_digest,'PUBLISHER_PREVIOUS_IMAGE_UNVERIFIED')
        stat=os.statvfs(BASE);free=stat.f_bavail*stat.f_frsize
        require(free>1024*1024*1024,'PUBLISHER_DISK_PREFLIGHT_FAILED')
        # The potentially slow registry transfer is complete before any maintenance admission changes.
        print('Pre-pulling Publisher by immutable digest; no Maintenance V2 session is held.')
        pull_image(image)
        require(run('docker','image','inspect','--format','{{index .RepoDigests 0}}',image).endswith(target_digest),'PUBLISHER_DIGEST_VERIFICATION_FAILED')
        require(image_label(image,'org.opencontainers.image.revision')==revision and image_label(image,'io.codepilot.publisher.build-fingerprint')==fingerprint,'PUBLISHER_IMAGE_METADATA_MISMATCH')
        target_ref=alias(image,revision);execute('docker','tag',image,target_ref)
        if STATE.exists(): raise RuntimeError('PUBLISHER_DEPLOYMENT_RECOVERY_REQUIRED')
        old_container=inspect('{{.Id}}');old_started=inspect('{{.State.StartedAt}}');old_restarts=inspect('{{.RestartCount}}')
        before_others=sorted(x for x in run('docker','ps','-a','--format','{{.Names}} {{.ID}}').splitlines() if not x.startswith(CONTAINER+' '))
        target_id=image_id(target_ref)
        data={'scope':{'type':'PUBLISHER','id':'PUBLISHER'},'operation_kind':'DEPLOY','reason_code':'PUBLISHER_RELEASE','deployment_id':str(uuid.uuid4()),'target_revision':target_digest,'previous_revision':old_digest}
        journal={'schema_version':1,'service':'firebase-publisher','commit':commit,'target_image':image,'previous_image':old_ref,'target_id':target_id,'previous_id':current_digest,'session':None,'pending_request':None,'started_at_ms':now()}
        s=None; stop=threading.Event(); thread=None; last_heartbeat=0; heartbeat_errors=[]
        def check_session(v):
            require(v.get('deployment_id')==data['deployment_id'] and v.get('scope_type')=='PUBLISHER' and v.get('scope_id')=='PUBLISHER' and v.get('target_revision')==target_digest and v.get('previous_revision')==old_digest and v.get('owner_type')=='ADMIN','PUBLISHER_SESSION_MISMATCH')
            return v
        def save(state,**extra): journal.update(state=state,session=s,pending_request=journal.get('pending_request'),updated_at_ms=now(),**extra);write_json(STATE,journal)
        def post(path,body,key): return api('POST',path,body,key)
        def transition(action,evidence=None):
            nonlocal s,last_heartbeat
            key=str(uuid.uuid4());body={'generation':s['generation'],'expected_state_version':s['state_version'],'action':action}
            if evidence: body['evidence']=evidence
            journal['pending_request']={'action':action,'key':key,'body':body};save('TRANSITION_REQUESTED')
            s=check_session(post('/sessions/'+s['session_id']+'/transition',body,key));last_heartbeat=now();journal['pending_request']=None;save(s['state'])
        def heartbeat():
            nonlocal last_heartbeat
            v=post('/sessions/'+s['session_id']+'/heartbeat',{'generation':s['generation'],'expected_state_version':s['state_version']},str(uuid.uuid4()))
            require(v['session_id']==s['session_id'] and v['generation']==s['generation'] and v['state_version']==s['state_version'],'PUBLISHER_MAINTENANCE_OWNERSHIP_LOST');last_heartbeat=now()
        def pulse():
            while not stop.wait(15):
                try: heartbeat()
                except Exception:
                    if now()-last_heartbeat>=90000: heartbeat_errors.append('PUBLISHER_HEARTBEAT_LOST');return
        key=str(uuid.uuid4());input={**data,'scope':data['scope']};journal['pending_request']={'action':'begin','key':key,'body':input};save('BEGIN_REQUESTED')
        try:
            s=check_session(post('/sessions',input,key));last_heartbeat=now();journal['pending_request']=None;save(s['state'])
            while True:
                require(now()<s['deadline_at_ms'],'PUBLISHER_DRAIN_TIMEOUT')
                st=status();active=st['publisher']['active_session'];leases=st['publisher']['leases']
                require(active['session_id']==s['session_id'] and active['generation']==s['generation'] and active['state_version']==s['state_version'],'PUBLISHER_MAINTENANCE_OWNERSHIP_LOST')
                if leases['drained'] and leases['live_count']==0 and leases['unresolved_publisher']==0: break
                if now()-last_heartbeat>25000: heartbeat()
                time.sleep(3)
            transition('observe-drain');transition('begin-deploy',receipt(s,'INTENT',old_digest))
            thread=threading.Thread(target=pulse,daemon=True);thread.start()
            check=status();active=check['publisher']['active_session']
            require(active['session_id']==s['session_id'] and active['generation']==s['generation'] and active['state_version']==s['state_version'] and active['state']=='DEPLOYING' and check['publisher']['leases']['drained'],'PUBLISHER_MAINTENANCE_OWNERSHIP_LOST')
            set_env(image);compose('up','-d','--no-deps','--no-build','--pull','never','--force-recreate',SERVICE)
            deadline=min(s['deadline_at_ms'],now()+240000)
            while now()<deadline:
                require(not heartbeat_errors and now()-last_heartbeat<120000,'PUBLISHER_HEARTBEAT_LOST')
                if ready(): break
                time.sleep(2)
            stop.set();thread.join();thread=None
            require(not heartbeat_errors,'PUBLISHER_HEARTBEAT_LOST');heartbeat()
            require(ready(),'PUBLISHER_HEALTH_CHECK_FAILED')
            require(inspect('{{.Id}}')!=old_container and inspect('{{.Image}}')==target_id,'PUBLISHER_CUTOVER_NOT_OBSERVED')
            after_others=sorted(x for x in run('docker','ps','-a','--format','{{.Names}} {{.ID}}').splitlines() if not x.startswith(CONTAINER+' '))
            require(after_others==before_others,'PUBLISHER_UNRELATED_CONTAINER_CHANGED')
            final=status();active=final['publisher']['active_session']
            require(final['global']['admission']=='OPEN' and active['session_id']==s['session_id'] and final['publisher']['leases']['drained'],'PUBLISHER_MAINTENANCE_READBACK_FAILED')
            transition('verify-deploy',receipt(s,'VERIFIED',target_digest,True));transition('complete')
            require(s['state']=='COMPLETED','PUBLISHER_DEPLOYMENT_RECEIPT_INVALID')
            result={'schema_version':1,'service':'firebase-publisher','result':'DEPLOYED','commit':commit,'image':image,'image_digest':target_digest,'image_revision':revision,'fingerprint':fingerprint,'previous_image':old_ref,'previous_digest':old_digest,'previous_revision':old_revision,'previous_fingerprint':old_fingerprint,'previous_container_id':old_container,'container_id':inspect('{{.Id}}'),'started_at':inspect('{{.State.StartedAt}}'),'restart_count':inspect('{{.RestartCount}}'),'maintenance_scope':'PUBLISHER','session_id':s['session_id'],'generation':s['generation'],'health':'PASS','readiness':'PASS','coordinator_unchanged':True,'workers_admission':'OPEN','deployed_at_ms':now()}
            write_json(LAST,result);STATE.unlink();print(json.dumps(result,separators=(',',':')))
        except Exception as error:
            stop.set()
            if thread is not None: thread.join()
            code=str(error) if re.fullmatch(r'[A-Z0-9_]{1,100}',str(error)) else 'PUBLISHER_DEPLOYMENT_FAILED'
            if s is None and code=='MAINTENANCE_SCOPE_CONFLICT' and journal.get('pending_request',{}).get('action')=='begin':
                # A definite conflict response proves this invocation never owned a session.
                STATE.unlink(missing_ok=True)
                print('PUBLISHER_DEPLOYMENT_NOT_STARTED: MAINTENANCE_SCOPE_CONFLICT',file=sys.stderr)
                raise RuntimeError(code)
            if s is not None and journal.get('pending_request') is None and s.get('state') not in ('COMPLETED','ROLLED_BACK','CANCELLED','RECOVERY_REQUIRED'):
                try: transition('request-recovery')
                except Exception: pass
            save('RECOVERY_REQUIRED',error_code=code)
            raise RuntimeError(code)
if __name__=='__main__':
    try: main()
    except Exception as e:
        print(str(e) if re.fullmatch(r'[A-Z0-9_]{1,100}',str(e)) else 'PUBLISHER_DEPLOYMENT_FAILED',file=sys.stderr);sys.exit(1)
