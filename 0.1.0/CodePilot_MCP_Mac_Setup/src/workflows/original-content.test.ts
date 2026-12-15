import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoordinatorServer } from "../coordinator/server.js";
import { contentIdentity,contentWorkflowDefinition } from "../coordinator/content-core.js";
import { coordinatorRequest,getRemoteJob,listArtifactsRemote,listQualityReceiptsRemote,releaseRemote,type RemoteConfig } from "../coordinator/bbc-client.js";
import { recordOriginalTopic,recordReviewedFacts,recordReviewedScript,generateOriginalAudio,normalizeOriginalAudio,validateWav,vertexTts,type TtsProvider } from "./original-content.js";
const topic={topicId:"fixture-news",title:"A science ship",sources:[{url:"https://example.org/research",publisher:"Fixture",publishedAt:"2026-12-14T00:00:00Z",evidence:"Test fixture, not live news."}],facts:[{id:"f1",text:"A science ship studies the ocean.",sourceUrls:["https://example.org/research"]}]};
const review={approved:true,reviewer:"test-reviewer",notes:"Fixture review only."};
function wav(){
 const n=24000*2,b=Buffer.alloc(44+n);
 b.write("RIFF",0);b.writeUInt32LE(b.length-8,4);b.write("WAVEfmt ",8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(24000,24);b.writeUInt32LE(48000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write("data",36);b.writeUInt32LE(n,40);
 for(let i=0;i<n/2;i++)b.writeInt16LE(Math.round(1000*Math.sin(2*Math.PI*440*i/24000)),44+i*2);
 return b;
}
test("PCM validation rejects truncation and incorrect sample rates",()=>{
 assert.equal(validateWav(wav()),1);
 assert.throws(()=>validateWav(wav().subarray(0,100)));
 const bad=wav();bad.writeUInt32LE(44100,24);assert.throws(()=>validateWav(bad));
});
test("isolated HTTP original Worker stages, receipts, no duplicate generation and recovery",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"original-worker-"));
 const admin=randomBytes(32).toString("hex");
 const server=createCoordinatorServer({databasePath:join(dir,"db.sqlite"),artifactDirectory:join(dir,"artifacts"),adminToken:admin,originalGenerationEnabled:true});
 const previous=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
 process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=join(dir,"cache");
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const baseUrl="http://127.0.0.1:"+addr.port;
  const post=async(path:string,body:unknown)=>{
   const r=await fetch(baseUrl+"/api/v1"+path,{method:"POST",headers:{"content-type":"application/json","x-coordinator-admin-token":admin,"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify(body)});
   assert.equal(r.status,201,await r.clone().text());return await r.json() as any;
  };
  await post("/admin/workflows",contentWorkflowDefinition("original-content-v1"));
  const provision=await post("/admin/workers",{worker_id:"original-fixture",device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"win32",capabilities:["workflow.original-content-v1","artifact.read","artifact.write","content.discover","content.fact.review","content.script.generate","content.audio.generate","content.align"]});
  const remote:RemoteConfig={baseUrl,workerId:"original-fixture",token:provision.token,timeoutMs:30000};
  const identity=contentIdentity({schemaVersion:1,sourceId:"fixture",productionType:"ai_generated",acquisitionType:"tts",topicId:topic.topicId,languageLevel:"A1",revision:"v1",access:{scope:"private",ownerId:"fixture-owner"}});
  const route="/workflows/original-content-v1/jobs";
  const request=<T>(path:string,body:unknown)=>coordinatorRequest<T>(remote,path,{method:"POST",headers:{"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify(body)});
  await request(route,{jobs:[{job_key:identity.jobKey,title:topic.title,checkpoint:{content_identity:identity.identity}}]});
  const claim=async(stage:string)=>{
   const {job}=await request<{job:{job_id:string;stage:string;fencing_token:number}}>(route+"/claim",{job_key:identity.jobKey,lease_ms:300000});
   assert.equal(job.stage,stage);return [job.job_id,job.fencing_token] as const;
  };
  await recordOriginalTopic(remote,...await claim("TOPIC_DISCOVERY"),topic);
  await recordReviewedFacts(remote,...await claim("FACT_VERIFICATION"),topic,review);
  const scriptLease=await claim("SCRIPT_GENERATION");
  const {job}=await getRemoteJob(remote,...scriptLease);
  const script={level:"A1",title:topic.title,factSha256:(job.checkpoint as any).fact_sha256,turns:[{speaker:"Alex",text:"A ship studies the sea.",factIds:["f1"]},{speaker:"Maya",text:"That is good news.",factIds:[]}]};
  await recordReviewedScript(remote,...scriptLease,script,review);
  const audioLease=await claim("AUDIO_GENERATION");
  let calls=0;
  const provider:TtsProvider=async()=>{calls++;return {audio:wav(),usage:{promptTokens:10,audioTokens:25,textTokens:0,totalTokens:35}}};
  // Test-only media normalizer; production uses FFmpeg with real codec validation.
  const normalize:typeof normalizeOriginalAudio=async(_wav,out)=>{await writeFile(out,Buffer.from("fixture-only media bytes"));return {durationMs:1000,mediaType:"audio/mp4"};};
  const budgetUrl=baseUrl+"/api/v1/admin/original-budget";
  const headers={"content-type":"application/json","x-coordinator-admin-token":admin};
  assert.equal((await fetch(budgetUrl)).status,401);
  const readBudget=async()=>{const r=await fetch(budgetUrl,{headers});assert.equal(r.status,200);return await r.json() as any;};
  const setBudget=async(revision:number,monthlyLimitCents:number)=>fetch(budgetUrl,{method:"PUT",headers,body:JSON.stringify({expectedRevision:revision,monthlyLimitCents})});
  const initial=await readBudget();assert.equal(initial.monthlyLimitCents,10000);assert.equal(initial.nextReservationCents,1092);
  assert.equal((await setBudget(initial.revision,0)).status,200);
  await assert.rejects(()=>generateOriginalAudio(remote,...audioLease,provider,normalize));
  assert.equal(calls,0,"no provider call while budget is zero");
  assert.equal((await readBudget()).reservedCents,0,"denied grant rolls back");
  assert.equal((await setBudget(initial.revision,10000)).status,409,"stale revision rejected");
  assert.equal((await setBudget(initial.revision+1,10000)).status,200);
  await assert.rejects(()=>generateOriginalAudio(remote,...audioLease,provider,async()=>{throw Error("fixture-normalization-interrupted");}),/fixture-normalization-interrupted/);
  assert.equal(calls,1);
  const captured=await readBudget();assert.equal(captured.settledCents,2);assert.equal(captured.reservedCents,0);
  // A captured raw audio artifact survives a lease release/reclaim and zero budget.
  await releaseRemote(remote,...audioLease);
  assert.equal((await setBudget(captured.revision,0)).status,200);
  const resumed=await claim("AUDIO_GENERATION");
  assert.notEqual(resumed[1],audioLease[1]);
  await assert.rejects(()=>generateOriginalAudio(remote,...audioLease,provider,normalize));
  await generateOriginalAudio(remote,...resumed,provider,normalize);
  assert.equal(calls,1);
  assert.equal((await readBudget()).settledCents,captured.settledCents);
  await assert.rejects(()=>generateOriginalAudio(remote,...audioLease,provider,normalize));
  assert.equal(calls,1);
  const alignment=await claim("ALIGNMENT");
  const {artifacts}=await listArtifactsRemote(remote,...alignment);
  assert.ok(artifacts.some(a=>a.artifact_type==="generated_audio"));
  assert.ok(artifacts.some(a=>a.artifact_type==="media"));
  const {receipts}=await listQualityReceiptsRemote(remote,...alignment);
  assert.ok(receipts.some(r=>r.receipt_type==="generation_usage"));
  const result=await getRemoteJob(remote,...alignment);
  assert.equal((result.job.checkpoint as any).generation_usage.usage.audioTokens,25);
 }finally{
  if(previous===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=previous;
  await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});
 }
});
