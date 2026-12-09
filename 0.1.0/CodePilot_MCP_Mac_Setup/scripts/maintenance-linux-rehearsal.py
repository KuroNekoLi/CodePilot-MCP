#!/usr/bin/env python3
"""Disposable Linux rehearsal only. No network except loopback, no production volumes."""
import os, sys, subprocess, time, json, urllib.request, urllib.error, tempfile, pathlib, secrets, uuid, sqlite3, fcntl, hashlib
def require(condition,message):
    if not condition: raise AssertionError(message)
def main():
    root=pathlib.Path('/tmp/rehearsal')
    require(root.is_dir() and pathlib.Path('/app/dist/coordinator/main.js').is_file(),'fixture layout required')
    require(os.environ.get('CODEPILOT_DISPOSABLE_REHEARSAL')=='1','isolated rehearsal required')
    with tempfile.TemporaryDirectory(prefix='native-cutover-') as tmp:
        env={k:v for k,v in os.environ.items() if not k.startswith(('COORDINATOR_FIREBASE_','WORKFLOW_COORDINATOR_'))}
        auth=secrets.token_hex(32)
        env.update(WORKFLOW_COORDINATOR_ADMIN_TOKEN=auth,WORKFLOW_COORDINATOR_PORT='8090',WORKFLOW_COORDINATOR_DATA_DIR=tmp)
        proc=None
        def http(path,body=None):
            req=urllib.request.Request('http://127.0.0.1:8090'+path, data=None if body is None else json.dumps(body).encode(),headers={'x-coordinator-admin-token':auth,'content-type':'application/json','idempotency-key':str(uuid.uuid4())})
            try:
                with urllib.request.urlopen(req,timeout=3) as r:return r.status,json.load(r)
            except urllib.error.HTTPError as e:return e.code,json.load(e)
        def ready(schema):
            for _ in range(100):
                if proc.poll() is not None:raise AssertionError('service exited')
                try:
                    status,info=http('/readyz')
                    if status==200 and info.get('schema_version')==schema:return info
                except OSError:pass
                time.sleep(.1)
            raise AssertionError('readiness timeout')
        def start(path):
            return subprocess.Popen(['node',str(path)],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        def stop():
            proc.terminate()
            try:proc.wait(timeout=10)
            except subprocess.TimeoutExpired:proc.kill();proc.wait()
        def native(path,body=None):
            req={'method':'GET' if body is None else 'POST','path':'/api/v2/maintenance'+path}
            if body is not None:req.update(key=str(uuid.uuid4()),body=body)
            r=subprocess.run(['node',str(root/'dist/coordinator/maintenance-native-admin.js')],input=json.dumps(req),text=True,env=env,capture_output=True,timeout=10)
            require(r.returncode==0,'native helper failed: '+r.stderr.strip())
            return json.loads(r.stdout)
        try:
            proc=start(pathlib.Path('/app/dist/coordinator/main.js'));ready(3)
            status,old=http('/api/v1/admin/maintenance',{'enabled':True})
            require(status==200 and old.get('enabled') and old.get('drained'),'v3 drain failed')
            generation=old['generation'];stop();proc=None
            db=pathlib.Path(tmp)/'coordinator.sqlite3'
            backup_dir=pathlib.Path(tmp)/'backup-fixture';backup_dir.mkdir()
            backup=backup_dir/'coordinator.sqlite3'
            with sqlite3.connect(db) as con, sqlite3.connect(backup) as copy:
                require(con.execute('pragma user_version').fetchone()[0]==3,'expected V3 DB')
                con.backup(copy)
                require(copy.execute('pragma integrity_check').fetchone()[0]=='ok','backup integrity')
                require(copy.execute('select generation from coordinator_maintenance where id=1').fetchone()[0]==generation,'backup generation')
            digest=hashlib.sha256(backup.read_bytes()).hexdigest()
            require(len(digest)==64,'backup hash')
            # Actual old service restart against its separate pre-cutover backup;
            # never restore the old snapshot over a V4 DB after new mutations.
            env['WORKFLOW_COORDINATOR_DATA_DIR']=str(backup_dir)
            proc=start(pathlib.Path('/app/dist/coordinator/main.js'));ready(3)
            code,old_status=http('/api/v1/admin/maintenance')
            require(code==200 and old_status['enabled'] and old_status['generation']==generation,'backup rollback state')
            stop();proc=None
            env['WORKFLOW_COORDINATOR_DATA_DIR']=tmp
            print('PASS actual V3 service drained and stopped; backup integrity and separate V3 rollback boot verified',flush=True)
            proc=start(root/'dist/coordinator/main.js');v=ready(4)
            require(v.get('maintenance_protocol')==2,'protocol')
            status=native('/status');active=status['global']['active_session']
            require(status['global']['admission']=='BLOCKED' and active['operation_kind']=='CUTOVER' and active['state']=='RECOVERY_REQUIRED','migration barrier missing')
            require(http('/api/v1/admin/maintenance',{'enabled':False,'generation':generation})[0]==426,'legacy unlock accepted')
            print('PASS actual V4 service startup, migrated closed, legacy unlock rejected',flush=True)
            def proof(s):
                return {'kind':'RECOVERY_PROOF','session_id':s['session_id'],'generation':s['generation'],'receipt_id':str(uuid.uuid4()),'observed_at_ms':int(time.time()*1000),'lock_held':True,'prior_process_stopped':True,'disposition':'RESUME_DRAIN'}
            lockpath=pathlib.Path(tmp)/'fixture.lock'
            with lockpath.open('w') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                other=subprocess.run(['python3','-c','import fcntl,sys;f=open(sys.argv[1],"r");fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)',str(lockpath)],capture_output=True)
                require(other.returncode!=0 and b'BlockingIOError' in other.stderr,'second native owner not blocked')
                taken=native('/sessions/'+active['session_id']+'/takeover',{'generation':active['generation'],'expected_state_version':active['state_version'],'reason':'Disposable actual process cutover','evidence':proof(active)})
                require(taken['generation']!=active['generation'],'generation not rotated')
                evidence={'kind':'CUTOVER_PROOF','session_id':taken['session_id'],'generation':taken['generation'],'receipt_id':str(uuid.uuid4()),'observed_at_ms':int(time.time()*1000),'lock_held':True,'prior_process_stopped':True,'legacy_generation':generation,'deployment_id':str(uuid.uuid4()),'target_revision':'a'*40,'previous_revision':'b'*40,'backup_verified':True,'schema':4,'protocol':2,'health_ready':True,'round_trip':True,'mounts_verified':True,'unrelated_services_verified':True,'devices':[]}
                # Revision and mount evidence are deliberately synthetic for the disposable fixture.
                done=native('/sessions/'+taken['session_id']+'/transition',{'generation':taken['generation'],'expected_state_version':taken['state_version'],'action':'recover','evidence':evidence})
                require(done['state']=='COMPLETED' and native('/status')['global']['admission']=='OPEN','verified fixture did not complete')
            print('PASS actual Linux flock contention, native HTTP takeover and fixture cutover completion',flush=True)
            stop();proc=None
            proc=start(root/'dist/coordinator/main.js');ready(4)
            require(native('/status')['global']['admission']=='OPEN','completion not persisted')
            with sqlite3.connect(db) as con:
                require(con.execute('pragma integrity_check').fetchone()[0]=='ok','integrity')
            print('PASS V4 service restart persists terminal state; SQLite integrity OK',flush=True)
        finally:
            if proc is not None and proc.poll() is None:stop()
if __name__=='__main__':main()
