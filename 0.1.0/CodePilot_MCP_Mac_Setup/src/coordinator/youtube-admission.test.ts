import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {
  openCoordinatorDatabase,registerWorkflow,issueWorker,beginBbcDiscoverySweep,finishBbcDiscoverySweep,
  createJobs,claimNextJob,reportCheckpoint,getJob,renewLease,
  createDynamicSchedule,tickDynamicSchedules,claimDueAutonomousRun,admitAutonomousRun,claimPublication,
} from "./store.js";
import {BBC_COORDINATOR_WORKFLOW,discoverRemote,listRemote,type RemoteConfig} from "./bbc-client.js";
import {createCoordinatorServer} from "./server.js";
import {randomBytes} from "node:crypto";
import {readDiscoveryRegistry,updateDiscoveryRegistry} from "./discovery-registry.js";
import {updateYoutubeAdmission,productionYoutubeChannels,youtubeJobAdmissionAllowed,youtubeCandidateAllowed} from "./youtube-admission.js";
import {BBC_CHANNEL_ID,YOUTUBE_CHANNELS} from "./bbc-retention.js";
const NOW=Date.parse("2026-12-15T15:59:50Z"),NEXT=NOW+20000,flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
const channel="UC83jt4dlz1Gjl58fzQrrKZg",other="UCknLrEdhRCp1aegoMqRaCZg";
function item(n:number,when=NOW,channelId=channel){
 return {job_key:"Video"+String(n).padStart(6,"0"),title:"Channel fixture "+n,checkpoint:{source_channel_id:channelId,published_at:new Date(when).toISOString()}};
}
function channelGrant(channelId=channel,revision=0,enabled=true,extra:Record<string,unknown>={}){
 return {channelId,expectedRevision:revision,enabled,...extra};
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
test("channel-level confirmation admits eligible videos without per-video evidence while preserving worker safety checks",()=>{
 const f=setup();try{
  assert.equal(productionYoutubeChannels(f.db,NOW).length,4);
  assert.equal(create(f,[item(1)]).jobs.length,0);
  // Minimal channel-level confirmation: no videoId, no evidenceUrl, no evidence, no validUntil.
  const granted=updateYoutubeAdmission(f.db,channelGrant(),NOW);
  assert.equal(granted.valid_until_ms,null);
  assert.equal(granted.evidence_url,null);
  assert.equal(granted.scope,"production_learning");
  const channels=productionYoutubeChannels(f.db,NOW);
  assert.equal(channels.length,5);const c=channels.find(c=>c.id===channel)!;
  assert.equal(youtubeCandidateAllowed(c,item(1).checkpoint,item(1).job_key,NOW,3),true);
  assert.equal(youtubeCandidateAllowed(c,item(2).checkpoint,item(2).job_key,NOW,3),true);
  assert.equal(youtubeCandidateAllowed(c,{...item(2).checkpoint,live_status:"is_live"},item(2).job_key,NOW,3),false);
  assert.equal(create(f,[item(1,NOW,other)]).jobs.length,0);
  assert.equal(createJobs(f.db,flow,[item(1)],NOW,undefined,true).jobs.length,0);
  const made=create(f,[{...item(1),checkpoint:{...item(1).checkpoint,source_url:"https://example.org/invalid",v3_caption_hint:{status:"READY"},hashes:{media:"f".repeat(64)}}} as ReturnType<typeof item>,item(2)]);
  assert.equal(made.newly_created_job_keys.length,2);
  assert.equal(made.jobs[0]?.checkpoint.source_url,"https://www.youtube.com/watch?v="+item(1).job_key);
  assert.equal(made.jobs[0]?.checkpoint.v3_caption_hint,undefined);
  assert.equal(made.jobs[0]?.checkpoint.hashes,undefined);
  // Legacy clients without source_admission_protocol=1 are still excluded.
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
test("cumulative quota and dedup across sweeps, workers, database connections and Taipei day boundary",()=>{
 const f=setup();try{
  updateYoutubeAdmission(f.db,channelGrant(),NOW);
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
test("optional field validation, expiration, revocation, registry disable and publication gating fail closed",()=>{
 const f=setup();try{
  assert.throws(()=>updateYoutubeAdmission(f.db,channelGrant(channel,0,true,{evidenceUrl:"http://example.org/insecure"}),NOW),/EVIDENCE_INVALID/);
  assert.throws(()=>updateYoutubeAdmission(f.db,channelGrant(channel,0,true,{validUntil:new Date(NOW-1000).toISOString()}),NOW),/EVIDENCE_INVALID/);
  updateYoutubeAdmission(f.db,channelGrant(channel,0,true,{validUntil:new Date(NOW+5000).toISOString(),note:"Channel confirmed"}),NOW);
  assert.throws(()=>updateYoutubeAdmission(f.db,channelGrant(channel,0,true),NOW),/REVISION_CONFLICT/);
  const made=create(f,[item(1)]).jobs[0]!;
  // Synthetic publication row verifies channel-level publication claim check.
  f.db.prepare("INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,target_key,target_json,publication_generation,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'REQUESTED',?,?,?,?,?,?)")
    .run("pub-ch-1",made.job_id,"idem-ch-1","a".repeat(64),"b".repeat(64),"t-ch-1",JSON.stringify({project:"p",bucket:"b",uid:"u",material_id:"bbc_"+made.job_key}),1,NOW,NOW);
  assert.equal(youtubeJobAdmissionAllowed(f.db,made.job_id,made.job_key,channel,NOW+5000),false);
  assert.equal(claimNextJob(f.db,"worker-one",flow,300000,NOW+5001,made.job_key,1,undefined,undefined,false,undefined,false,false,false,true),null);
  assert.equal(claimPublication(f.db,"pub-owner",NOW+5001),null);
  updateYoutubeAdmission(f.db,channelGrant(channel,1,true,{validUntil:null}),NOW+6000);
  const claimedPub=claimPublication(f.db,"pub-owner",NOW+6001);
  assert.equal(claimedPub?.publication_id,"pub-ch-1");
  f.db.prepare("UPDATE coordinator_publications SET state='REQUESTED',publisher_owner=NULL,publisher_lease_until_ms=NULL WHERE publication_id='pub-ch-1'").run();
  const job=claimNextJob(f.db,"worker-one",flow,300000,NOW+6001,made.job_key,1,undefined,undefined,false,undefined,false,false,false,true)!;
  updateYoutubeAdmission(f.db,channelGrant(channel,2,false),NOW+6002);
  assert.throws(()=>reportCheckpoint(f.db,job.job_id,{worker_id:"worker-one",fencing_token:job.fencing_token},{stage:"DISCOVERY",status:"RUNNING"},NOW+6003),/ADMISSION_REQUIRED/);
  assert.equal(youtubeJobAdmissionAllowed(f.db,made.job_id,made.job_key,channel,NOW+6003),false);
  assert.throws(()=>renewLease(f.db,job.job_id,{worker_id:"worker-one",fencing_token:job.fencing_token},300000,NOW+6003),/ADMISSION_REQUIRED/);
  assert.equal(claimPublication(f.db,"pub-owner",NOW+6003),null);
  updateYoutubeAdmission(f.db,channelGrant(channel,3,true),NOW+6004);
  const r=readDiscoveryRegistry(f.db);updateDiscoveryRegistry(f.db,{expectedRevision:r.revision,sources:r.sources.map(s=>s.sourceId==="cna"?{...s,enabled:false}:s)},NOW+6005);
  assert.equal(productionYoutubeChannels(f.db,NOW+6006).length,4);
  assert.equal(create(f,[item(2)],NOW+6007,"worker-two").newly_created_job_keys.length,0);
  assert.equal(claimPublication(f.db,"pub-owner",NOW+6007),null);
 }finally{f.close();}
});
test("legacy channels remain enabled by default and can be toggled at channel level",()=>{
 const f=setup();try{
  assert.ok(productionYoutubeChannels(f.db,NOW).some(c=>c.id===BBC_CHANNEL_ID));
  updateYoutubeAdmission(f.db,channelGrant(BBC_CHANNEL_ID,0,false,{note:"Temporarily paused"}),NOW);
  assert.equal(productionYoutubeChannels(f.db,NOW).length,YOUTUBE_CHANNELS.length-1);
  assert.equal(productionYoutubeChannels(f.db,NOW).some(c=>c.id===BBC_CHANNEL_ID),false);
  updateYoutubeAdmission(f.db,channelGrant(BBC_CHANNEL_ID,1,true,{note:"Restored"}),NOW+1000);
  assert.equal(productionYoutubeChannels(f.db,NOW+1000).length,YOUTUBE_CHANNELS.length);
 }finally{f.close();}
});
test("autonomous schedule directly admits confirmed extended channel videos and preserves auto_publish flag",()=>{
 const f=setup();try{
  const now=NOW;
  updateYoutubeAdmission(f.db,channelGrant(channel,0,true,{note:"Confirmed channel"}),now);
  createDynamicSchedule(f.db,"idem-sched-ch",{
   schedule_id:"sched-confirmed-ch",
   mode:"interval",
   interval_minutes:60,
   per_run_count:2,
   daily_cap:5,
   allowed_channel_ids:[channel],
   auto_publish:true,
   run_immediately:true,
  },now);
  tickDynamicSchedules(f.db,now);
  const run=claimDueAutonomousRun(f.db,"worker-one",300_000,now+100);
  assert.ok(run?.run);
  const admitted=admitAutonomousRun(f.db,run.run.run_id,"worker-one",[
   {video_id:item(1).job_key,title:"Confirmed 1",source_channel_id:channel,published_at:new Date(now-1000).toISOString()},
   {video_id:item(2).job_key,title:"Confirmed 2",source_channel_id:channel,published_at:new Date(now-2000).toISOString()},
   {video_id:item(3).job_key,title:"Confirmed 3",source_channel_id:channel,published_at:new Date(now-3000).toISOString()},
  ],now+200);
  assert.equal(admitted.admitted_jobs.length,2);
  const first=getJob(f.db,admitted.admitted_jobs[0]!.job_id)!;
  assert.equal(first.checkpoint.auto_publish_requested,true);
  assert.equal(first.checkpoint.autonomous_schedule_id,"sched-confirmed-ch");
  assert.equal(first.checkpoint.source_url,"https://www.youtube.com/watch?v="+first.job_key);
 }finally{f.close();}
});
test("HTTP admin channel confirmation and discovery negotiation admit all eligible videos on the channel",async()=>{
 const root=mkdtempSync(join(tmpdir(),"youtube-admission-http-")),path=join(root,"db.sqlite"),admin=randomBytes(32).toString("hex");
 const server=createCoordinatorServer({databasePath:path,artifactDirectory:join(root,"artifacts"),adminToken:admin});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const baseUrl="http://127.0.0.1:"+addr.port,url=baseUrl+"/api/v1/admin/youtube-admission",headers={"content-type":"application/json","x-coordinator-admin-token":admin};
  const registered=await fetch(baseUrl+"/api/v1/admin/workflows",{method:"POST",headers,body:JSON.stringify(BBC_COORDINATOR_WORKFLOW)});assert.equal(registered.status,201);
  const now=Date.now(),proof=channelGrant(channel,0,true);
  const update=(value:unknown,auth:Record<string,string>)=>fetch(url,{method:"PUT",headers:{"content-type":"application/json",...auth},body:JSON.stringify(value)});
  assert.equal((await update(proof,{})).status,401);
  assert.equal((await update(proof,headers)).status,200);
  assert.equal((await update(proof,headers)).status,409);
  const r=await fetch(baseUrl+"/api/v1/admin/workers",{method:"POST",headers:{...headers,"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify({worker_id:"admission-http",device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"win32",capabilities:["bbc.pipeline"]})});
  assert.equal(r.status,201);const issued=await r.json() as any;
  const remote:RemoteConfig={baseUrl,workerId:"admission-http",token:issued.token,timeoutMs:30000};
  const status=await listRemote(remote,10,0);
  assert.equal(status.channels.length,5);
  assert.ok(status.channels.some(c=>c.id===channel));
  const found=await discoverRemote(remote,5,(c,_limit,_start)=>({raw_count:2,entries:[1,2].map(n=>({id:item(n).job_key,title:"Channel candidate "+n,source_url:"https://www.youtube.com/",source_channel_id:c.id,published_at:new Date(now).toISOString()}))}),channel);
  assert.deepEqual(found.new_video_ids,[item(1).job_key,item(2).job_key]);
  const db=openCoordinatorDatabase(path);try{
   assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_daily_admission").get() as {n:number}).n,2);
   assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs").get() as {n:number}).n,2);
  }finally{db.close();}
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});}
});
