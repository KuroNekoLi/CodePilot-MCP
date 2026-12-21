import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request, type Server } from "node:http";
import { createMuseGateway, correctionRegistrationDependency, subtitleDecisionContract, loadRuntimeIdentity, runtimeCompatibility } from "./gateway.js";
import { assertLocalJob, downloadInvocation, localChildEnvironment } from "./local-runtime.js";
import { createCoordinatorServer } from "../coordinator/server.js";
import { openCoordinatorDatabase, registerWorkflow, issueWorker, createJobs, revokeWorker, claimNextJob, registerArtifact, hashCanonical, submitQualityReceipt, reportCheckpoint } from "../coordinator/store.js";
import { checkReview, translationReviewContract, learningReviewContract, asrReviewContract } from "./completion.js";
import { validateBbcSrt } from "../workflows/bbc-quality.js";
import { BBC_COORDINATOR_WORKFLOW } from "../coordinator/bbc-client.js";
import { ExecutionRegistry, executionRecovery } from "./execution.js";
import { loadSkillBundle, signTicket, verifyTicket } from "./transfer.js";
import { BBC_CHANNEL_ID } from "../coordinator/bbc-retention.js";
const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
const random=()=>randomBytes(32).toString("base64url");
const host="muse.test";
async function listen(server:Server){await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const a=server.address();assert.ok(a&&typeof a!=="string");return "http://127.0.0.1:"+a.port;}
async function close(server:Server){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
const versions=["2025-11-25","2025-06-18","2025-03-26"];
function client(base:string,key:string){
  let serial=0;
  return async(method:string,params:unknown={},options:{version?:string;auth?:string;origin?:string;host?:string}={})=>{
    const version=options.version??versions[0]!;
    const body=JSON.stringify({jsonrpc:"2.0",...(method.startsWith("notifications/")?{}:{id:++serial}),method,params});
    return new Promise<{status:number;body:any}>((resolve,reject)=>{
      const req=request(base+"/mcp",{method:"POST",headers:{host:options.host??host,authorization:"Bearer "+(options.auth??key),accept:"application/json, text/event-stream","content-type":"application/json","mcp-protocol-version":version,"content-length":Buffer.byteLength(body),...(options.origin?{origin:options.origin}:{})}},res=>{
        const chunks:Buffer[]=[];res.on("data",chunk=>chunks.push(Buffer.from(chunk)));
        res.on("end",()=>{try{const text=Buffer.concat(chunks).toString("utf8");resolve({status:res.statusCode??0,body:text?JSON.parse(text):null});}catch(e){reject(e);}});
        res.on("error",reject);
      });
      req.on("error",reject);req.end(body);
    });
  };
}

test("Muse contract: negotiate all three versions; default read only; deny unknown tools, auth and origins",async()=>{
  const key=random(),worker=random();
  const gateway=createMuseGateway({coordinatorBase:"http://127.0.0.1:9",workerId:"muse-test",workerCredential:worker,clientKeySha256:hash(key),allowedHost:host});
  const base=await listen(gateway);try{
    const rpc=client(base,key);
    for(const version of versions){
      const init=await rpc("initialize",{protocolVersion:version,capabilities:{},clientInfo:{name:"muse-fixture",version:"1"}},{version});
      assert.equal(init.status,200);assert.equal(init.body.result.protocolVersion,version);assert.equal(typeof init.body.result.capabilities.tools,"object");
      const notice=await rpc("notifications/initialized",{},{version});assert.equal(notice.status,202);
      const list=await rpc("tools/list",{},{version});assert.equal(list.status,200);
      assert.deepEqual(list.body.result.tools.map((t:any)=>t.name).sort(),["yt_task_list","yt_worker_status"]);
    }
    assert.equal((await rpc("tools/list",{},{auth:random()})).status,401);
    assert.equal((await rpc("tools/list",{},{origin:"https://unexpected.test"})).status,403);
    assert.equal((await rpc("tools/list",{},{host:"other.test"})).status,403);
    const forbidden=await rpc("tools/call",{name:"computer_shell",arguments:{}});assert.ok(forbidden.body.error||forbidden.body.result.isError);
    assert.equal((await rpc("resources/list")).status,400);
    assert.equal((await fetch(base+"/api/v1/admin/jobs",{headers:{host}})).status,404);
  }finally{await close(gateway);}
});

test("supervisor restart pause rejects new RPCs and resumes after deferred restart",async()=>{
  const key=random(),gateway=createMuseGateway({coordinatorBase:"http://127.0.0.1:9",workerId:"muse-test",workerCredential:random(),clientKeySha256:hash(key),allowedHost:host});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    assert.equal(gateway.tryPauseForRestart(),true);
    assert.equal(gateway.tryPauseForRestart(),false);
    assert.equal((await rpc("tools/list")).status,503);
    gateway.resumeAfterDeferredRestart();
    assert.equal((await rpc("tools/list")).status,200);
  }finally{await close(gateway);}
});
test("real Coordinator: today only, independent worker, idempotent claim, distinct slots, wrong fence and revoke",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-gateway-"));
  const dbPath=join(root,"state.sqlite3"),worker=random(),key=random();
  const db=openCoordinatorDatabase(dbPath);
  const now=Date.now(),workflow="bbc-pipeline-v1",workerId="muse-fixture";
  registerWorkflow(db,{workflow_id:workflow,version:"1.0",stages:[{id:"DISCOVERY"}]});
  const identity={worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"muse-fixture-session",instance_id:"muse-fixture-instance",platform:"linux",capabilities:["bbc.pipeline"]};
  issueWorker(db,identity,now,worker);
  const meta=(at:number)=>({source_channel_id:BBC_CHANNEL_ID,published_at:new Date(at).toISOString()});
  createJobs(db,workflow,[{job_key:"today000001",title:"Today one",checkpoint:meta(now)},{job_key:"today000002",title:"Today two",checkpoint:meta(now)},{job_key:"yday0000001",title:"Yesterday",checkpoint:meta(now-86400000)}],now);
  db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:join(root,"artifacts"),adminToken:random()});
  const base=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:base,workerId,workerCredential:worker,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true});
  const gatewayBase=await listen(gateway);
  try{
    const rpc=client(gatewayBase,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const result=await tool(name,args);assert.equal(result.isError??false,false,JSON.stringify(result));return result.structuredContent;};
    assert.equal((await value("yt_worker_status")).worker_id,workerId);
    const list=await value("yt_task_list",{limit:20});assert.equal(list.jobs.length,2);
    const empty=await value("yt_task_list",{limit:20,status:"COMPLETED"});assert.equal(empty.jobs.length,0);assert.equal(empty.next_offset,null);
    assert.equal((await value("yt_task_claim",{video_id:"yday0000001",agent_slot:1,request_id:"old-video"})).job,null);
    const args={video_id:"today000001",agent_slot:1,request_id:"claim-one"};
    const first=(await value("yt_task_claim",args)).job;
    assert.ok(first?.job_id);assert.equal((await value("yt_task_claim",args)).job.fencing_token,first.fencing_token);
    const second=(await value("yt_task_claim",{video_id:"today000002",agent_slot:2,request_id:"claim-two"})).job;
    assert.ok(second?.job_id);assert.notEqual(first.job_id,second.job_id);
    const access={job_id:first.job_id,agent_slot:1,fencing_token:first.fencing_token};
    assert.equal((await value("yt_task_get",access)).job.job_id,first.job_id);
    assert.equal((await tool("yt_task_get",{...access,agent_slot:2})).isError,true);
    assert.equal((await tool("yt_task_renew",{...access,fencing_token:first.fencing_token+1})).isError,true);
    assert.equal((await tool("yt_task_renew",access)).isError??false,false);
    assert.equal((await tool("yt_task_release",access)).isError??false,false);
    assert.equal((await tool("yt_task_get",access)).isError,true);
    assert.equal((await tool("yt_task_claim",{...args,request_id:"another",today_only:false})).isError,true);
    const check=openCoordinatorDatabase(dbPath);revokeWorker(check,workerId);check.close();
    assert.equal((await tool("yt_worker_status")).isError,true);
  }finally{await close(gateway);await close(coordinator);rmSync(root,{recursive:true,force:true});}
});

test("older Coordinator lacks explicit Today-only policy: no mutation is sent",async()=>{
  const key=random();let writes=0;
  const old=createServer((req,res)=>{if(req.method!=="GET")writes++;res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({worker_id:"muse-fixture",capabilities:["bbc.pipeline"]}));});
  const base=await listen(old);
  const gateway=createMuseGateway({coordinatorBase:base,workerId:"muse-fixture",workerCredential:random(),clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true});
  const gatewayBase=await listen(gateway);
  try{
    const rpc=client(gatewayBase,key);
    const result=(await rpc("tools/call",{name:"yt_task_claim",arguments:{video_id:"today000001",agent_slot:1,request_id:"old-policy"}})).body.result;
    assert.equal(result.isError,true);assert.equal(result.structuredContent.code,"MUSE_COORDINATOR_UPGRADE_REQUIRED");assert.equal(writes,0);
  }finally{await close(gateway);await close(old);}
});

function transferRequest(base:string,url:string,method="GET",body?:Buffer){
  return new Promise<{status:number;body:Buffer}>((resolve,reject)=>{
    const req=request(base+new URL(url).pathname,{method,headers:{host,...(body?{"content-length":body.length}:{})}},res=>{
      const chunks:Buffer[]=[];res.on("data",c=>chunks.push(Buffer.from(c)));res.on("end",()=>resolve({status:res.statusCode??0,body:Buffer.concat(chunks)}));res.on("error",reject);
    });req.on("error",reject);req.end(body);
  });
}

test("skill bundle verifies the pinned Kit and signs short-lived file capabilities",async()=>{
  const root=process.cwd(),bundle=loadSkillBundle(root);
  assert.equal(bundle.distribution_version,"1.2");
  assert.ok(bundle.entries.some(e=>e.name.endsWith("learning-v1.schema.json")));
  const key=random(),credential=random();
  const old=createServer((_req,res)=>{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({worker_id:"muse-fixture",capabilities:["bbc.pipeline"],muse_today_claim_policy:2}));});
  const upstream=await listen(old);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId:"muse-fixture",workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,skillRoot:root});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const reply=await rpc("tools/call",{name:"yt_skill_manifest",arguments:{}});
    assert.equal(reply.body.result.isError??false,false);
    const manifest=reply.body.result.structuredContent;
    assert.equal(manifest.version,bundle.version);
    const status=(await rpc("tools/call",{name:"yt_worker_status",arguments:{}})).body.result.structuredContent;
    assert.equal(status.skill_manifest_sha256,manifest.version);assert.equal(status.contract_version,manifest.contract_version);assert.equal(status.compatibility.status,"COMPATIBLE");assert.equal(status.publisher_revision,null);
    const entry=manifest.files.find((f:any)=>f.name.endsWith("learning-v1.schema.json"));
    const file=await transferRequest(base,entry.url);
    assert.equal(file.status,200);assert.equal(createHash("sha256").update(file.body).digest("hex"),entry.sha256);
    const path=new URL(entry.url).pathname;
    const bad=path.slice(0,-3)+(path.slice(-3)==="AAA"?"BBB":"AAA");
    assert.equal((await transferRequest(base,"https://"+host+bad)).status,403);
    assert.equal((await transferRequest(base,entry.url,"PUT",Buffer.from("x"))).status,403);
    const expired=signTicket({kind:"skill",name:entry.name,sha256:entry.sha256,exp:Date.now()-1},credential);
    assert.throws(()=>verifyTicket(expired,credential),/EXPIRED/);
  }finally{await close(gateway);await close(old);}
});

test("artifact upload/download uses real Coordinator SHA, size, stage and fencing checks; recovery and checkpoint remain bounded",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-artifact-"));
  const dbPath=join(root,"state.sqlite3"),credential=random(),key=random(),now=Date.now(),workerId="muse-fixture";
  const db=openCoordinatorDatabase(dbPath);
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:[{id:"DOWNLOAD"},{id:"NATIVE_VALIDATION"}]});
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  const checkpoint={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString()};
  createJobs(db,"bbc-pipeline-v1",[{job_key:"today000001",title:"Today",checkpoint},{job_key:"today000002",title:"Native",stage:"NATIVE_VALIDATION",checkpoint}],now);
  db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:join(root,"artifacts"),adminToken:random()});
  const upstream=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const result=await tool(name,args);assert.equal(result.isError??false,false,JSON.stringify(result));return result.structuredContent;};
    assert.equal((await value("yt_task_claim",{video_id:"today000002",agent_slot:1,request_id:"native-denied"})).job,null);
    const job=(await value("yt_task_claim",{video_id:"today000001",agent_slot:1,request_id:"claim"})).job;
    const access={job_id:job.job_id,agent_slot:1,fencing_token:job.fencing_token};
    const bytes=Buffer.from("test artifact bytes"),sha256=createHash("sha256").update(bytes).digest("hex");
    const arg={...access,sha256,size_bytes:bytes.length,artifact_type:"media"};
    const upload=await value("yt_artifact_transfer",{...arg,method:"PUT"});
    assert.equal((await transferRequest(base,upload.url,"GET")).status,403);
    assert.equal((await transferRequest(base,upload.url,"PUT",Buffer.from("wrong length"))).status,400);
    assert.notEqual((await transferRequest(base,upload.url,"PUT",Buffer.alloc(bytes.length,65))).status,201);
    assert.equal((await transferRequest(base,upload.url,"PUT",bytes)).status,201);
    assert.equal((await tool("yt_artifact_register",{...arg,artifact_type:"learning_content"})).isError,true);
    assert.equal((await value("yt_artifact_register",arg)).sha256,sha256);
    assert.equal((await value("yt_artifact_list",access)).artifacts.length,1);
    const download=await value("yt_artifact_transfer",{...arg,method:"GET"});
    const returned=await transferRequest(base,download.url);
    assert.equal(returned.status,200);assert.deepEqual(returned.body,bytes);
    assert.equal((await tool("yt_checkpoint",{...access,status:"PENDING",progress:"advance denied"})).isError,true);
    await value("yt_checkpoint",{...access,status:"REVIEW_REQUIRED",progress:"fixture review"});
    assert.notEqual((await transferRequest(base,download.url)).status,200);
    const recovery=(await value("yt_task_recovery_claim",{job_id:job.job_id,expected_status:"REVIEW_REQUIRED",agent_slot:2,request_id:"recover"})).job;
    assert.ok(recovery.fencing_token>job.fencing_token);
    assert.equal(recovery.checkpoint.muse_progress,"fixture review");
  }finally{await close(gateway);await close(coordinator);rmSync(root,{recursive:true,force:true});}
});

test("native validation tools fail closed if the Coordinator has no configured native engine",async()=>{
  const key=random();let writes=0;
  const old=createServer((req,res)=>{if(req.method!=="GET")writes++;res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({worker_id:"muse-fixture",capabilities:["bbc.pipeline"],muse_today_claim_policy:2,muse_native_validation:false}));});
  const upstream=await listen(old);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId:"muse-fixture",workerCredential:random(),clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableNativeValidation:true,enablePublication:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const args={job_id:"fixture-job",agent_slot:1,fencing_token:1,request_id:"fixture-run"};
    const native=(await rpc("tools/call",{name:"yt_native_start",arguments:args})).body.result;
    assert.equal(native.isError,true);assert.equal(native.structuredContent.code,"MUSE_NATIVE_VALIDATOR_UNAVAILABLE");
    const pub=(await rpc("tools/call",{name:"yt_publication_prepare",arguments:{...args,manifest_hash:"a".repeat(64)}})).body.result;
    assert.equal(pub.isError,true);assert.equal(writes,0);
  }finally{await close(gateway);await close(old);}
});

const nativeEnv=["MUSE_TEST_NATIVE_BUNDLE","MUSE_TEST_NATIVE_PYTHON","MUSE_TEST_NATIVE_DART","MUSE_TEST_NATIVE_WRAPPER"].map(n=>process.env[n]);
test("actual Dart VM via Coordinator: exact artifact receipt, no forged receipt, async polling and gated advance",{skip:!nativeEnv.every(Boolean)},async()=>{
  const [bundle,python,dart,wrapper]=nativeEnv as string[];
  const root=mkdtempSync(join(tmpdir(),"muse-native-real-")),dbPath=join(root,"state.sqlite3"),artifacts=join(root,"artifacts");
  const credential=random(),key=random(),now=Date.now(),workerId="muse-fixture";
  const data=[{type:"media",bytes:Buffer.from("synthetic media identity only; this is not a decode test")},{type:"bilingual_srt",bytes:readFileSync(join(bundle!,"fixtures/synthetic.srt"))},{type:"learning_content",bytes:readFileSync(join(bundle!,"fixtures/chatgpt_kit.synthetic.learning.json"))}].map(a=>({...a,sha:createHash("sha256").update(a.bytes).digest("hex")}));
  const hashes={media:data[0]!.sha,subtitle:data[1]!.sha,learning_content:data[2]!.sha};
  const db=openCoordinatorDatabase(dbPath);
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:[{id:"NATIVE_VALIDATION",completion_receipts:["native_validation"]},{id:"LOCAL_PUBLICATION"}]});
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  createJobs(db,"bbc-pipeline-v1",[{job_key:"today000001",title:"Native synthetic",checkpoint:{source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),hashes}}],now);
  const job=claimNextJob(db,workerId,"bbc-pipeline-v1",300000,now,"today000001",1)!;
  assert.ok(job);
  for(const a of data){
    const folder=join(artifacts,a.sha.slice(0,2));mkdirSync(folder,{recursive:true});writeFileSync(join(folder,a.sha),a.bytes);
    registerArtifact(db,job.job_id,{worker_id:workerId,fencing_token:job.fencing_token},{sha256:a.sha,size_bytes:a.bytes.length,artifact_type:a.type,storage_key:a.sha.slice(0,2)+"/"+a.sha},now);
  }
  db.close();
  const config={bundle:bundle!,python:python!,dart:dart!,wrapper:wrapper!,manifestSha256:createHash("sha256").update(readFileSync(join(bundle!,"native-manifest.json"))).digest("hex")};
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:artifacts,adminToken:random(),museNativeValidator:config});
  const upstream=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableNativeValidation:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const r=await tool(name,args);assert.equal(r.isError??false,false,JSON.stringify(r));return r.structuredContent;};
    const access={job_id:job.job_id,agent_slot:1,fencing_token:job.fencing_token};
    assert.equal((await tool("yt_native_advance",access)).isError,true);
    const forged={status:"PASSED",source:"coordinator-native-dart-v1"};
    const response=await fetch(upstream+"/api/v1/jobs/"+job.job_id+"/quality-receipts",{method:"POST",headers:{authorization:"Bearer "+credential,"x-maintenance-protocol":"2","x-bbc-agent-slot":"1","content-type":"application/json"},body:JSON.stringify({fencing_token:job.fencing_token,receipt_type:"native_validation",receipt_sha256:hashCanonical(forged),dependency_hash:hashCanonical(hashes),validator_version:"coordinator-native-dart-v1",payload:forged})});
    assert.equal(response.status,403);
    const args={...access,request_id:"native-one"};
    const start=await value("yt_native_start",args);assert.equal(start.state,"RUNNING");
    const duplicate=await value("yt_native_start",args);assert.equal(duplicate.dependency_hash,start.dependency_hash);
    assert.equal((await tool("yt_native_status",{...args,agent_slot:2})).isError,true);
    let result=start;
    for(let i=0;i<120&&result.state==="RUNNING";i++){await delay(250);result=await value("yt_native_status",args);}
    assert.equal(result.state,"PASSED",JSON.stringify(result));assert.ok(result.receipt_id);
    assert.equal(result.dependency_hash,hashCanonical(hashes));
    const check=openCoordinatorDatabase(dbPath);try{
      const receipt=check.prepare("SELECT payload_json,validator_version FROM coordinator_quality_receipts WHERE receipt_id=?").get(result.receipt_id) as any;
      assert.equal(receipt.validator_version,"coordinator-native-dart-v1");
      const proof=JSON.parse(receipt.payload_json);assert.equal(proof.subtitle_sha256,hashes.subtitle);assert.equal(proof.learning_content_sha256,hashes.learning_content);assert.equal(proof.media_sha256,hashes.media);
    }finally{check.close();}
    const next=await value("yt_native_advance",access);assert.equal(next.job.stage,"LOCAL_PUBLICATION");
    assert.equal((await tool("yt_native_status",args)).isError,true);
  }finally{await close(gateway);await close(coordinator);rmSync(root,{recursive:true,force:true});}
});

test("execution registry is bounded, nonblocking, request-idempotent and scope exclusive",async()=>{
  const registry=new ExecutionRegistry();
  let finish!: (v:unknown)=>void;
  const work=new Promise(resolve=>{finish=resolve;});
  assert.equal(registry.start("id","job",{"a":1},()=>work).state,"RUNNING");
  assert.equal(registry.start("id","job",{"a":1},()=>Promise.reject(Error("SHOULD_NOT_EXECUTE"))).state,"RUNNING");
  assert.throws(()=>registry.start("id","job",{"a":2},()=>work),/CONFLICT/);
  assert.throws(()=>registry.start("id2","job",{},()=>work),/BUSY/);
  finish({status:"READY"});await delay(10);
  assert.deepEqual(registry.status("id"),{state:"FINISHED",result:{status:"READY"}});
});

test("publisher-only Muse claims do not take ASR or unsupported stages; desktop claims remain compatible",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-routing-")),dbPath=join(root,"state.sqlite3"),now=Date.now(),credential=random(),key=random(),workerId="muse-fixture";
  const db=openCoordinatorDatabase(dbPath);
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:[{id:"DISCOVERY"},{id:"CLASSIFICATION"},{id:"TRANSCRIPTION"},{id:"SUBTITLE_GENERATION"}]});
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  issueWorker(db,{worker_id:"desktop-fixture",device_id:"desktop",runtime_id:"codepilot",session_id:"session",instance_id:"instance",platform:"win32",capabilities:["bbc.pipeline"]},now,random());
  const meta={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),quality_pipeline_version:3};
  const jobs=createJobs(db,"bbc-pipeline-v1",[
    {job_key:"today000001",title:"Official",stage:"TRANSCRIPTION",checkpoint:{...meta,v3_source_caption:{source_state:"PROVIDED_EN",status:"AVAILABLE"}}},
    {job_key:"today000002",title:"ASR",stage:"TRANSCRIPTION",checkpoint:{...meta,v3_source_caption:{source_state:"AUTO_EN_ONLY",status:"AVAILABLE"}}},
    {job_key:"today000003",title:"Fallback",stage:"TRANSCRIPTION",checkpoint:{...meta,v3_source_caption:{source_state:"PROVIDED_EN",status:"AVAILABLE"},v3_publisher_fallback:true,v3_transcript_path:"ASR"}},
    {job_key:"today000004",title:"Classification",stage:"CLASSIFICATION",checkpoint:meta},
    {job_key:"today000005",title:"Discovery",stage:"DISCOVERY",checkpoint:meta}
  ],now);
  db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:join(root,"artifacts"),adminToken:random()});
  const upstream=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableExecution:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const r=await tool(name,args);assert.equal(r.isError??false,false,JSON.stringify(r));return r.structuredContent;};
    for(const id of ["today000002","today000003","today000004"])assert.equal((await value("yt_task_claim",{video_id:id,agent_slot:1,request_id:id})).job,null);
    const job=(await value("yt_task_claim",{video_id:"today000001",agent_slot:1,request_id:"publisher"})).job;
    assert.equal(job.stage,"TRANSCRIPTION");
    assert.equal((await tool("yt_stage_advance",{job_id:job.job_id,agent_slot:1,fencing_token:job.fencing_token})).isError,true);
    const disc=(await value("yt_task_claim",{video_id:"today000005",agent_slot:2,request_id:"discovery"})).job;
    assert.equal((await tool("yt_stage_advance",{job_id:disc.job_id,agent_slot:2,fencing_token:disc.fencing_token})).isError,true);
    const check=openCoordinatorDatabase(dbPath);
    try{assert.equal(claimNextJob(check,"desktop-fixture","bbc-pipeline-v1",300000,Date.now(),"today000002")?.job_key,"today000002");}finally{check.close();}
  }finally{await close(gateway);await close(coordinator);rmSync(root,{recursive:true,force:true});}
});

test("existing source-probe subprocess through Muse async gateway: fixture official caption and guarded stage advance",{skip:process.platform==="win32"},async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-probe-")),dbPath=join(root,"state.sqlite3"),now=Date.now(),credential=random(),key=random(),workerId="muse-fixture";
  const fixture=join(root,"yt-dlp-fixture"),cache=join(root,"cache");
  const info={id:"today000001",channel_id:BBC_CHANNEL_ID,live_status:"not_live",availability:"public",subtitles:{en:[{ext:"json3",url:"https://www.youtube.com/api/timedtext?v=today000001&lang=en"}]},automatic_captions:{}};
  writeFileSync(fixture,"#!/bin/sh\nprintf '%s\\n' '"+JSON.stringify(info)+"'\n");chmodSync(fixture,0o700);
  const oldTool=process.env.YT_DLP_PATH,oldCache=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
  process.env.YT_DLP_PATH=fixture;process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=cache;
  const db=openCoordinatorDatabase(dbPath);
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:[{id:"DISCOVERY"},{id:"DOWNLOAD"}]});
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  createJobs(db,"bbc-pipeline-v1",[{job_key:"today000001",title:"Probe fixture",checkpoint:{source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString()}}],now);db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:join(root,"artifacts"),adminToken:random()});
  const upstream=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableExecution:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const r=await tool(name,args);assert.equal(r.isError??false,false,JSON.stringify(r));return r.structuredContent;};
    const job=(await value("yt_task_claim",{video_id:"today000001",agent_slot:1,request_id:"probe-claim"})).job;
    const access={job_id:job.job_id,agent_slot:1,fencing_token:job.fencing_token};
    assert.equal((await tool("yt_stage_advance",access)).isError,true);
    const args={...access,request_id:"probe-run"};
    assert.equal((await value("yt_quality_start",{...args,operation:"source-probe"})).state,"RUNNING");
    let run=await value("yt_quality_status",args);
    for(let i=0;i<100&&run.state==="RUNNING";i++){await delay(100);run=await value("yt_quality_status",args);}
    assert.equal(run.state,"FINISHED",JSON.stringify(run));assert.equal(run.result.status,"READY");assert.equal(run.result.source_state,"PROVIDED_EN");
    const refreshed=(await value("yt_task_get",access)).job;
    assert.equal(refreshed.checkpoint.v3_caption_hint.source_state,"PROVIDED_EN");
    assert.equal((await value("yt_stage_advance",access)).job.stage,"DOWNLOAD");
  }finally{
    await close(gateway);await close(coordinator);rmSync(root,{recursive:true,force:true});
    if(oldTool===undefined)delete process.env.YT_DLP_PATH;else process.env.YT_DLP_PATH=oldTool;
    if(oldCache===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=oldCache;
  }
});

test("semantic evidence contract rejects missing, altered and unresolved review rows",()=>{
  const hashes={media:hash("m"),subtitle:hash("s"),transcript:hash("t")};
  const expected=[{id:"1",sha256:hash("one")},{id:"2",sha256:hash("two")}];
  const review={schema:"muse-semantic-review-v1",kind:"translation",hashes,context_review:"Synthetic contextual review fixture",rows:expected.map(x=>({...x,disposition:"accepted",rationale:"Synthetic review rationale only"}))};
  assert.equal(checkReview(review,"translation",hashes,expected).reviewed_count,2);
  assert.throws(()=>checkReview({...review,rows:review.rows.slice(0,1)},"translation",hashes,expected),/INCOMPLETE/);
  assert.throws(()=>checkReview({...review,rows:[{...review.rows[0],sha256:hash("wrong")},review.rows[1]]},"translation",hashes,expected),/DEPENDENCY_MISMATCH/);
  assert.throws(()=>checkReview({...review,rows:[{...review.rows[0],disposition:"unresolved"},review.rows[1]]},"translation",hashes,expected),/BLOCKED/);
});

test("completion adapters: actual Kit, media decode, Dart native and local preflight with isolated Coordinator fixtures",{skip:!nativeEnv.every(Boolean)},async()=>{
  const [bundle,python,dart,wrapper]=nativeEnv as string[];
  const root=mkdtempSync(join(tmpdir(),"muse-completion-")),dbPath=join(root,"state.sqlite3"),artifacts=join(root,"artifacts"),cache=join(root,"cache");
  const oldCache=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=cache;
  const key=random(),credential=random(),now=Date.now(),workerId="muse-fixture",uid="fixture";
  const raw=readFileSync(join(bundle!,"fixtures/synthetic.srt"),"utf8");let ordinal=0;
  const srt=Buffer.from(raw.replace(/^7(?=\r?$)/gm,()=>String(++ordinal)));
  const doc=JSON.parse(readFileSync(join(bundle!,"fixtures/chatgpt_kit.synthetic.learning.json"),"utf8"));const subHash=createHash("sha256").update(srt).digest("hex");doc.source.originalBytesHash=subHash;
  const learning=Buffer.from(JSON.stringify(doc)),learningHash=createHash("sha256").update(learning).digest("hex");
  const m4a=join(root,"fixture.m4a");execFileSync("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","anullsrc=r=44100:cl=mono","-t","7","-c:a","aac",m4a]);const media=readFileSync(m4a),mediaHash=createHash("sha256").update(media).digest("hex");
  const transcript=hash("fixture-transcript");
  const metadata={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),quality_pipeline_version:3,hashes:{media:mediaHash},v3_preflight:{status:"READY",duration_ms:7000,media_sha256:mediaHash},v3_transcript_path:"ASR",v3_full_asr:{sha256:transcript}};
  const db=openCoordinatorDatabase(dbPath);registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  const jobs=createJobs(db,"bbc-pipeline-v1",[{job_key:"today000001",title:"Synthetic learning fixture",stage:"SUBTITLE_GENERATION",checkpoint:metadata},{job_key:"today000002",title:"Classification fixture",stage:"CLASSIFICATION",checkpoint:metadata}],now).jobs;
  const first=jobs[0]!;
  function seed(artifactType:string,bytes:Buffer,dep?:string){
    const d=openCoordinatorDatabase(dbPath);
    try{
      const row=d.prepare("SELECT lease_owner,fencing_token FROM coordinator_jobs WHERE job_id=?").get(first.job_id) as {lease_owner:string;fencing_token:number};
      const sha=createHash("sha256").update(bytes).digest("hex"),folder=join(artifacts,sha.slice(0,2));mkdirSync(folder,{recursive:true});writeFileSync(join(folder,sha),bytes);
      registerArtifact(d,first.job_id,{worker_id:row.lease_owner,fencing_token:row.fencing_token},{sha256:sha,size_bytes:bytes.length,artifact_type:artifactType,storage_key:sha.slice(0,2)+"/"+sha,...(dep?{dependency_hash:dep}:{})});
      return sha;
    }finally{d.close();}
  }
  db.close();
  const row=(field:string,id:string,value:string)=>({name:"projects/demo-test/databases/(default)/documents/users/"+uid+"/libraryChanges/"+field+"_"+id,fields:{ownerId:{stringValue:uid},field:{stringValue:field},entityId:{stringValue:id},value:{stringValue:value}}});
  const firestore=createServer((req,res)=>{if(req.method==="GET"&&req.url==="/api/v1/categories"){res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({root:"英文學習",categories:["科技與人工智慧"],taxonomy_hash:"a".repeat(64),aliases:{}}));return;}if(req.method!=="POST"||!req.url?.endsWith("/users/"+uid+":runQuery")){res.writeHead(405).end();return;}req.resume();req.on("end",()=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify([row("folderName","root","英文學習"),row("folderName","cat","科技與人工智慧"),row("folderParent","cat","root")].map(document=>({document})))));});
  const firebaseBase=await listen(firestore);
  const native={bundle:bundle!,python:python!,dart:dart!,wrapper:wrapper!,manifestSha256:createHash("sha256").update(readFileSync(join(bundle!,"native-manifest.json"))).digest("hex")};
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:artifacts,adminToken:random(),museNativeValidator:native,publisherTarget:{project:"demo-test",bucket:"demo-test.appspot.com",uid},publisherToken:"p".repeat(48),publisherBaseUrl:firebaseBase});
  const upstream=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableExecution:true,enableCompletion:true,enableNativeValidation:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const r=await tool(name,args);assert.equal(r.isError??false,false,JSON.stringify(r));return r.structuredContent;};
    const claim=async(video_id:string,request_id:string)=>(await value("yt_task_claim",{video_id,agent_slot:1,request_id})).job;
    const access=(j:any)=>({job_id:j.job_id,agent_slot:1,fencing_token:j.fencing_token});
    async function finish(j:any,request_id:string,extra:Record<string,unknown>={}){
      const a={...access(j),request_id};let state=await value("yt_completion_start",{...a,...extra});
      for(let i=0;i<200&&state.state==="RUNNING";i++){await delay(100);state=await value("yt_completion_status",a);}
      return state;
    }
    const taxonomy=await value("yt_category_list");
    const classification=await claim("today000002","class");
    assert.equal((await finish(classification,"stale-category",{category:"科技與人工智慧",taxonomy_hash:hash("stale"),reason:"Synthetic classification evidence"})).state,"FAILED");
    assert.equal((await finish(classification,"category",{category:"科技與人工智慧",taxonomy_hash:taxonomy.taxonomy_hash,reason:"Synthetic classification evidence"})).result.job.stage,"TRANSCRIPTION");
    let j=await claim("today000001","translation");
    seed("media",media);seed("bilingual_srt_candidate",srt,mediaHash);
    const review=(kind:string,hashes:Record<string,unknown>,rows:Array<{id:string;sha256:string}>)=>Buffer.from(JSON.stringify({schema:"muse-semantic-review-v1",kind,hashes,context_review:"Test-only semantic review of synthetic fixtures",rows:rows.map(r=>({...r,disposition:"accepted",rationale:"Test-only semantic review fixture"}))}));
    const cues=validateBbcSrt(srt.toString("utf8"),7000);assert.ok(cues.ok);
    const reviewHash=seed("muse_translation_review",review("translation",{media:mediaHash,subtitle:subHash,transcript},cues.cues.map(c=>({id:String(c.index),sha256:hashCanonical(c)}))),subHash);
    assert.equal((await finish(j,"missing-review",{candidate_sha256:subHash,review_sha256:hash("missing")})).state,"FAILED");
    assert.equal((await finish(j,"translation-ok",{candidate_sha256:subHash,review_sha256:reviewHash})).result.job.stage,"SUBTITLE_REVIEW");
    j=await claim("today000001","freeze-fixture");
    // Isolated prior-stage evidence fixture, NOT a real audio/semantic freeze.
    const comp=seed("v3_full_comparison",Buffer.from("fixture comparison"),hashCanonical({media:mediaHash,subtitle:subHash}));
    const dec=seed("v3_subtitle_decision",Buffer.from("fixture decision"),subHash);seed("bilingual_srt",srt,mediaHash);
    const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:mediaHash,subtitle_sha256:subHash,comparison_sha256:comp,decision_sha256:dec};
    const d=openCoordinatorDatabase(dbPath);try{
      const lease={worker_id:workerId,fencing_token:j.fencing_token};
      submitQualityReceipt(d,j.job_id,lease,{receipt_type:"subtitle_review",dependency_hash:subHash,receipt_sha256:hashCanonical(freeze),validator_version:"bbc-quality-v3",payload:freeze});
      // Rehydrate existing freeze and advance in this isolated fixture only.
      const cp={...j.checkpoint,v3_freeze:freeze};d.prepare("UPDATE coordinator_jobs SET stage='LEARNING_CONTENT_GENERATION',status='PENDING',lease_owner=NULL,lease_until_ms=NULL,checkpoint_json=? WHERE job_id=?").run(JSON.stringify(cp),j.job_id);
    }finally{d.close();}
    j=await claim("today000001","learning");
    seed("learning_content_candidate",learning,subHash);
    const items=[{id:"summary",sha256:hashCanonical(doc.summary)},...doc.sentences.map((x:any)=>({id:"sentence:"+x.sentenceId,sha256:hashCanonical(x)})),...doc.items.map((x:any)=>({id:"item:"+x.itemId,sha256:hashCanonical(x)}))];
    const lreview=seed("muse_learning_review",review("learning",{media:mediaHash,subtitle:subHash,learning_content:learningHash},items),learningHash);
    let state=await finish(j,"learning-ok",{candidate_sha256:learningHash,review_sha256:lreview});assert.equal(state.state,"FINISHED",JSON.stringify(state));assert.equal(state.result.job.stage,"CONTENT_VALIDATION");
    j=await claim("today000001","content");
    state=await finish(j,"content-ok");assert.equal(state.state,"FINISHED",JSON.stringify(state));assert.equal(state.result.job.stage,"NATIVE_VALIDATION");
    j=await claim("today000001","native");
    const args={...access(j),request_id:"native-final"};
    state=await value("yt_native_start",args);
    for(let i=0;i<200&&state.state==="RUNNING";i++){await delay(100);state=await value("yt_native_status",args);}
    assert.equal(state.state,"PASSED",JSON.stringify(state));
    assert.equal((await value("yt_native_advance",access(j))).job.stage,"LOCAL_PUBLICATION");
    j=await claim("today000001","local");
    state=await finish(j,"local-ok");assert.equal(state.state,"FINISHED",JSON.stringify(state));assert.equal(state.result.job.stage,"FIREBASE_SYNCHRONIZATION");
  }finally{await close(gateway);await close(coordinator);await close(firestore);rmSync(root,{recursive:true,force:true});if(oldCache===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=oldCache;}
});

test("semantic-only profile restricts claims to V3 authoring and denies execution and publication",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-semantic-"));
  const dbPath=join(root,"state.sqlite3"),credential=random(),key=random(),now=Date.now(),workerId="muse-semantic-fixture";
  const db=openCoordinatorDatabase(dbPath);
  const stages=["DISCOVERY","DOWNLOAD","CLASSIFICATION","TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"];
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:stages.map(id=>({id}))});
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  const checkpoint={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),quality_pipeline_version:3};
  const fixtures=stages.map((stage,i)=>({job_key:"sem"+String(i).padStart(8,"0"),title:stage,stage,checkpoint}));
  const media="a".repeat(64),transcript="b".repeat(64),win="c".repeat(64);
  const full={sha256:transcript,media_sha256:media,decoded_coverage:"full",duration_ms:2000,windows:[{window_index:0,start_ms:0,end_ms:2000,decoded_ms:2000,sha256:win}]};
  createJobs(db,"bbc-pipeline-v1",[...fixtures,{job_key:"semlegacy01",title:"Legacy authoring",stage:"LEARNING_CONTENT_GENERATION",checkpoint:{...checkpoint,quality_pipeline_version:2}},{job_key:"semrecover1",title:"Saved ASR recovery",stage:"TRANSCRIPTION",checkpoint:{...checkpoint,v3_transcript_path:"ASR",hashes:{media},v3_preflight:{duration_ms:2000},v3_full_asr:full}}],now);
  const recoveredJob=claimNextJob(db,workerId,"bbc-pipeline-v1",300000,now,"semrecover1")!;
  assert.ok(recoveredJob);
  const recoveryLease={worker_id:workerId,fencing_token:recoveredJob.fencing_token};
  for(const [type,sha] of [["asr_candidate",transcript],["v3_full_asr_window",win]] as const)
    registerArtifact(db,recoveredJob.job_id,recoveryLease,{sha256:sha,size_bytes:100,artifact_type:type,dependency_hash:media,storage_key:sha.slice(0,2)+"/"+sha},now+1);
  reportCheckpoint(db,recoveredJob.job_id,recoveryLease,{stage:"TRANSCRIPTION",status:"REVIEW_REQUIRED"},now+2);
  db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:join(root,"artifacts"),adminToken:random()});
  const upstream=await listen(coordinator);
  const options={coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableCompletion:true,semanticOnly:true};
  assert.throws(()=>createMuseGateway({...options,enableExecution:true}),/MUSE_SEMANTIC_PROFILE_INVALID/);
  assert.doesNotThrow(()=>createMuseGateway({...options,coordinatorBase:"http://migration-workflow-coordinator-production:8090/"}));
  assert.throws(()=>createMuseGateway({...options,coordinatorBase:"http://unexpected-coordinator:8090/"}),/MUSE_UPSTREAM_HTTPS_REQUIRED/);
  assert.throws(()=>createMuseGateway({...options,enablePublication:true}),/MUSE_SEMANTIC_PROFILE_INVALID/);
  const gateway=createMuseGateway(options),base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const names=(await rpc("tools/list")).body.result.tools.map((t:any)=>t.name);
    for(const name of ["yt_discovery_start","yt_category_list","yt_native_start","yt_publication_prepare"])assert.ok(!names.includes(name),name);
    for(const name of ["yt_completion_start","yt_quality_start","yt_asr_complete_start","yt_stage_advance"])assert.ok(names.includes(name),name);
    const value=async(name:string,args:unknown={})=>{const result=(await rpc("tools/call",{name,arguments:args})).body.result;assert.equal(result.isError??false,false,JSON.stringify(result));return result.structuredContent;};
    const status=await value("yt_worker_status");assert.equal(status.execution_profile,"semantic-only");assert.deepEqual(status.allowed_stages,["TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"]);
    const page=await value("yt_task_list",{limit:50});assert.equal(page.jobs.length,5);
    assert.equal((await value("yt_task_claim",{video_id:"semlegacy01",agent_slot:1,request_id:"legacy-denied"})).job,null);
    const recovered=(await value("yt_task_recovery_claim",{job_id:recoveredJob.job_id,expected_status:"REVIEW_REQUIRED",agent_slot:1,request_id:"semantic-recovery"})).job;
    assert.equal(recovered.job_id,recoveredJob.job_id);
    assert.ok(recovered.fencing_token>recoveredJob.fencing_token);
    const lease={job_id:recovered.job_id,agent_slot:1,fencing_token:recovered.fencing_token};
    const denied=(await rpc("tools/call",{name:"yt_quality_start",arguments:{...lease,request_id:"no-whisper",operation:"full-window",window_index:0}})).body.result;
    assert.equal(denied.isError,true);
    assert.equal(denied.structuredContent.code,"MUSE_SEMANTIC_OPERATION_NOT_ALLOWED");
    const transfer=await value("yt_artifact_transfer",{...lease,method:"GET",sha256:transcript,size_bytes:100});
    assert.ok(transfer.url);
    await value("yt_task_release",lease);

    for(const f of fixtures){const r=await value("yt_task_claim",{video_id:f.job_key,agent_slot:1,request_id:"claim-"+f.job_key});if(["SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"].includes(f.stage)){assert.equal(r.job.stage,f.stage);await value("yt_task_release",{job_id:r.job.job_id,fencing_token:r.job.fencing_token,agent_slot:1});}else assert.equal(r.job,null,f.stage);}
  }finally{await close(gateway);await close(coordinator);rmSync(root,{recursive:true,force:true});}
});

test("local runtime is opt-in, stage/date scoped, and exposes no arbitrary paths or commands",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-local-"));
  const dbPath=join(root,"state.sqlite3"),credential=random(),key=random(),now=Date.now(),workerId="muse-local-fixture";
  const db=openCoordinatorDatabase(dbPath);
  const stages=["DISCOVERY","DOWNLOAD","CLASSIFICATION","TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"];
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:stages.map(id=>({id}))});
  issueWorker(db,{worker_id:workerId,device_id:"local-fixture",runtime_id:"runtime",session_id:"session",instance_id:"instance",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  const checkpoint={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),quality_pipeline_version:3};
  const fixtures=stages.map((stage,i)=>({job_key:"loc"+String(i).padStart(8,"0"),title:stage,stage,checkpoint}));
  createJobs(db,"bbc-pipeline-v1",[...fixtures,{job_key:"loclegacy01",title:"Legacy authoring",stage:"TRANSCRIPTION",checkpoint:{...checkpoint,quality_pipeline_version:2}},{job_key:"locold00001",title:"Yesterday",stage:"DOWNLOAD",checkpoint:{...checkpoint,published_at:new Date(now-86400000).toISOString()}},{job_key:"locnew00001",title:"New download",stage:"DOWNLOAD",checkpoint:{source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString()}}],now);db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:join(root,"artifacts"),adminToken:random()});
  const upstream=await listen(coordinator);
  const baseOptions={coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableCompletion:true,enableExecution:true};
  assert.throws(()=>createMuseGateway({...baseOptions,localRuntime:true,enableExecution:false}),/MUSE_LOCAL_PROFILE_INVALID/);
  assert.throws(()=>createMuseGateway({...baseOptions,localRuntime:true,enableNativeValidation:true}),/MUSE_LOCAL_PROFILE_INVALID/);
  const gateway=createMuseGateway({...baseOptions,localRuntime:true}),base=await listen(gateway);
  const cloud=createMuseGateway(baseOptions),cloudBase=await listen(cloud);
  try{
    const rpc=client(base,key),cloudRpc=client(cloudBase,key);
    const names=(await rpc("tools/list")).body.result.tools.map((t:any)=>t.name);
    for(const name of ["yt_local_start","yt_local_status","yt_local_publication_find","yt_local_publication_status"])assert.ok(names.includes(name),name);
    assert.ok(names.includes("yt_task_recovery_claim"));
    assert.ok(!(await cloudRpc("tools/list")).body.result.tools.some((t:any)=>t.name.startsWith("yt_local_")));
    const call=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const r=await call(name,args);assert.equal(r.isError??false,false,JSON.stringify(r));return r.structuredContent;};
    const status=await value("yt_worker_status");assert.equal(status.execution_profile,"local-runtime");assert.equal(status.allowed_stages.length,11);
    const page=await value("yt_task_list",{limit:50});assert.equal(page.jobs.length,12);
    assert.ok((await call("yt_task_claim",{video_id:"locnew00001",agent_slot:1,request_id:"stage-required"})).isError);
    assert.equal((await value("yt_task_claim",{video_id:"loclegacy01",expected_stage:"TRANSCRIPTION",agent_slot:1,request_id:"legacy-denied"})).job,null);
    assert.equal((await value("yt_task_claim",{video_id:"locold00001",expected_stage:"DOWNLOAD",agent_slot:1,request_id:"date-denied"})).job,null);
    assert.equal((await value("yt_task_claim",{video_id:"locnew00001",expected_stage:"DISCOVERY",agent_slot:1,request_id:"wrong-stage"})).job,null);
    const job=(await value("yt_task_claim",{video_id:"locnew00001",expected_stage:"DOWNLOAD",agent_slot:1,request_id:"download-claim"})).job;
    assert.equal(job.stage,"DOWNLOAD");
    const lease={job_id:job.job_id,agent_slot:1,fencing_token:job.fencing_token};
    assert.ok((await call("yt_local_start",{...lease,operation:"native",request_id:"wrong-op"})).isError);
    assert.ok((await call("yt_local_start",{...lease,operation:"download",request_id:"path-denied",path:"arbitrary"})).isError);
    assert.ok((await call("yt_artifact_transfer",{...lease,method:"PUT",sha256:"a".repeat(64),size_bytes:100,artifact_type:"media"})).isError);
    await value("yt_task_release",lease);
    const asr=(await value("yt_task_claim",{video_id:fixtures[3]!.job_key,expected_stage:"TRANSCRIPTION",agent_slot:1,request_id:"asr-claim"})).job;
    assert.equal(asr.stage,"TRANSCRIPTION");
    const asrLease={job_id:asr.job_id,agent_slot:1,fencing_token:asr.fencing_token};
    assert.ok((await call("yt_local_start",{...asrLease,operation:"asr-complete",request_id:"review-required"})).isError);
    assert.ok((await call("yt_stage_advance",asrLease)).isError);
    await value("yt_checkpoint",{...asrLease,status:"REVIEW_REQUIRED",progress:"Synthetic recovery fixture"});
    assert.ok((await call("yt_task_recovery_claim",{job_id:asr.job_id,expected_status:"REVIEW_REQUIRED",agent_slot:1,request_id:"missing-stage"})).isError);
    assert.equal((await value("yt_task_recovery_claim",{job_id:asr.job_id,expected_status:"REVIEW_REQUIRED",expected_stage:"DOWNLOAD",agent_slot:1,request_id:"wrong-recovery-stage"})).job,null);
    const recovered=(await value("yt_task_recovery_claim",{job_id:asr.job_id,expected_status:"REVIEW_REQUIRED",expected_stage:"TRANSCRIPTION",agent_slot:1,request_id:"recover-asr"})).job;
    assert.equal(recovered.job_id,asr.job_id);
    assert.ok(recovered.fencing_token>asr.fencing_token);
    await value("yt_task_release",{job_id:asr.job_id,agent_slot:1,fencing_token:recovered.fencing_token});
  }finally{await close(gateway);await close(cloud);await close(coordinator);rmSync(root,{recursive:true,force:true});}
});
test("V5 recovery receipt and review template use the current fenced registered candidate",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-recovery-contract-")),dbPath=join(root,"state.sqlite3"),artifacts=join(root,"artifacts");
  const oldCache=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=join(root,"cache");
  const credential=random(),key=random(),now=Date.now(),workerId="muse-recovery-fixture";
  const media=hash("fixture-media"),original=hash("original-transcript"),corrected=hash("corrected-transcript");
  const raw="1\n00:00:00,000 --> 00:00:02,000\nHello world.\n\u4f60\u597d\u4e16\u754c\n\n2\n00:00:02,000 --> 00:00:04,000\nSee you.\n\u518d\u898b\n";
  const sub=hash(raw);
  const cp={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),quality_pipeline_version:3,hashes:{media},v3_preflight:{duration_ms:4000,media_sha256:media},v3_transcript_path:"ASR",v3_full_asr:{sha256:corrected},v3_original_asr_candidate:original};
  const db=openCoordinatorDatabase(dbPath);
  registerWorkflow(db,{workflow_id:"bbc-pipeline-v1",version:"1.0",stages:[{id:"SUBTITLE_GENERATION"},{id:"SUBTITLE_REVIEW"}]});
  issueWorker(db,{worker_id:workerId,device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"linux",capabilities:["bbc.pipeline"]},now,credential);
  createJobs(db,"bbc-pipeline-v1",[{job_key:"recover0001",title:"Recovery fixture",stage:"SUBTITLE_GENERATION",checkpoint:cp}],now);db.close();
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:artifacts,adminToken:random()});
  const upstream=await listen(coordinator),gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableExecution:true,enableCompletion:true,localRuntime:true}),base=await listen(gateway);
  try{
    const rpc=client(base,key),call=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const x=await call(name,args);assert.equal(x.isError??false,false,JSON.stringify(x));return x.structuredContent;};
    const j=(await value("yt_task_claim",{video_id:"recover0001",expected_stage:"SUBTITLE_GENERATION",agent_slot:1,request_id:"initial"})).job;
    const lease={job_id:j.job_id,fencing_token:j.fencing_token,agent_slot:1};
    const evidence=[{artifact_sha256:sub,artifact_type:"bilingual_srt_candidate",reason:"Fixture evidence was actually validated"}],resolution="Fixture correction resolves the original problem";
    assert.equal((await call("yt_recovery_review_submit",{...lease,evidence,resolution})).structuredContent.code,"MUSE_RECOVERY_LEASE_REQUIRED");
    const d=openCoordinatorDatabase(dbPath);try{
      const dir=join(artifacts,sub.slice(0,2));mkdirSync(dir,{recursive:true});writeFileSync(join(dir,sub),raw);
      registerArtifact(d,j.job_id,{worker_id:workerId,fencing_token:j.fencing_token},{sha256:sub,size_bytes:Buffer.byteLength(raw),artifact_type:"bilingual_srt_candidate",dependency_hash:media,storage_key:sub.slice(0,2)+"/"+sub});
    }finally{d.close();}
    const t=await value("yt_semantic_review_template",{...lease,candidate_sha256:sub,limit:1});
    assert.equal(t.hashes.transcript,corrected);assert.equal(t.review_draft.rows[0].disposition,null);assert.equal(t.review_draft.rows[0].rationale,"");assert.equal(t.review_draft.context_review,"");assert.equal(t.total_rows,2);assert.equal(t.rows[0].id,"1");assert.equal(t.next_offset,1);
    const t2=await value("yt_semantic_review_template",{...lease,candidate_sha256:sub,offset:1,limit:1});assert.equal(t2.rows[0].id,"2");assert.equal(t2.next_offset,null);
    const c=translationReviewContract(cp,sub,raw);
    assert.deepEqual([...t.rows,...t2.rows],c.rows);
    const review={schema:t.schema,kind:t.kind,hashes:t.hashes,context_review:"Synthetic reviewed context",rows:c.rows.map(x=>({...x,disposition:"accepted",rationale:"Synthetic reviewed cue rationale"}))};
    assert.equal(checkReview(review,c.kind,c.hashes,c.rows).reviewed_count,2);
    assert.throws(()=>checkReview({...review,hashes:{...review.hashes,transcript:original}},c.kind,c.hashes,c.rows),/INCOMPLETE_HASHES/);
    assert.throws(()=>checkReview({...review,rows:[{...review.rows[0],sha256:hash("wrong")},review.rows[1]]},c.kind,c.hashes,c.rows),/ROW_SHA/);
    const lc=learningReviewContract({...cp,hashes:{media,subtitle:sub}},hash("learning"),{summary:{text:"fixture"},sentences:[{sentenceId:"s0"}],items:[{itemId:"i0"}]});
    assert.deepEqual(lc.rows.map(x=>x.id),["summary","sentence:s0","item:i0"]);
    await value("yt_checkpoint",{...lease,status:"REVIEW_REQUIRED",progress:"Fixture held for recovery"});
    const recovered=(await value("yt_task_recovery_claim",{job_id:j.job_id,expected_stage:"SUBTITLE_GENERATION",expected_status:"REVIEW_REQUIRED",agent_slot:1,request_id:"recover"})).job;
    const current={...lease,fencing_token:recovered.fencing_token};
    assert.equal((await value("yt_task_get",current)).job.recovery_status,"REVIEW_REQUIRED");
    assert.ok((await call("yt_recovery_review_submit",{...lease,resolution,evidence})).isError);
    assert.equal((await call("yt_recovery_review_submit",{...current,resolution,evidence:[{...evidence[0],artifact_sha256:hash("unknown")}]})).structuredContent.code,"MUSE_RECOVERY_EVIDENCE_ARTIFACT_NOT_REGISTERED");
    const reviewBytes=Buffer.from(JSON.stringify(review)),reviewSha=createHash("sha256").update(reviewBytes).digest("hex");
    const rd=openCoordinatorDatabase(dbPath);try{
      const dir=join(artifacts,reviewSha.slice(0,2));mkdirSync(dir,{recursive:true});writeFileSync(join(dir,reviewSha),reviewBytes);
      registerArtifact(rd,j.job_id,{worker_id:workerId,fencing_token:recovered.fencing_token},{sha256:reviewSha,size_bytes:reviewBytes.length,artifact_type:"muse_translation_review",dependency_hash:sub,storage_key:reviewSha.slice(0,2)+"/"+reviewSha});
    }finally{rd.close();}
    async function complete(request_id:string){
      const args={...current,request_id,candidate_sha256:sub,review_sha256:reviewSha};
      let state=await value("yt_completion_start",args);
      for(let i=0;i<100&&state.state==="RUNNING";i++){await delay(20);state=await value("yt_completion_status",{...current,request_id});}
      return state;
    }
    const blocked=await complete("before-recovery-receipt");
    assert.equal(blocked.state,"FAILED");assert.match(blocked.error_code,/RECOVERY_EVIDENCE_REQUIRED/);
    const receipt=await value("yt_recovery_review_submit",{...current,resolution,evidence});
    assert.equal(receipt.receipt_type,"recovery_review");
    assert.equal((await value("yt_recovery_review_submit",{...current,resolution,evidence})).receipt_id,receipt.receipt_id);
    const after=openCoordinatorDatabase(dbPath);try{
      const row=after.prepare("SELECT fencing_token,payload_json FROM coordinator_quality_receipts WHERE receipt_id=?").get(receipt.receipt_id) as {fencing_token:number;payload_json:string};
      assert.equal(row.fencing_token,recovered.fencing_token);assert.equal(JSON.parse(row.payload_json).resolved,true);

    }finally{after.close();}
    const completed=await complete("after-recovery-receipt");
    assert.equal(completed.state,"FINISHED",JSON.stringify(completed));assert.equal(completed.result.job.stage,"SUBTITLE_REVIEW");
  }finally{await close(gateway);await close(coordinator);if(oldCache===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=oldCache;rmSync(root,{recursive:true,force:true});}
});

test("local invocation accepts only canonical video IDs and isolates subprocess configuration",()=>{
  const now=Date.now(),checkpoint={source_channel_id:BBC_CHANNEL_ID,published_at:new Date(now).toISOString(),quality_pipeline_version:3};
  const job={workflow_id:"bbc-pipeline-v1",job_key:"loc00000001",stage:"TRANSCRIPTION",status:"RUNNING",lease_owner:"local",checkpoint};
  assert.equal(assertLocalJob(job,"local","TRANSCRIPTION",now),checkpoint);
  assert.throws(()=>assertLocalJob(job,"other","TRANSCRIPTION",now),/MUSE_LOCAL_ACTIVE_TODAY_JOB_REQUIRED/);
  assert.throws(()=>assertLocalJob({...job,checkpoint:{...checkpoint,quality_pipeline_version:2}},"local","TRANSCRIPTION",now),/MUSE_LOCAL_V3_REQUIRED/);
  const args=downloadInvocation("loc00000001",join(tmpdir(),"media"),join(tmpdir(),"result.json"));
  assert.ok(args.includes("https://www.youtube.com/watch?v=loc00000001"));
  assert.ok(args.includes("--full-decode"));assert.ok(!args.includes("--cookies"));assert.ok(!args.includes("--progress"));
  assert.throws(()=>downloadInvocation("/bad-input!",tmpdir(),join(tmpdir(),"result.json")),/MUSE_LOCAL_DOWNLOAD_ARGUMENT_INVALID/);
  assert.deepEqual(localChildEnvironment({PATH:"fixture",PYTHON_PATH:"python",BBC_WORKFLOW_WORKER_TOKEN:"synthetic",MUSE_WORKER_CREDENTIAL_FILE:"synthetic",FIREBASE_KEY:"synthetic"}),{PATH:"fixture",PYTHON_PATH:"python"});
});

test("P0.2 gateway derives correction dependencies and rejects conflicts; freeze contract follows actual path",()=>{
  const original=hash("original"),revised=hash("revised"),correction=hash("correction");
  const job={stage:"TRANSCRIPTION",checkpoint:{v3_transcript_path:"ASR",v3_full_asr:{sha256:original}}};
  assert.equal(correctionRegistrationDependency(job,correction),original);
  assert.equal(correctionRegistrationDependency(job,correction,original),original);
  assert.throws(()=>correctionRegistrationDependency(job,correction,revised),/MUSE_CORRECTION_DEPENDENCY_MISMATCH/);
  assert.throws(()=>correctionRegistrationDependency({...job,stage:"SUBTITLE_REVIEW"},correction),/MUSE_CORRECTION_DEPENDENCY_MISMATCH/);
  const saved={...job,checkpoint:{...job.checkpoint,v3_full_asr:{sha256:revised},v3_transcript_correction:{sha256:correction,original_sha256:original,revised_sha256:revised}}};
  assert.equal(correctionRegistrationDependency(saved,correction),original);
  assert.throws(()=>correctionRegistrationDependency(saved,correction,revised),/MUSE_CORRECTION_DEPENDENCY_MISMATCH/);
  for(const path of ["ASR","PUBLISHER"]){
    const contract=subtitleDecisionContract({stage:"SUBTITLE_REVIEW",checkpoint:{v3_transcript_path:path}});
    assert.ok(contract);
    assert.equal(contract.required_coverage_fields[0],path==="ASR"?"full_audio_comparison":"complete_source_caption_with_sampled_audio");
    assert.equal(contract.comparison_artifact_type,path==="ASR"?"v3_full_comparison":"v3_publisher_comparison");
    assert.equal(contract.required_coverage_fields.length,4);
  }
  assert.equal(subtitleDecisionContract(job),undefined);
});

test("ASR review template shares the completion contract and rejects stale or partial candidates",()=>{
  const media=hash("media"),transcript=hash("asr");
  const cp={hashes:{media},v3_transcript_path:"ASR",v3_full_asr:{sha256:transcript,media_sha256:media,decoded_coverage:"full"}};
  const value={media_sha256:media,decoded_coverage:"full",segments:[{start_ms:0,end_ms:1000,text:"One"}]};
  const c=asrReviewContract(cp,transcript,value);
  assert.deepEqual(c.hashes,{media,transcript});
  assert.deepEqual(c.rows,[{id:"segment:0",sha256:hashCanonical(value.segments[0])}]);
  assert.throws(()=>asrReviewContract(cp,hash("stale"),value),/ASR_CANDIDATE_INVALID/);
  assert.throws(()=>asrReviewContract(cp,transcript,{...value,decoded_coverage:"partial"}),/ASR_CANDIDATE_INVALID/);
});

test("execution recovery guidance is bounded and never auto-selects full ASR",async()=>{
 for(const code of ["BBC_COORDINATOR_UNAVAILABLE","COORDINATOR_LEASE_LOST"])assert.equal(executionRecovery(code).next_action,"RECONCILE_BEFORE_RETRY");
 assert.equal(executionRecovery("MUSE_SEMANTIC_REVIEW_BLOCKED").next_action,"REFRESH_REVIEW_TEMPLATE");
 assert.equal(executionRecovery("MUSE_COORDINATOR_UPGRADE_REQUIRED").next_action,"CHECK_APPROVED_RUNTIME");
 assert.equal(executionRecovery("UNRECOGNIZED").retry_budget,0);
 const registry=new ExecutionRegistry();
 registry.start("failed","job",{},async()=>{throw Error("BBC_COORDINATOR_UNAVAILABLE");});
 await delay(10);
 const failed=registry.status("failed");
 assert.equal(failed.state,"FAILED");assert.equal(failed.recovery?.next_action,"RECONCILE_BEFORE_RETRY");assert.equal(failed.recovery?.automatic_full_asr,false);
});

test("runtime identity binds revision metadata to actual compiled bytes and reports unknown when stale",()=>{
  const read=(name:string)=>Buffer.from(name);
  const first=loadRuntimeIdentity(read);
  assert.equal(first.revision,null);assert.ok(first.runtime_sha256);
  const stamp=Buffer.from(JSON.stringify({schema_version:1,revision:"a".repeat(40),runtime_sha256:first.runtime_sha256}));
  assert.equal(loadRuntimeIdentity(name=>name==="muse-build-metadata.json"?stamp:read(name)).revision,"a".repeat(40));
  assert.equal(loadRuntimeIdentity(name=>name==="muse-build-metadata.json"?stamp:name==="muse/gateway.js"?Buffer.from("changed"):read(name)).revision,null);
  assert.equal(runtimeCompatibility({muse_today_claim_policy:2},{localRuntime:true}).status,"INCOMPATIBLE");
  assert.equal(runtimeCompatibility({muse_today_claim_policy:2,muse_semantic_claim_policy:1},{localRuntime:true}).status,"COMPATIBLE");
});

test("original material: gateway create, source list, artifact register, classification skips transcription, reclaim",async()=>{
  const root=mkdtempSync(join(tmpdir(),"muse-original-")),dbPath=join(root,"state.sqlite3"),artifacts=join(root,"artifacts");
  const credential=random(),key=random(),now=Date.now(),workerId="muse-original-fixture";
  const db=openCoordinatorDatabase(dbPath);registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
  issueWorker(db,{worker_id:workerId,device_id:"muse-vm",runtime_id:"muse",session_id:"session",instance_id:"instance",platform:"win32",capabilities:["bbc.pipeline"]},now,credential);
  db.close();
  const taxonomyHash=hash("taxonomy");
  const publisher=createServer((req,res)=>{if(req.url==="/api/v1/categories"){res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({root:"英文學習",categories:["生活與文化"],taxonomy_hash:taxonomyHash,aliases:{}}));return;}res.writeHead(404).end();});
  const publisherBase=await listen(publisher);
  const coordinator=createCoordinatorServer({databasePath:dbPath,artifactDirectory:artifacts,adminToken:random(),publisherBaseUrl:publisherBase,publisherToken:"p".repeat(48)});
  const upstream=await listen(coordinator);
  const gateway=createMuseGateway({coordinatorBase:upstream,workerId,workerCredential:credential,clientKeySha256:hash(key),allowedHost:host,enableLeaseWrites:true,enablePipelineTools:true,enableExecution:true,enableCompletion:true,localRuntime:true});
  const base=await listen(gateway);
  try{
    const rpc=client(base,key);
    const tool=async(name:string,args:unknown={})=>(await rpc("tools/call",{name,arguments:args})).body.result;
    const value=async(name:string,args:unknown={})=>{const r=await tool(name,args);assert.equal(r.isError??false,false,JSON.stringify(r));return r.structuredContent;};
    const tools=(await rpc("tools/list",{})).body.result.tools.map((t:any)=>t.name);
    for(const name of ["yt_original_create","yt_original_claim","yt_source_list","yt_schedule_status","yt_gemini_original_request","yt_gemini_original_status","authentic_source_list","authentic_claim","authentic_status"])assert.ok(tools.includes(name),name);
    const sources=await value("yt_source_list");
    assert.ok(sources.sources.length>=16);assert.ok(sources.sources.some((s:any)=>s.sourceId==="voa-rss-1689"&&s.agent_usable===true&&s.authentic_sources?.some((a:any)=>a.agent_usable)));
    assert.ok(Array.isArray((await value("yt_schedule_status")).schedules??[]));
    const script=Buffer.from(JSON.stringify({segments:[{en:"Hello from an original lesson.",zh:"原創教材你好。"},{en:"Let us practice together.",zh:"一起練習。"}]}));
    const media=Buffer.from("fixture-media-bytes");
    const scriptSha=createHash("sha256").update(script).digest("hex"),mediaSha=createHash("sha256").update(media).digest("hex");
    const created=await value("yt_original_create",{request_id:"orig-e2e-1",agent_slot:1,title:"Original fixture lesson",level:"A2",script_sha256:scriptSha,media_sha256:mediaSha,media_size_bytes:media.length,media_duration_ms:8000,rights:{script:"original",voice:"tts",tts_provider:"fixture",voice_license:"authorized_by_owner_for_test"}});
    const job=created.job;assert.equal(job.stage,"CLASSIFICATION");assert.equal(job.lease_owner,workerId);
    const access={job_id:job.job_id,agent_slot:1,fencing_token:job.fencing_token};
    const list=await value("yt_task_list",{limit:20});
    assert.ok(list.jobs.some((j:any)=>j.job_id===job.job_id&&j.source_type==="original"),JSON.stringify(list));
    // Seed artifact bytes in coordinator storage, then register through gateway tools.
    for(const bytes of [script,media]){const sha=createHash("sha256").update(bytes).digest("hex");mkdirSync(join(artifacts,sha.slice(0,2)),{recursive:true});writeFileSync(join(artifacts,sha.slice(0,2),sha),bytes);}
    const ticket=await value("yt_artifact_transfer",{...access,method:"PUT",sha256:scriptSha,size_bytes:script.length,artifact_type:"original_script"});
    assert.ok(ticket.url);
    await value("yt_artifact_register",{...access,sha256:scriptSha,size_bytes:script.length,artifact_type:"original_script"});
    await value("yt_artifact_register",{...access,sha256:mediaSha,size_bytes:media.length,artifact_type:"original_media",dependency_hash:scriptSha});
    const listed=await value("yt_artifact_list",access);
    assert.equal(listed.artifacts.length,2);
    // Classification completion must skip TRANSCRIPTION for original jobs.
    let state=await value("yt_completion_start",{...access,request_id:"orig-class",category:"生活與文化",taxonomy_hash:taxonomyHash,reason:"Original fixture classification"});
    for(let i=0;i<100&&state.state==="RUNNING";i++){await delay(100);state=await value("yt_completion_status",{...access,request_id:"orig-class"});}
    assert.equal(state.state,"FINISHED",JSON.stringify(state));
    assert.equal(state.result.job.stage,"SUBTITLE_GENERATION",JSON.stringify(state.result));
    // Reclaim after advance/release through the dedicated original claim tool.
    const claimed=await value("yt_original_claim",{request_id:"orig-claim-1",script_sha256:scriptSha,agent_slot:1,expected_stage:"SUBTITLE_GENERATION"});
    assert.equal(claimed.job.job_id,job.job_id);assert.equal(claimed.job.stage,"SUBTITLE_GENERATION");
    const access2={job_id:job.job_id,agent_slot:1,fencing_token:claimed.job.fencing_token};
    assert.equal((await value("yt_task_get",access2)).job.stage,"SUBTITLE_GENERATION");
    // Rights fail-closed still enforced at gateway/coordinator boundary.
    const bad=await tool("yt_original_create",{request_id:"orig-e2e-bad",agent_slot:1,title:"Bad rights",level:"A2",script_sha256:hash("other-script"),media_sha256:mediaSha,media_size_bytes:media.length,media_duration_ms:8000,rights:{script:"copied",voice:"tts"}});
    assert.equal(bad.isError,true);
  }finally{await close(gateway);await close(coordinator);await close(publisher);rmSync(root,{recursive:true,force:true});}
});

test("original subtitle decision contract requires complete script comparison coverage",()=>{
  const media="a".repeat(64),subtitle="b".repeat(64),comparison="c".repeat(64),script="d".repeat(64);
  const job={job_key:"orig-"+script,stage:"SUBTITLE_REVIEW",checkpoint:{source_type:"original",v3_transcript_path:"ORIGINAL",original:{script_sha256:script,media_sha256:media,material_id:"orig_"+script.slice(0,16),business_date:"2026-12-21",rights:{script:"original",voice_license:"authorized"}},hashes:{media,subtitle},v3_comparison:{sha256:comparison,coverage:"complete_original_script"}}};
  const contract=subtitleDecisionContract(job as never);
  assert.ok(contract);
  assert.equal(contract.transcript_path,"ORIGINAL");
  assert.equal(contract.required_coverage_fields[0],"complete_original_script_comparison");
  assert.equal(contract.comparison_artifact_type,"v3_original_comparison");
});
