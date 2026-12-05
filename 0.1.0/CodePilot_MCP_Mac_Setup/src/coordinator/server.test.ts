import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCoordinatorServer } from "./server.js";

const ADMIN="a".repeat(48);
const DASHBOARD="d".repeat(48);
const workflow={workflow_id:"bbc-pipeline-test",version:"1.0.0",stages:[
  {id:"DISCOVERY",required_capabilities:["bbc.pipeline"],completion_artifacts:["bilingual_srt"],completion_receipts:["subtitle_review"]},
  {id:"NATIVE_VALIDATION",required_capabilities:["elp.native.validate"],completion_receipts:["native_validation"]},
  {id:"FINAL_VERIFICATION",completion_receipts:["final_verification"]},
]};
async function fixture(){
  const root=mkdtempSync(join(tmpdir(),"coordinator-api-test-")),server=createCoordinatorServer({databasePath:join(root,"db","state.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,dashboardToken:DASHBOARD});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();assert.ok(address&&typeof address!=="string");
  const base=`http://127.0.0.1:${address.port}`;
  return {root,server,base,async close(){await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}};
}
async function json(base:string,path:string,init:RequestInit={}){const response=await fetch(`${base}${path}`,init);return {response,body:await response.json() as any};}
const admin=(method:string,body?:unknown)=>({method,headers:{"x-coordinator-admin-token":ADMIN,...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
const worker=(token:string,method:string,body?:unknown,headers:Record<string,string>={})=>({method,headers:{authorization:`Bearer ${token}`,...(body?{"content-type":"application/json"}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});

test("HTTP API provisions identities, enforces lease fencing, hashes artifacts and resumes publication idempotently",async()=>{
  const f=await fixture();try{
    assert.equal((await json(f.base,"/readyz")).response.status,200);
    const provision=await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));assert.equal(provision.response.status,201);
    const identity={worker_id:"worker-mac",device_id:"device-mac",runtime_id:"codepilot",session_id:"session-a",instance_id:"instance-a",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-mac"}});assert.equal(created.response.status,201);const token=created.body.token as string;
    const jobs=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs",{...worker(token,"POST",{jobs:[{job_key:"video-123456",title:"BBC item"}]}),headers:{...worker(token,"POST",{jobs:[]}).headers,"idempotency-key":"seed-one"}});assert.equal(jobs.response.status,200);assert.equal(jobs.body.jobs.length,1);
    const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs/claim",{...worker(token,"POST",{lease_ms:30_000}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"claim-one"}});assert.equal(claim.response.status,200);const job=claim.body.job;assert.equal(job.lease_owner,"worker-mac");
    const privateJob=await json(f.base,`/api/v1/jobs/${job.job_id}`,worker(token,"GET",undefined,{"x-fencing-token":String(job.fencing_token)}));assert.equal(privateJob.response.status,200);
    const noFence=await json(f.base,`/api/v1/jobs/${job.job_id}`,worker(token,"GET"));assert.equal(noFence.response.status,400);
    const bytes=Buffer.from("bilingual subtitle artifact"),sha=createHash("sha256").update(bytes).digest("hex");
    const uploaded=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{method:"PUT",headers:{authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)},body:bytes});assert.equal(uploaded.status,201);
    const registered=await json(f.base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,"POST",{fencing_token:job.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:"bilingual_srt"}));assert.equal(registered.response.status,201);
    const downloaded=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{headers:{authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)}});assert.equal(downloaded.status,200);assert.equal(createHash("sha256").update(Buffer.from(await downloaded.arrayBuffer())).digest("hex"),sha);
    const denied=await json(f.base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,"PUT",{fencing_token:job.fencing_token,stage:"DISCOVERY",status:"PENDING"}));assert.equal(denied.response.status,409);assert.equal(denied.body.error.code,"COORDINATOR_STAGE_GATES_INCOMPLETE");
    const payload={reviewed:true,validator_version:"subtitle-review-1"},receiptSha=createHash("sha256").update(JSON.stringify(payload,Object.keys(payload).sort())).digest("hex");
    const receipt=await json(f.base,`/api/v1/jobs/${job.job_id}/quality-receipts`,worker(token,"POST",{fencing_token:job.fencing_token,receipt_type:"subtitle_review",receipt_sha256:receiptSha,dependency_hash:sha,validator_version:"subtitle-review-1",payload}));assert.equal(receipt.response.status,201);
    const advanced=await json(f.base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,"PUT",{fencing_token:job.fencing_token,stage:"DISCOVERY",status:"PENDING",checkpoint:{hashes:{subtitle:sha}}}));assert.equal(advanced.response.status,200);assert.equal(advanced.body.job.stage,"NATIVE_VALIDATION");
    const staleRead=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{headers:{authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)}});assert.equal(staleRead.status,409);
    const wrong=await json(f.base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,"PUT",{fencing_token:job.fencing_token,stage:"NATIVE_VALIDATION",status:"PENDING"}));assert.equal(wrong.response.status,409);
    const malformed=await json(f.base,"/api/v1/admin/jobs",admin("GET"));assert.equal(malformed.response.status,200);
  }finally{await f.close();}
});

test("workers cannot grant themselves capabilities or create jobs beyond the initial stage",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-limited",device_id:"device-limited",runtime_id:"codepilot",session_id:"session-limited",instance_id:"instance-limited",platform:"darwin",capabilities:[]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-limited"}});assert.equal(created.response.status,201);const token=created.body.token as string;
    const escalation=await json(f.base,"/api/v1/workers/worker-limited/capabilities",worker(token,"PUT",{capabilities:["bbc.pipeline","firebase.publish"]}));assert.equal(escalation.response.status,403);
    const creation=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs",{...worker(token,"POST",{jobs:[{job_key:"skip-123456",title:"Skip stages",stage:"NATIVE_VALIDATION"}]}),headers:{...worker(token,"POST",{jobs:[]}).headers,"idempotency-key":"skip-stage"}});assert.equal(creation.response.status,403);
    const noDiscovery=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs",{...worker(token,"POST",{jobs:[{job_key:"denied-123456",title:"No discovery capability"}]}),headers:{...worker(token,"POST",{jobs:[]}).headers,"idempotency-key":"no-discovery"}});assert.equal(noDiscovery.response.status,403);
  }finally{await f.close();}
});

test("worker cannot forge publisher readback and publish requests fail closed without server publisher",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"publisher-boundary",device_id:"device-boundary",runtime_id:"codepilot",session_id:"session-boundary",instance_id:"instance-boundary",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"publisher-boundary"}});
    const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs",{...worker(token,"POST",{jobs:[{job_key:"publisher-boundary-job",title:"Isolated publication"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"publisher-boundary-job"}});
    const claimed=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs/claim",{...worker(token,"POST",{job_key:"publisher-boundary-job"}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"publisher-boundary-claim"}});
    const job=claimed.body.job;
    const forged=await json(f.base,`/api/v1/jobs/${job.job_id}/publications/readback`,worker(token,"POST",{fencing_token:job.fencing_token,idempotency_key:"publisher-boundary-key",manifest_hash:"a".repeat(64),receipt:{verified:true},receipt_sha256:"b".repeat(64)}));
    const publish=await json(f.base,`/api/v1/jobs/${job.job_id}/publications/prepare`,worker(token,"POST",{fencing_token:job.fencing_token,idempotency_key:"publisher-boundary-key",manifest_hash:"a".repeat(64)}));
    assert.equal(seeded.response.status,200);assert.equal(forged.response.status,404);assert.equal(forged.body.error.code,"COORDINATOR_ROUTE_NOT_FOUND");assert.equal(publish.response.status,503);assert.equal(publish.body.error.code,"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE");
  }finally{await f.close();}
});

test("worker tokens are independent, revocable, and API failures use structured errors",async()=>{
  const f=await fixture();try{
    const noAuth=await json(f.base,"/api/v1/workflows/bbc-pipeline-test/jobs?limit=3");assert.equal(noAuth.response.status,401);assert.equal(typeof noAuth.body.error.request_id,"string");
    const identity={worker_id:"worker-win",device_id:"device-win",runtime_id:"codepilot",session_id:"session-b",instance_id:"instance-b",platform:"win32",capabilities:[]};
    const response=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-win"}});assert.equal(response.response.status,201);
    const bad=await json(f.base,"/api/v1/admin/workers",admin("POST",{...identity,worker_id:"invalid spaces"}));assert.equal(bad.response.status,400);assert.equal(bad.body.error.code,"COORDINATOR_INPUT_INVALID");
    const revoked=await json(f.base,"/api/v1/admin/workers/worker-win",admin("DELETE"));assert.equal(revoked.response.status,200);
    const after=await json(f.base,"/api/v1/workers/worker-win",worker(response.body.token,"GET"));assert.equal(after.response.status,401);
  }finally{await f.close();}
});

test("dashboard uses a separate read-only token",async()=>{
  const f=await fixture();try{
    assert.equal((await fetch(`${f.base}/dashboard`)).status,200);
    assert.equal((await json(f.base,"/api/v1/dashboard")).response.status,401);
    const dashboard=await json(f.base,"/api/v1/dashboard",{headers:{"x-coordinator-dashboard-token":DASHBOARD}});assert.equal(dashboard.response.status,200);assert.deepEqual(dashboard.body.jobs,[]);
  }finally{await f.close();}
});
