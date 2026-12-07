import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createReadStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { downloadArtifactRemote, listRemote, resolveBbcArtifactRoot } from "./bbc-client.js";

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
