import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createReadStream, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkpointRemote, downloadArtifactRemote, listRemote, resolveBbcArtifactRoot, startLeaseHeartbeat } from "./bbc-client.js";

test("shared heartbeat retries transient Coordinator errors and omits an implicit 300-second TTL",async t=>{
  let calls=0;const bodies:Array<Record<string,unknown>>=[];
  const server=createServer(async(req,res)=>{
    let raw="";for await(const chunk of req)raw+=chunk;bodies.push(JSON.parse(raw));calls++;
    if(calls===1){res.writeHead(503).end(JSON.stringify({}));return;}
    res.setHeader("content-type","application/json");res.end(JSON.stringify({lease_until_ms:123}));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const heartbeat=startLeaseHeartbeat({baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"test-token",timeoutMs:1000},"job",7);
  try{await heartbeat.check();}finally{await heartbeat.stop();}
  assert.equal(calls,2);assert.deepEqual(bodies,[{fencing_token:7},{fencing_token:7}]);
});

test("Coordinator artifact root resolves consistently without BBC_LIBRARY_DIRECTORY on Windows and macOS",()=>{
  const explicit=join(tmpdir(),"bbc-central-artifacts");
  assert.equal(resolveBbcArtifactRoot({BBC_WORKFLOW_ARTIFACT_DIRECTORY:explicit,BBC_LIBRARY_DIRECTORY:""},tmpdir()),explicit);
  assert.equal(resolveBbcArtifactRoot({BBC_LIBRARY_DIRECTORY:""},tmpdir()),join(tmpdir(),".bbc-workflow-artifacts"));
});

test("worker status supports Coordinator pagination for exact batch counts",async t=>{
  let requestPath="";
  const server=createServer((request,response)=>{requestPath=request.url??"";response.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({jobs:[]}));});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const result=await listRemote({baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"worker-token",timeoutMs:1000},200,500);
  assert.match(requestPath,/limit=200&offset=500/);assert.equal(result.offset,500);assert.equal(result.next_offset,null);
});

test("downloadArtifactRemote streams and verifies artifacts larger than 20 MiB", async t => {
  const directory=mkdtempSync(join(tmpdir(),"bbc-artifact-download-")),content=Buffer.alloc(21*1024*1024,0x61),size=content.length;
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const sha256=createHash("sha256").update(content).digest("hex");
  const server=createServer((request,response)=>{
    if(request.url!==`/api/v1/jobs/job/artifacts/${sha256}/content`||request.headers.authorization!=="Bearer worker-token"||request.headers["x-fencing-token"]!=="7"){
      response.writeHead(403).end();return;
    }
    response.writeHead(200,{"content-length":String(size)});response.end(content);
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const original=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=directory;
  t.after(()=>{if(original===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=original;});
  const result=await downloadArtifactRemote({baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"worker-token",timeoutMs:1000},"job",7,sha256);
  assert.equal(result.sha256,sha256);
  assert.equal(result.size_bytes,size);
  assert.equal(statSync(result.local_cache_path).size,size);
  const downloaded=createHash("sha256");for await(const block of createReadStream(result.local_cache_path))downloaded.update(block);
  assert.equal(downloaded.digest("hex"),sha256);
});

test("claim first resumes existing jobs even when discovery is broken", async t => {
  const {runRemote}=await import("./bbc-client.js");
  let claims=0;
  const server=createServer((req,res)=>{
    assert.match(req.url!,/jobs\/claim$/);
    claims++;
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify({job:{job_id:"existing"}}));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const config={baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"test-token",timeoutMs:1000};
  const result=await runRemote(config,50,undefined,async()=>{throw new Error("discovery failed");});
  assert.equal(result.claimed?.job_id,"existing");
  assert.equal(claims,1);
});

test("claim retries reuse the caller operation ID for ambiguous Coordinator responses",async t=>{
  const {runRemote}=await import("./bbc-client.js");const keys:string[]=[];
  const server=createServer((req,res)=>{keys.push(String(req.headers["idempotency-key"]));res.setHeader("content-type","application/json");res.end(JSON.stringify({job:{job_id:"same-claim"}}));});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());const address=server.address();assert.ok(address&&typeof address!=="string");
  const config={baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"test-token",timeoutMs:1000},requestId="00000000-0000-4000-8000-000000000001";
  assert.equal((await runRemote(config,10,"7IVM3s46BHs",undefined,false,undefined,requestId)).claimed?.job_id,"same-claim");
  assert.equal((await runRemote(config,10,"7IVM3s46BHs",undefined,false,undefined,requestId)).claimed?.job_id,"same-claim");
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
});

test("pool slot claims negotiate support before mutation and backlog-only claim does not discover",async t=>{
  const {runRemote}=await import("./bbc-client.js");
  let claims=0,supported=false;
  const server=createServer((req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.method==="GET"){res.end(JSON.stringify({jobs:[],...(supported?{worker_pool:{version:1,max_concurrent_jobs:5,active:[],active_count:0}}:{})}));return;}
    claims++;assert.equal(req.headers["x-bbc-agent-slot"],"2");res.end(JSON.stringify({job:null}));
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());const address=server.address();assert.ok(address&&typeof address!=="string");
  const config={baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"test-token",timeoutMs:1000,agentSlot:2};
  const unexpected=async()=>{throw Error("unexpected discovery");};
  await assert.rejects(runRemote(config,50,undefined,unexpected,false),/WORKER_POOL_UPDATE_REQUIRED/);assert.equal(claims,0);
  supported=true;const result=await runRemote(config,50,undefined,unexpected,false);assert.equal(result.claimed,null);assert.equal(claims,1);
});

test("multi-source discovery submits all four channels in one sweep and skips live/foreign/old entries",async t=>{
  const {discoverRemote}=await import("./bbc-client.js");
  const {YOUTUBE_CHANNELS}=await import("./bbc-retention.js");
  const ranges:unknown[]=[];const seen:string[]=[],submitted:Array<{job_key:string;checkpoint:Record<string,unknown>}>=[];let finished=false;
  const server=createServer(async(req,res)=>{
    let raw="";for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw||"{}");
    res.setHeader("content-type","application/json");
    if(req.url?.endsWith("/discovery-sweeps"))res.end(JSON.stringify({acquired:true,sweep_id:"sweep",phase:"DRAIN_STARTED_AND_NEW",discovery_policy:{version:1,retention_days:3,date_range_version:1}}));
    else if(req.url?.endsWith("/renew"))res.end("{}");
    else if(req.url?.endsWith("/finish")){finished=body.scan_complete;res.end(JSON.stringify({phase:"BACKLOG"}));}
    else if(req.url?.endsWith("/jobs")){ranges.push(body.discovery_date_range);submitted.push(...body.jobs);res.end(JSON.stringify({jobs:body.jobs,newly_created_job_keys:body.jobs.map((x:{job_key:string})=>x.job_key)}));}
    else{res.writeHead(404).end();}
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const config={baseUrl:`http://127.0.0.1:${address.port}`,workerId:"test",token:"test-token",timeoutMs:1000};
  const result=await discoverRemote(config,4,(channel,_limit,start)=>{
    if((start??1)>1)return {raw_count:0,entries:[]};
    seen.push(channel.id);
    const base={id:`Video00000${seen.length}`,title:"new",source_url:"https://www.youtube.com",source_channel_id:channel.id,published_at:new Date().toISOString()};
    return {raw_count:4,entries:[base,{...base,id:"Live0000001",live_status:"is_live"},{...base,id:"Old00000001",published_at:"2000-01-01T00:00:00Z"},{...base,id:"Foreign0001",source_channel_id:"foreign"}]};
  });
  assert.deepEqual(seen,YOUTUBE_CHANNELS.map(x=>x.id));
  assert.deepEqual(submitted.map(x=>x.checkpoint.source_channel_id),seen);
  assert.equal(result.newly_created_count,4);assert.equal(result.ignored_entry_count,12);
  assert.equal(result.scan_complete,true);assert.equal(finished,true);
  assert.equal(result.channels?.length,4);
  assert.deepEqual(submitted.map(x=>x.checkpoint.source_channel_name),YOUTUBE_CHANNELS.map(x=>x.name));
  assert.ok(submitted.every(x=>x.checkpoint.published_at_precision==="estimated"));
  seen.length=0;submitted.length=0;finished=true;
  const partial=await discoverRemote(config,4,(channel)=>{
    if(channel.id===YOUTUBE_CHANNELS[1]!.id)throw Error("offline");
    seen.push(channel.id);return {raw_count:0,entries:[]};
  });
  assert.equal(seen.length,3);assert.equal(partial.scan_complete,false);
  assert.equal(finished,false);assert.equal(partial.channels?.[1]?.error,"BBC_DISCOVERY_SOURCE_UNAVAILABLE");
  submitted.length=0;ranges.length=0;finished=true;
  const range={start_date:"2026-11-01",end_date:"2026-11-01"};
  const explicit=await discoverRemote(config,2,(channel,_limit,start)=>{
    if((start??1)>1)return {raw_count:0,entries:[]};
    const base={id:"Range000001",title:"history",source_url:"https://www.youtube.com/",source_channel_id:channel.id,published_at:"2026-11-01T00:00:00Z"};
    return {raw_count:2,entries:[base,{...base,id:"Wrong000001",published_at:"2026-11-02T16:00:00Z"}]};
  },YOUTUBE_CHANNELS[0]!.id,range);
  assert.deepEqual(ranges,[range]);assert.equal(submitted.length,1);
  assert.deepEqual(explicit.scanned_video_ids,["Range000001"]);
  assert.equal(explicit.target_scan_complete,true);assert.equal(explicit.scan_complete,false);assert.equal(finished,false);


});

test("partial subtitle checkpoint uploads exact draft before release and strips local path", async t=>{
  const root=mkdtempSync(join(tmpdir(),"bbc-partial-")),file=join(root,"draft.srt"),bytes=Buffer.from("draft subtitle");
  writeFileSync(file,bytes);
  const old=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=root;
  t.after(()=>{if(old===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=old;rmSync(root,{recursive:true,force:true});});
  const sha=createHash("sha256").update(bytes).digest("hex"),dependency="a".repeat(64);
  const refs:Record<string,unknown>[]=[];let uploads=0,checkpoints=0,last:Record<string,any>|undefined;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=Buffer.concat(chunks);
    res.setHeader("content-type","application/json");
    if(req.method==="GET"&&req.url?.endsWith("/artifacts")){res.end(JSON.stringify({artifacts:refs}));return;}
    if(req.method==="PUT"&&req.url?.endsWith("/content")){assert.equal(req.headers["x-fencing-token"],"7");assert.deepEqual(body,bytes);uploads++;res.end("{}");return;}
    if(req.method==="POST"&&req.url?.endsWith("/artifacts")){const data=JSON.parse(body.toString());refs.push({...data,stage:"SUBTITLE_GENERATION"});res.end(JSON.stringify(data));return;}
    if(req.method==="PUT"&&req.url?.endsWith("/checkpoint")){last=JSON.parse(body.toString());checkpoints++;res.end("{}");return;}
    res.writeHead(404).end("{}");
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const config={baseUrl:`http://127.0.0.1:${address.port}`,workerId:"worker",token:"test-token",timeoutMs:1000};
  const draft={status:"INCOMPLETE",sha256:sha,asr_candidate_sha256:dependency,local_cache_path:file,next_asr_segment_index:12};
  const save=(partial:Record<string,unknown>)=>checkpointRemote(config,"job",7,{stage:"SUBTITLE_GENERATION",status:"RETRYABLE",checkpoint:{subtitle_generation_partial:partial}});
  await assert.rejects(save({...draft,sha256:"b".repeat(64)}),/BBC_COORDINATOR_ARTIFACT_HASH_MISMATCH/);
  await assert.rejects(save({...draft,local_cache_path:undefined}),/BBC_COORDINATOR_PARTIAL_SUBTITLE_ARTIFACT_REQUIRED/);
  assert.equal(uploads,0);assert.equal(checkpoints,0);
  await save(draft);
  assert.equal(uploads,1);assert.equal(checkpoints,1);
  assert.equal(last?.checkpoint.subtitle_generation_partial.artifact_type,"bilingual_srt_partial");
  assert.equal(last?.checkpoint.subtitle_generation_partial.local_cache_path,undefined);
  assert.equal(last?.checkpoint.subtitle_generation_partial.next_asr_segment_index,12);
  await save({...draft,local_cache_path:undefined});
  assert.equal(uploads,1);assert.equal(checkpoints,2);
  assert.equal(refs[0]?.dependency_hash,dependency);
});
