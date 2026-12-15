import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authenticRegistry, authenticJobInput, validateAuthenticCandidate } from "./content-source.js";
import { contentIdentity, contentWorkflowDefinition } from "./content-core.js";
import { createCoordinatorServer } from "./server.js";
import { processAuthenticStage } from "../workflows/authentic-content.js";
const config={sourceId:"official-rss",adapter:"rss",enabled:true,targetLevels:["A2"],discovery:"today",retentionDays:3,dailyQuota:1,rightsPolicy:"private_only",allowedHosts:["news.example.org","media.example.org"],feedUrl:"https://news.example.org/feed",attribution:"Example News",termsUrl:"https://news.example.org/terms"};
const identity={schemaVersion:1,sourceId:"official-rss",productionType:"authentic",acquisitionType:"rss",externalId:"episode-1",languageLevel:"A2",revision:"v1",access:{scope:"private",ownerId:"fixture-owner"}};
const candidate={externalId:"episode-1",title:"World news",mediaUrl:"https://media.example.org/episode.mp3",sourceUrl:"https://news.example.org/story",publishedAt:"2026-12-15T01:00:00Z",mimeType:"audio/mpeg",declaredBytes:123};
test("authentic candidate validates stable episode, HTTPS exact hosts, level, scope and Taipei date",()=>{
 const source=authenticRegistry([config]).get(config.sourceId)!;
 const parsed=contentIdentity(identity).identity;
 const now=Date.parse("2026-12-15T02:00:00Z");
 assert.equal(validateAuthenticCandidate(source,parsed,candidate,now).externalId,"episode-1");
 assert.throws(()=>validateAuthenticCandidate(source,parsed,{...candidate,mediaUrl:"https://media.example.org.evil.org/a.mp3"},now),/CONTENT_SOURCE_URL_FORBIDDEN/);
 assert.throws(()=>validateAuthenticCandidate(source,parsed,{...candidate,publishedAt:"2026-12-14T15:59:59Z"},now),/CONTENT_SOURCE_DATE_INELIGIBLE/);
 assert.throws(()=>validateAuthenticCandidate(source,parsed,{...candidate,externalId:"other"},now),/CONTENT_SOURCE_IDENTITY_MISMATCH/);
 assert.throws(()=>authenticRegistry([{...config,feedUrl:"http://news.example.org/feed"}]),/CONTENT_SOURCE_URL_FORBIDDEN/);
});
test("HTTP admission uses configured registry, quota and correct initial stage",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"content-admission-"));
 const admin="a".repeat(48);
 const server=createCoordinatorServer({databasePath:join(dir,"db.sqlite"),artifactDirectory:join(dir,"artifacts"),adminToken:admin,authenticSources:[{...config,discovery:"evergreen"}]});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const addr=server.address();assert.ok(addr&&typeof addr!=="string");
 const base="http://127.0.0.1:"+addr.port+"/api/v1";
 const post=async(path:string,body:unknown,headers:Record<string,string>)=>{
   const response=await fetch(base+path,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(body)});
   return {status:response.status,body:await response.json() as any};
 };
 const ah={"x-coordinator-admin-token":admin};
 try{
   for(const id of ["authentic-content-v1","original-content-v1"] as const)assert.equal((await post("/admin/workflows",contentWorkflowDefinition(id),ah)).status,201);
   const provision=await post("/admin/workers",{worker_id:"test-worker",device_id:"test-device",runtime_id:"codepilot",session_id:"test-session",instance_id:"test-instance",platform:"win32",capabilities:["workflow.authentic-content-v1","workflow.original-content-v1","content.discover","artifact.read","artifact.write"]},{...ah,"idempotency-key":"provision"});
   assert.equal(provision.status,201);
   const headers=(key:string)=>({"authorization":"Bearer "+provision.body.token,"x-maintenance-protocol":"2","idempotency-key":key});
   const source=authenticRegistry([{...config,discovery:"evergreen"}]).get(config.sourceId)!;
   const input=authenticJobInput(source,identity,candidate);
   const first=await post("/workflows/authentic-content-v1/jobs",{jobs:[input]},headers("first"));
   assert.equal(first.status,200,JSON.stringify(first.body));
   const again=await post("/workflows/authentic-content-v1/jobs",{jobs:[input]},headers("again"));
   assert.equal(again.status,200);
   assert.equal(again.body.jobs[0].job_id,first.body.jobs[0].job_id);
   const claim=await post("/workflows/authentic-content-v1/jobs/claim",{job_key:input.job_key},headers("claim"));
   assert.equal(claim.status,200,JSON.stringify(claim.body));
   const claimed=claim.body.job;
   const previousRoot=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
   process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=join(dir,"worker-cache");
   try{
     const remote={baseUrl:base.slice(0,-7),workerId:"test-worker",token:provision.body.token,timeoutMs:30000};
     await processAuthenticStage(remote,source,claimed.job_id,claimed.fencing_token);
   }finally{
     if(previousRoot===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
     else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=previousRoot;
   }
   const listing=await fetch(base+"/admin/jobs?workflow_id=authentic-content-v1",{headers:ah});
   assert.equal(listing.status,200);
   const saved=await listing.json() as any;
   assert.equal(saved.jobs[0].stage,"SOURCE_VALIDATION");
   const stats=await fetch(base+"/admin/stats",{headers:ah});
   const usage=await stats.json() as any;
   assert.ok(usage.artifact_disk_bytes>0);

   const next=authenticJobInput(source,{...identity,externalId:"episode-2"},{...candidate,externalId:"episode-2"});
   const quota=await post("/workflows/authentic-content-v1/jobs",{jobs:[next]},headers("quota"));
   assert.notEqual(quota.status,200);
   assert.match(JSON.stringify(quota.body),/CONTENT_SOURCE_DAILY_QUOTA/);
   const invalid=contentIdentity({...identity,sourceId:"unconfigured"});
   const denied=await post("/workflows/authentic-content-v1/jobs",{jobs:[{job_key:invalid.jobKey,title:candidate.title,checkpoint:{content_identity:invalid.identity,source_candidate:candidate}}]},headers("denied"));
   assert.notEqual(denied.status,200);
   assert.match(JSON.stringify(denied.body),/CONTENT_SOURCE_NOT_ADMITTED/);
   const original=contentIdentity({schemaVersion:1,sourceId:"elp",productionType:"ai_generated",acquisitionType:"tts",topicId:"story",languageLevel:"A1",revision:"v1",access:identity.access});
   const made=await post("/workflows/original-content-v1/jobs",{jobs:[{job_key:original.jobKey,title:"Original",checkpoint:{content_identity:original.identity}}]},headers("original"));
   assert.equal(made.status,200,JSON.stringify(made.body));
   assert.equal(made.body.jobs[0].stage,"TOPIC_DISCOVERY");
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});
