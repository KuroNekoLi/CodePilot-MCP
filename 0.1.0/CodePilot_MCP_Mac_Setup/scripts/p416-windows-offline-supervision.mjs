/** Owner-side Staging preflight. It never loads a provider or accepts an activation trust file. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat,readFile,realpath,writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename,dirname,isAbsolute,join,resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openPrivatePublicationStaging } from "../dist/publisher/private-publication-staging.js";

const [root,python,output,mode]=process.argv.slice(2);
const instance=basename(root??"");
assert.ok(process.platform==="win32"&&isAbsolute(root)&&await realpath(root)===resolve(root)&&/^p41-local-[a-f0-9]{12}$/.test(instance));
assert.ok(isAbsolute(output)&&["--enroll","--check"].includes(mode));
const creds=join(root,"credentials");
openPrivatePublicationStaging(creds,512*1024,python);
for(const grant of ["p414-live-grant.json","p415-live-grant.json"]){
  assert.equal(await lstat(join(creds,grant)).then(()=>true,error=>error.code==="ENOENT"?false:Promise.reject(error)),false);
}
const endpoint="http://127.0.0.1:18741";
const portFree=()=>new Promise((resolve,reject)=>{
  const socket=createConnection({host:"127.0.0.1",port:18741});
  socket.on("connect",()=>{socket.destroy();resolve(false);});
  socket.on("error",error=>error.code==="ECONNREFUSED"?resolve(true):reject(error));
  socket.setTimeout(1000,()=>{socket.destroy();reject(Error("PORT_CHECK_TIMEOUT"));});
});
async function waitForExit(process,closed,action){
  const deadline=setTimeout(()=>process.kill("SIGKILL"),12_000);
  try{
    if(action==="graceful")process.stdin.end();
    else assert.equal(process.kill("SIGKILL"),true);
    const [exitCode,signal]=await closed;
    assert.equal(await portFree(),true);
    assert.equal(process.exitCode!==null||process.signalCode!==null,true);
    if(action==="graceful"){assert.equal(exitCode,0);assert.equal(signal,null);}
    else assert.equal(signal,"SIGKILL");
    return {pid:process.pid,action,exitCode,signal,listenerPresent:false,stopped:true};
  }finally{clearTimeout(deadline);}
}
async function waitReady(child,readStdout){
  for(let i=0;i<50;i++){
    if(child.exitCode!==null||child.signalCode!==null)throw Error("COORDINATOR_EXITED");
    const response=await fetch(endpoint+"/readyz",{redirect:"error",signal:AbortSignal.timeout(500)}).catch(()=>null);
    if(response?.ok){
      const record=readStdout().trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line))
        .find(row=>row.instanceId===instance);
      if(record){
        assert.deepEqual(record,{instanceId:instance,endpoint,provider:"disabled",publisher:"disabled"});
        return {record,ready:await response.json()};
      }
    }
    await pause(200);
  }
  throw Error("COORDINATOR_NOT_READY");
}
async function supervise(action,callback){
  assert.equal(await portFree(),true);
  const packageRoot=dirname(dirname(fileURLToPath(import.meta.url)));
  const child=spawn(process.execPath,[join(packageRoot,"scripts","p41-local-staging.mjs"),root,"--supervised"],
    {cwd:packageRoot,stdio:["pipe","pipe","pipe"],windowsHide:true});
  const closed=once(child,"close");
  let stdout="",stderr="",finished=false;
  child.stdout.on("data",bytes=>{stdout+=bytes;});
  child.stderr.on("data",bytes=>{stderr+=bytes;});
  try{
    const readiness=await waitReady(child,()=>stdout);
    const detail=await callback?.();
    const stopped=await waitForExit(child,closed,action);
    finished=true;
    return {readiness,detail,stopped,stdout,stderr};
  }finally{
    if(!finished&&child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await closed;}
  }
}
async function readSecret(path){
  const stat=await lstat(path);
  assert.ok(stat.isFile()&&stat.nlink===1&&await realpath(path)===path);
  const secret=(await readFile(path,"utf8")).trim();
  assert.match(secret,/^[A-Za-z0-9_-]{43,128}$/);
  return secret;
}
const workerId=instance+"-windows-worker";
const workerFile=join(creds,"p414-worker.token");
async function verifyWorker(token){
  const response=await fetch(endpoint+"/api/v1/workers/"+workerId,{headers:{authorization:"Bearer "+token},redirect:"error"});
  assert.equal(response.status,200);
  const record=await response.json();
  assert.equal(record.worker_id,workerId);
  assert.deepEqual([...record.capabilities].sort(),["bbc.pipeline","bbc.skill.execute"]);
  return {workerId,capabilities:record.capabilities,readbackStatus:response.status};
}
async function enroll(){
  if(mode!=="--enroll")return verifyWorker(await readSecret(workerFile));
  const prior=await lstat(workerFile).catch(error=>{if(error.code!=="ENOENT")throw error;});
  if(prior)return verifyWorker(await readSecret(workerFile));
  const admin=await readSecret(join(creds,"coordinator-admin.token"));
  const identity={worker_id:workerId,device_id:workerId,runtime_id:workerId,instance_id:instance,
    session_id:instance+"-p416",platform:"win32",capabilities:["bbc.pipeline","bbc.skill.execute"]};
  const response=await fetch(endpoint+"/api/v1/admin/workers",{method:"POST",redirect:"error",
    headers:{"content-type":"application/json","x-coordinator-admin-token":admin,"idempotency-key":instance+"-p416-offline-worker"},
    body:JSON.stringify(identity)});
  assert.equal(response.status,201);
  const receipt=await response.json();
  assert.equal(receipt.worker_id,workerId);
  const detail=await verifyWorker(receipt.token);
  await writeFile(workerFile,receipt.token+"\n",{flag:"wx",mode:0o600});
  return {...detail,enrollmentStatus:response.status,created:receipt.created};
}
const supervised=await supervise("graceful",enroll);
const killed=await supervise("abnormal");
const reopened=await supervise("graceful",async()=>verifyWorker(await readSecret(workerFile)));
await writeFile(output,JSON.stringify({instance,supervised,killed,reopened,modelDispatches:0,remotePublisher:"disabled"},null,2)+"\n",{flag:"wx"});
console.log("WINDOWS_STAGING_SUPERVISION_PASS");
