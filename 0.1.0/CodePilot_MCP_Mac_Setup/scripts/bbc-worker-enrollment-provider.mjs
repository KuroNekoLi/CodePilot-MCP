// Administrator-side entrypoint only. The operator explicitly binds the
// device/Worker identity and installs this behind an authenticated transport.
// Never put the admin environment or admin credentials on a BBC Worker.
import { readFileSync } from "node:fs";
import { BBC_COORDINATOR_DEFAULT_CAPABILITIES } from "../dist/coordinator/bbc-client.js";
const valid = v => typeof v==="string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(v);
async function main(){
  const env=process.env;
  const base=new URL(env.BBC_WORKFLOW_COORDINATOR_URL??"");
  const admin=env.BBC_WORKFLOW_COORDINATOR_ADMIN_TOKEN;
  const worker=env.BBC_ENROLLMENT_ASSIGNED_WORKER_ID;
  const platform=env.BBC_ENROLLMENT_ASSIGNED_PLATFORM;
  const device=env.BBC_ENROLLMENT_ASSIGNED_DEVICE_ID;
  if(!admin||admin.length<32||!valid(worker)||!valid(device)||!["darwin","win32"].includes(platform))throw Error();
  if(base.username||base.password||base.search||base.hash||!(base.protocol==="https:"||(base.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(base.hostname))))throw Error();
  // The client cannot select the server, target Worker, capabilities or platform.
  // The client-side loopback URL is informational, never used as a destination.
  const bytes=readFileSync(0);
  if(bytes.length>4096)throw Error();
  const input=JSON.parse(bytes.toString("utf8"));
  if(!input||typeof input!=="object"||Object.keys(input).some(k=>!["worker_id","coordinator_url","platform"].includes(k))||input.platform!==platform||(input.worker_id!==undefined&&input.worker_id!==worker))throw Error();
  const payload={worker_id:worker,device_id:device,runtime_id:"codepilot",session_id:worker,instance_id:worker,platform,capabilities:BBC_COORDINATOR_DEFAULT_CAPABILITIES};
  const response=await fetch(base.toString().replace(/\/$/,"")+"/api/v1/admin/workers",{method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),headers:{"content-type":"application/json","x-coordinator-admin-token":admin,"idempotency-key":worker},body:JSON.stringify(payload)});
  if(!response.ok)throw Error();
  const body=await response.json();
  if(body.worker_id!==worker||typeof body.token!=="string"||!/^[A-Za-z0-9._:-]{32,512}$/.test(body.token)||!Array.isArray(body.capabilities)||body.capabilities.length!==1||body.capabilities[0]!=="bbc.pipeline")throw Error();
  // Private response to the approved caller's pipe; no diagnostic output.
  process.stdout.write(JSON.stringify({worker_id:worker,credential:body.token}));
}
try{await main();}catch{console.error("BBC_ENROLLMENT_NOT_GRANTED");process.exitCode=1;}
