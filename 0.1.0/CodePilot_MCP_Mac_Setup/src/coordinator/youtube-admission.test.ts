import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {openCoordinatorDatabase,registerWorkflow,issueWorker,beginBbcDiscoverySweep,finishBbcDiscoverySweep,createJobs,claimNextJob,reportCheckpoint,getJob,renewLease} from "./store.js";
import {BBC_COORDINATOR_WORKFLOW,discoverRemote,type RemoteConfig} from "./bbc-client.js";
import {createCoordinatorServer} from "./server.js";
import {randomBytes} from "node:crypto";
import {readDiscoveryRegistry,updateDiscoveryRegistry} from "./discovery-registry.js";
import {updateYoutubeAdmission,updateYoutubeAdmissionBatch,listYoutubeAdmission,productionYoutubeChannels,youtubeJobAdmissionAllowed,youtubeCandidateAllowed} from "./youtube-admission.js";
import {YOUTUBE_CHANNELS} from "./bbc-retention.js";
const NOW=Date.parse("2026-12-15T15:59:50Z"),NEXT=NOW+20000,flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
const channel="UC83jt4dlz1Gjl58fzQrrKZg",other="UCknLrEdhRCp1aegoMqRaCZg";
function item(n:number,when=NOW,channelId=channel){
 return {job_key:"Video"+String(n).padStart(6,"0"),title:"Synthetic permission fixture "+n,checkpoint:{source_channel_id:channelId,published_at:new Date(when).toISOString()}};
}
function grant(n:number,revision=0,enabled=true,validUntil=NEXT+86400000,channelId=channel){
 return {videoId:item(n).job_key,channelId,expectedRevision:revision,enabled,validUntil:new Date(validUntil).toISOString(),scope:"private_audio_subtitle_learning",evidenceUrl:"https://example.org/fixture-permission",evidence:"SYNTHETIC TEST ONLY: platform and rights holder permission fixture; not valid media rights."};
}
function setup(){
 const root=mkdtempSync(join(tmpdir(),"youtube-admission-")),path=join(root,"db.sqlite"),db=openCoordinatorDatabase(path);
 registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,NOW);
 for(const id of ["worker-one","worker-two"])issueWorker(db,{worker_id:id,device_id:id,runtime_id:"fixture",session_id:"fixture",instance_id:id,platform:"win32",capabilities:["bbc.pipeline"]},NOW);
 return {db,path,close(){db.close();rmSync(root,{recursive:true,force:true});}};
}
function create(f:ReturnType<typeof setup>,items:ReturnType<typeof item>[],now=NOW,worker="worker-one"){
 const sweep=beginBbcDiscoverySweep(f.db,worker,1,now);
 assert.ok(sweep.acquired&&sweep.sweep_id);
 try{return createJobs(f.db,flow,items,now,{sweep_id:sweep.sweep_id,worker_id:worker,agent_slot:1},true,undefined,worker);}
 finally{finishBbcDiscoverySweep(f.db,worker,1,sweep.sweep_id,false,now+1);}
}
test("source approval alone does not admit media, explicit grant binds identity and source probe",()=>{
 const f=setup();try{
  assert.equal(productionYoutubeChannels(f.db,NOW).length,4);
  assert.equal(create(f,[item(1)]).jobs.length,0);
  updateYoutubeAdmission(f.db,grant(1),NOW);
  const channels=productionYoutubeChannels(f.db,NOW);
  assert.equal(channels.length,5);const c=channels.find(c=>c.id===channel)!;
  assert.equal(youtubeCandidateAllowed(c,item(1).checkpoint,item(1).job_key,NOW,3),true);
  assert.equal(youtubeCandidateAllowed(c,item(2).checkpoint,item(2).job_key,NOW,3),false);
  assert.equal(create(f,[item(1,NOW,other)]).jobs.length,0);
  assert.equal(createJobs(f.db,flow,[item(1)],NOW,undefined,true).jobs.length,0);
  const made=create(f,[{...item(1),checkpoint:{...item(1).checkpoint,source_url:"https://example.org/invalid",v3_caption_hint:{status:"READY"},hashes:{media:"f".repeat(64)}}} as ReturnType<typeof item>]);assert.equal(made.newly_created_job_keys.length,1);
  assert.equal(made.jobs[0]?.checkpoint.source_url,"https://www.youtube.com/watch?v="+item(1).job_key);
  assert.equal(made.jobs[0]?.checkpoint.v3_caption_hint,undefined);
  assert.equal(made.jobs[0]?.checkpoint.hashes,undefined);
  assert.equal(claimNextJob(f.db,"worker-one",flow,300000,NOW+2,item(1).job_key),null);
  const job=claimNextJob(f.db,"worker-one",flow,300000,NOW+2,item(1).job_key,1,undefined,undefined,false,undefined,false,false,false,true)!;
  const lease={worker_id:"worker-one",fencing_token:job.fencing_token};
  assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,{stage:"DISCOVERY",status:"RUNNING",patch:{source_url:"https://example.org/invalid"}},NOW+3),/SOURCE_URL_IMMUTABLE/);
  assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,{stage:"DISCOVERY",status:"PENDING"},NOW+3),/SOURCE_PROBE_REQUIRED/);
  assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,{stage:"DISCOVERY",status:"PENDING",patch:{v3_caption_hint:{status:"READY",video_id:job.job_key,channel_id:other}}},NOW+3),/SOURCE_PROBE_REQUIRED/);
  reportCheckpoint(f.db,job.job_id,lease,{stage:"DISCOVERY",status:"PENDING",patch:{v3_caption_hint:{status:"READY",video_id:job.job_key,channel_id:channel}}},NOW+3);
  assert.equal(getJob(f.db,job.job_id)?.stage,"DOWNLOAD");
 }finally{f.close();}
});
test("one batch enables reviewed videos across sources and rolls back grants and audit on any error",()=>{
 const f=setup();try{
  const auditCount=()=> (f.db.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_admission_audit").get() as {n:number}).n;
  const first=grant(1),second=grant(2,0,true,NEXT+86400000,other);
  assert.throws(()=>updateYoutubeAdmissionBatch(f.db,{entries:[first,{...second,expectedRevision:1}]},NOW),/REVISION_CONFLICT/);
  assert.deepEqual(listYoutubeAdmission(f.db),[]);
  assert.equal(auditCount(),0);
  assert.throws(()=>updateYoutubeAdmissionBatch(f.db,{entries:[first,{...second,videoId:first.videoId}]},NOW),/DUPLICATE/);
  assert.throws(()=>updateYoutubeAdmissionBatch(f.db,{entries:[first,{...second,validUntil:new Date(NOW).toISOString()}]},NOW),/EVIDENCE_INVALID/);
  assert.equal(auditCount(),0);
  const result=updateYoutubeAdmissionBatch(f.db,{entries:[first,second]},NOW);
  assert.deepEqual(result.entries.map(entry=>[entry.video_id,entry.channel_id]),[[first.videoId,channel],[second.videoId,other]]);
  assert.equal(auditCount(),2);
  const channels=productionYoutubeChannels(f.db,NOW);
  assert.equal(channels.length,6);
  const c=channels.find(c=>c.id===channel)!;
  assert.equal(youtubeCandidateAllowed(c,item(3).checkpoint,item(3).job_key,NOW,3),false);
  assert.throws(()=>updateYoutubeAdmissionBatch(f.db,{entries:[{...first,expectedRevision:1,enabled:false},second]},NOW),/REVISION_CONFLICT/);
  assert.equal(auditCount(),2);
  assert.equal(productionYoutubeChannels(f.db,NOW).length,6);
 }finally{f.close();}
});
test("cumulative quota across sweeps, workers, database connections and Taipei day boundary",()=>{
 const f=setup();try{
  for(let n=1;n<=4;n++)updateYoutubeAdmission(f.db,grant(n),NOW);
  const r=readDiscoveryRegistry(f.db);updateDiscoveryRegistry(f.db,{expectedRevision:r.revision,sources:r.sources.map(s=>s.sourceId==="cna"?{...s,dailyQuota:2}:s)},NOW);
  assert.equal(create(f,[item(1),item(2),item(3)]).newly_created_job_keys.length,2);
  const db2=openCoordinatorDatabase(f.path);
  try{
   const otherFixture={...f,db:db2};
   assert.equal(create(otherFixture,[item(1),item(3)],NOW+3,"worker-two").newly_created_job_keys.length,0);
   assert.equal((db2.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_daily_admission").get() as {n:number}).n,2);
   assert.equal(create(otherFixture,[item(3,NEXT)],NEXT,"worker-two").newly_created_job_keys.length,1);
   assert.equal((db2.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_daily_admission").get() as {n:number}).n,3);
  }finally{db2.close();}
 }finally{f.close();}
});
test("expiration, revocation, registry disable and stale approval fail closed",()=>{
 const f=setup();try{
  updateYoutubeAdmission(f.db,grant(1,0,true,NOW+5000),NOW);
  assert.throws(()=>updateYoutubeAdmission(f.db,grant(1),NOW),/REVISION_CONFLICT/);
  assert.throws(()=>updateYoutubeAdmission(f.db,grant(1,1,true,NEXT+86400000,other),NOW),/IDENTITY_CONFLICT/);
  const made=create(f,[item(1)]).jobs[0]!;
  assert.equal(youtubeJobAdmissionAllowed(f.db,made.job_id,made.job_key,channel,NOW+5000),false);
  assert.equal(claimNextJob(f.db,"worker-one",flow,300000,NOW+5001,made.job_key,1,undefined,undefined,false,undefined,false,false,false,true),null);
  updateYoutubeAdmission(f.db,grant(1,1,true),NOW+6000);
  const job=claimNextJob(f.db,"worker-one",flow,300000,NOW+6001,made.job_key,1,undefined,undefined,false,undefined,false,false,false,true)!;
  updateYoutubeAdmission(f.db,grant(1,2,false),NOW+6002);
  assert.throws(()=>reportCheckpoint(f.db,job.job_id,{worker_id:"worker-one",fencing_token:job.fencing_token},{stage:"DISCOVERY",status:"RUNNING"},NOW+6003),/ADMISSION_REQUIRED/);
  assert.equal(youtubeJobAdmissionAllowed(f.db,made.job_id,made.job_key,channel,NOW+6003),false);
  assert.throws(()=>renewLease(f.db,job.job_id,{worker_id:"worker-one",fencing_token:job.fencing_token},300000,NOW+6003),/ADMISSION_REQUIRED/);
  updateYoutubeAdmission(f.db,grant(2),NOW+6004);
  const r=readDiscoveryRegistry(f.db);updateDiscoveryRegistry(f.db,{expectedRevision:r.revision,sources:r.sources.map(s=>s.sourceId==="cna"?{...s,enabled:false}:s)},NOW+6005);
  assert.equal(productionYoutubeChannels(f.db,NOW+6006).length,4);
  assert.equal(create(f,[item(2)],NOW+6007,"worker-two").newly_created_job_keys.length,0);
 }finally{f.close();}
});

test("HTTP admin approval and discovery negotiation admit only the exact cleared video",async()=>{
 const root=mkdtempSync(join(tmpdir(),"youtube-admission-http-")),path=join(root,"db.sqlite"),admin=randomBytes(32).toString("hex");
 const server=createCoordinatorServer({databasePath:path,artifactDirectory:join(root,"artifacts"),adminToken:admin});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const baseUrl="http://127.0.0.1:"+addr.port,url=baseUrl+"/api/v1/admin/youtube-admission",headers={"content-type":"application/json","x-coordinator-admin-token":admin};
  const registered=await fetch(baseUrl+"/api/v1/admin/workflows",{method:"POST",headers,body:JSON.stringify(BBC_COORDINATOR_WORKFLOW)});assert.equal(registered.status,201);
  const now=Date.now(),proof=grant(1,0,true,now+86400000);
  const update=(value:unknown,auth:Record<string,string>)=>fetch(url,{method:"PUT",headers:{"content-type":"application/json",...auth},body:JSON.stringify(value)});
  assert.equal((await update(proof,{})).status,401);
  assert.equal((await update(proof,headers)).status,200);
  assert.equal((await update(proof,headers)).status,409);
  const batch=(entries:unknown[],auth:Record<string,string>)=>fetch(url+"/batch",{method:"PUT",headers:{"content-type":"application/json",...auth},body:JSON.stringify({entries})});
  const otherProof=grant(2,0,true,now+86400000,other);
  assert.equal((await batch([otherProof],{})).status,401);
  assert.equal((await batch([otherProof,{...proof,enabled:false}],headers)).status,409);
  const unchanged=await (await fetch(url,{headers})).json() as {entries:{video_id:string}[]};
  assert.deepEqual(unchanged.entries.map(e=>e.video_id),[proof.videoId]);
  assert.equal((await batch([otherProof],headers)).status,200);
  const r=await fetch(baseUrl+"/api/v1/admin/workers",{method:"POST",headers:{...headers,"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify({worker_id:"admission-http",device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"win32",capabilities:["bbc.pipeline"]})});
  assert.equal(r.status,201);const issued=await r.json() as any;
  const remote:RemoteConfig={baseUrl,workerId:"admission-http",token:issued.token,timeoutMs:30000};
  const found=await discoverRemote(remote,5,(c,_limit,_start)=>({raw_count:2,entries:[1,2].map(n=>({id:item(n).job_key,title:"Synthetic candidate "+n,source_url:"https://www.youtube.com/",source_channel_id:c.id,published_at:new Date(now).toISOString()}))}),channel);
  assert.deepEqual(found.new_video_ids,[item(1).job_key]);
  const db=openCoordinatorDatabase(path);try{
   assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_daily_admission").get() as {n:number}).n,1);
   assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs").get() as {n:number}).n,1);
  }finally{db.close();}
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});}
});
