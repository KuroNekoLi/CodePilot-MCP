// Repeatable isolated local runtime acceptance. Never connects to production.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {mkdtempSync,readFileSync,writeFileSync,rmSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {BBC_COORDINATOR_WORKFLOW,claimRemote,checkpointRemote,renewRemote,releaseRemote,uploadArtifactRemote,downloadArtifactRemote} from "../dist/coordinator/bbc-client.js";
const image=process.env.COORDINATOR_TEST_IMAGE;
assert.ok(image,"Explicit test image required");
const run=randomBytes(6).toString("hex"), label="codepilot.phase6.acceptance="+run;
const a="bbc-v6-"+run, b=a+"-restore", vol=a+"-data", restored=a+"-restored";
const admin=randomBytes(32).toString("base64url"), scratch=mkdtempSync(join(tmpdir(),"bbc-v6-"));
const data="/var/lib/workflow-coordinator", max=20*1024*1024, quota=32*1024*1024;
const docker=(args,opts={})=>execFileSync("docker",args,{encoding:"utf8",timeout:60000,...opts}).trim();
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
let checks=0;
function pass(name){checks++;console.log("PASS "+name);}
const createdContainers=[],createdVolumes=[];
function createVolume(name){docker(["volume","create","--label",label,name]);createdVolumes.push(name);}
function start(name,volume){
  docker(["run","-d","--platform","linux/amd64","--name",name,"--label",label,"--memory","512m","--cpus","0.5","--pids-limit","128","--init","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges:true","--tmpfs","/tmp:size=64m,noexec,nosuid","-p","127.0.0.1::8090","-v",volume+":"+data,"-e","WORKFLOW_COORDINATOR_PORT=8090","-e","WORKFLOW_COORDINATOR_ADMIN_TOKEN","-e","WORKFLOW_COORDINATOR_MAX_ARTIFACT_BYTES="+max,"-e","WORKFLOW_COORDINATOR_MAX_ARTIFACT_STORAGE_BYTES="+quota,"-e","WORKFLOW_COORDINATOR_PRODUCTION_PUBLISHER=0","-e","WORKFLOW_COORDINATOR_EMULATOR_PUBLISHER=0",image],{env:{...process.env,WORKFLOW_COORDINATOR_ADMIN_TOKEN:admin}});
  createdContainers.push(name);
  return "http://"+docker(["port",name,"8090/tcp"]);
}
async function ready(base){for(let i=0;i<40;i++){try{const r=await fetch(base+"/readyz",{signal:AbortSignal.timeout(1000)});if(r.ok){assert.equal((await r.json()).schema_version,2);return;}}catch{}await delay(500);}throw Error("READY_TIMEOUT");}
let base;
async function req(path,{method="GET",token,body,headers={},status=200,code}={}){
 const h={...(token?{authorization:"Bearer "+token}:{"x-coordinator-admin-token":admin}),...headers};
 const payload=body instanceof Uint8Array?body:body===undefined?undefined:JSON.stringify(body);
 if(body!==undefined&&!(body instanceof Uint8Array))h["content-type"]="application/json";
 const r=await fetch(base+path,{method,headers:h,body:payload,signal:AbortSignal.timeout(25000)});
 const bytes=Buffer.from(await r.arrayBuffer());let result;try{result=JSON.parse(bytes);}catch{result=bytes;}
 assert.equal(r.status,status,JSON.stringify(Buffer.isBuffer(result)?result.toString().slice(0,300):result));
 if(code)assert.equal(result.error.code,code);return result;
}
const api="/api/v1",wf="bbc-pipeline-v1";
async function worker(platform){const id="v6-"+platform+"-"+run;
 const body={worker_id:id,device_id:id,runtime_id:"node-"+platform,session_id:run,instance_id:id,platform,capabilities:["bbc.pipeline"]};
 const x=await req(api+"/admin/workers",{method:"POST",headers:{"idempotency-key":id},body,status:201});
 return {baseUrl:base,workerId:id,token:x.token,timeoutMs:20000};
}
async function claim(c,key,ms=120000){return (await req(api+"/workflows/"+wf+"/jobs/claim",{method:"POST",token:c.token,headers:{"idempotency-key":randomBytes(12).toString("hex")},body:{job_key:key,lease_ms:ms}})).job;}
async function put(c,job,bytes,status=201,code){return req(api+"/jobs/"+job.job_id+"/artifacts/"+hash(bytes)+"/content",{method:"PUT",token:c.token,headers:{"x-fencing-token":String(job.fencing_token),"content-type":"application/octet-stream"},body:bytes,status,code});}
async function register(c,job,bytes){return req(api+"/jobs/"+job.job_id+"/artifacts",{method:"POST",token:c.token,status:201,body:{fencing_token:job.fencing_token,sha256:hash(bytes),size_bytes:bytes.length,artifact_type:"test_artifact"}});}
const oldCache=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
try{
 createVolume(vol);base=start(a,vol);await ready(base);
 assert.equal((await req("/healthz")).status,"ok");
 assert.equal(docker(["exec",a,"uname","-m"]),"x86_64");
 docker(["exec",a,"ffmpeg","-version"]);docker(["exec",a,"python3","--version"]);
 docker(["exec",a,"python3","skills/learning-content/chatgpt-learning-kit/learning_kit.py","--help"]);
 pass("Linux amd64 runtime, health/readiness, FFmpeg/Python/Kit");
 await req(api+"/admin/workflows",{method:"POST",body:BBC_COORDINATOR_WORKFLOW,status:201});
 const mac=await worker("darwin"),win=await worker("win32"),linux=await worker("linux");
 const key="v6"+run,expiry="exp"+run;
 await req(api+"/workflows/"+wf+"/jobs",{method:"POST",token:mac.token,headers:{"idempotency-key":"seed-"+run},body:{jobs:[{job_key:key,title:"Isolated, quoted fixture"},{job_key:expiry,title:"Expiry fixture"}]}});
 const [m,w]=await Promise.all([claimRemote(mac,key),claimRemote(win,key)]);
 assert.equal([m.job,w.job].filter(Boolean).length,1);
 const owner=m.job?mac:win,job=m.job??w.job,loser=m.job?win:mac;
 await checkpointRemote(owner,job.job_id,job.fencing_token,{stage:"DISCOVERY",status:"RUNNING",checkpoint:{marker:run}});
 await renewRemote(owner,job.job_id,job.fencing_token);
 await req(api+"/jobs/"+job.job_id+"/checkpoint",{method:"PUT",token:loser.token,body:{fencing_token:job.fencing_token,stage:"DISCOVERY",status:"RUNNING",checkpoint:{invalid:true}},status:409,code:"COORDINATOR_LEASE_LOST"});
 pass("Darwin/win32 declared identity race, native Node client checkpoint/renew, foreign lease rejected");
 process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=scratch;
 const bytes=Buffer.alloc(max,0x41),file=join(scratch,"boundary.bin");writeFileSync(file,bytes);
 const first=await uploadArtifactRemote(owner,{jobId:job.job_id,fencingToken:job.fencing_token,filePath:file,artifactType:"test_artifact"});
 assert.equal(first.sha256,hash(bytes));
 const downloaded=await downloadArtifactRemote(owner,job.job_id,job.fencing_token,first.sha256);
 assert.equal(hash(readFileSync(downloaded.local_cache_path)),first.sha256);
 assert.equal((await put(owner,job,bytes)).created,false);
 await put(owner,job,Buffer.alloc(max+1,0x42),413,"COORDINATOR_REQUEST_TOO_LARGE");
 const remaining=Buffer.alloc(quota-max,0x43);await put(owner,job,remaining);await register(owner,job,remaining);
 await put(owner,job,Buffer.from("quota overflow"),413,"COORDINATOR_ARTIFACT_QUOTA_EXCEEDED");
 const stats=await req(api+"/admin/stats");assert.equal(stats.artifact_disk_bytes,quota);
 pass("20 MiB boundary accepted, +1 rejected, digest readback, dedup, 32 MiB quota enforced");
 await req(api+"/jobs/"+job.job_id+"/publications/prepare",{method:"POST",token:owner.token,body:{fencing_token:job.fencing_token,idempotency_key:"disabled-"+run,manifest_hash:"a".repeat(64)},headers:{"idempotency-key":"disabled-"+run},status:503,code:"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE"});
 pass("Publisher disabled; no Firebase credentials or writes");
 const old=await claim(mac,expiry,30000);assert.ok(old);
 await checkpointRemote(mac,old.job_id,old.fencing_token,{stage:"DISCOVERY",status:"RUNNING",checkpoint:{expiry_marker:run}});
 docker(["restart",a]);base="http://"+docker(["port",a,"8090/tcp"]); mac.baseUrl=base;win.baseUrl=base;linux.baseUrl=base;await ready(base);
 const saved=await req(api+"/jobs/"+job.job_id,{token:owner.token,headers:{"x-fencing-token":String(job.fencing_token)}});
 assert.equal(saved.job.checkpoint.marker,run);
 const content=await req(api+"/jobs/"+job.job_id+"/artifacts/"+first.sha256+"/content",{token:owner.token,headers:{"x-fencing-token":String(job.fencing_token)}});
 assert.equal(hash(content),first.sha256);
 pass("Only disposable container restarted; SQLite checkpoint and artifact persisted");
 await delay(Math.max(0,old.lease_until_ms-Date.now()+800));
 let reclaimed=null;for(let i=0;i<12&&!reclaimed;i++){reclaimed=await claim(linux,expiry);if(!reclaimed)await delay(1000);}assert.ok(reclaimed&&reclaimed.fencing_token>old.fencing_token);
 await req(api+"/jobs/"+old.job_id+"/lease/renew",{method:"POST",token:mac.token,body:{fencing_token:old.fencing_token},status:409,code:"COORDINATOR_LEASE_LOST"});
 await releaseRemote(linux,reclaimed.job_id,reclaimed.fencing_token);
 await releaseRemote(owner,job.job_id,job.fencing_token);
 pass("Expired Mac lease reclaimed by Linux identity; stale renew denied");
 const csv=await req(api+"/admin/jobs/export.csv?workflow_id="+wf);assert.match(csv.toString(),new RegExp(key));assert.match(csv.toString(),/firebase_sync_receipt_sha256/);
 assert.match(csv.toString(),/"Isolated, quoted fixture"/);
 pass("Central CSV export quoting and receipt columns");
 const backup=execFileSync("bash",[join(dirname(fileURLToPath(import.meta.url)),"backup-coordinator.sh")],{encoding:"utf8",env:{...process.env,COORDINATOR_CONTAINER_NAME:a,COORDINATOR_BACKUP_DIR:scratch},timeout:60000}).trim().split("\n").at(-1);
 assert.ok(backup.startsWith(scratch+"/coordinator-"));assert.equal(statSync(backup).mode&0o777,0o600);const archive=readFileSync(backup);
 createVolume(restored);
 docker(["run","--rm","-i","--platform","linux/amd64","--label",label,"--network","none","--user","0","-v",restored+":"+data,"--entrypoint","sh",image,"-c","tar -xzf - -C /var/lib/workflow-coordinator && chown -R node:node /var/lib/workflow-coordinator"],{input:archive});
 const restoredBase=start(b,restored);await ready(restoredBase);base=restoredBase;
 mac.baseUrl=base;win.baseUrl=base;linux.baseUrl=base;
 const restoredClaim=await claim(linux,key);assert.ok(restoredClaim);
 const restoredJob=await req(api+"/jobs/"+restoredClaim.job_id,{token:linux.token,headers:{"x-fencing-token":String(restoredClaim.fencing_token)}});
 assert.equal(restoredJob.job.checkpoint.marker,run);
 const restoredContent=await req(api+"/jobs/"+restoredClaim.job_id+"/artifacts/"+first.sha256+"/content",{token:linux.token,headers:{"x-fencing-token":String(restoredClaim.fencing_token)}});
 assert.equal(hash(restoredContent),first.sha256);
 const restoredCsv=await req(api+"/admin/jobs/export.csv?workflow_id="+wf);assert.match(restoredCsv.toString(),new RegExp(key));
 pass("Existing online backup script restored to a separate volume; checkpoint/artifact/CSV verified");
 await req(api+"/admin/workers/"+win.workerId,{method:"DELETE"});
 await req(api+"/workers/"+win.workerId,{token:win.token,status:401});
 pass("Restored worker revocation enforced");
 console.log(JSON.stringify({checks,mode:"local isolated Docker linux/amd64",platform_identities:["darwin","win32","linux"],windows_native:false,firebase_written:false,artifact_limit_bytes:max,quota_test_bytes:quota}));
}catch(error){
 for(const name of createdContainers){try{console.error(docker(["logs","--tail","15",name]));}catch{}}
 throw error;
}finally{
 if(oldCache===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=oldCache;
 for(const name of createdContainers.reverse()){try{docker(["rm","-f",name]);}catch{}}
 for(const name of createdVolumes.reverse()){try{docker(["volume","rm",name]);}catch{}}
 rmSync(scratch,{recursive:true,force:true});
}
