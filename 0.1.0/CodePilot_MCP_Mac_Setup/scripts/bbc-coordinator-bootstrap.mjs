import { randomUUID } from "node:crypto";
import os from "node:os";
import { BBC_COORDINATOR_DEFAULT_CAPABILITIES, BBC_COORDINATOR_WORKFLOW } from "../dist/coordinator/bbc-client.js";

const base=(process.env.BBC_WORKFLOW_COORDINATOR_URL??"").replace(/\/$/,"");
const admin=process.env.BBC_WORKFLOW_COORDINATOR_ADMIN_TOKEN??"";
if(!base||admin.length<32)throw new Error("Set BBC_WORKFLOW_COORDINATOR_URL and BBC_WORKFLOW_COORDINATOR_ADMIN_TOKEN (32+ chars) in the secure environment.");
const url=new URL(base);
if(url.protocol!=="https:"&&!["localhost","127.0.0.1","::1"].includes(url.hostname))throw new Error("HTTPS is required outside localhost.");
const action=process.argv[2]??"workflow";
const payload=action==="workflow"?BBC_COORDINATOR_WORKFLOW:makeWorker();
const endpoint=action==="workflow"?"workflows":"workers";
const headers={"content-type":"application/json","x-coordinator-admin-token":admin,...(action==="worker"?{"idempotency-key":payload.worker_id}: {})};
const response=await fetch(`${base}/api/v1/admin/${endpoint}`,{method:"POST",headers,body:JSON.stringify(payload)});
const body=await response.json();
if(!response.ok)throw new Error(`Coordinator setup failed (${response.status}): ${body?.error?.code??"unknown error"}`);
if(action==="worker")console.log(JSON.stringify({worker_id:body.worker_id,capabilities:body.capabilities,token:body.token,one_time_secret_output:true}));
else console.log(JSON.stringify({workflow_id:body.workflow_id,version:body.version,stages:body.stages.length,registered:true}));

function makeWorker(){
  if(action!=="worker")throw new Error("Usage: npm run coordinator:bootstrap [workflow|worker]");
  const clean=(value)=>value.toLowerCase().replace(/[^a-z0-9._:-]/g,"-").slice(0,150).replace(/-+$/g,"");
  const platform=process.platform;
  if(!["darwin","win32","linux"].includes(platform))throw new Error(`Unsupported Worker platform: ${platform}`);
  const host=clean(process.env.BBC_WORKFLOW_DEVICE_ID??os.hostname());
  const workerId=clean(process.env.BBC_WORKFLOW_WORKER_ID??`${host}-${platform}`);
  const stableTag=clean(workerId);
  const capabilities=(process.env.BBC_WORKFLOW_CAPABILITIES??"bbc.pipeline").split(",").map(x=>x.trim()).filter(Boolean);
  for(const capability of capabilities)if(!/^[a-z][a-z0-9._-]{0,79}$/.test(capability))throw new Error("Invalid capability identifier.");
  return {worker_id:workerId,device_id:host,runtime_id:"codepilot",session_id:clean(process.env.BBC_WORKFLOW_SESSION_ID??`session-${stableTag}`),instance_id:clean(process.env.BBC_WORKFLOW_INSTANCE_ID??`instance-${stableTag}`),platform,capabilities};
}
