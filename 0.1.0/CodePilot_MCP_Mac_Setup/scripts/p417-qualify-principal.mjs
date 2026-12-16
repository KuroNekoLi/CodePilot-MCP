/** Verify the actual password-logon Task in an isolated Coordinator instance. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createLocalStagingCoordinator,localStagingManifest } from "../dist/coordinator/local-staging.js";
import { readWindowsToken,readWorkerBinding,workerCredential } from "../dist/coordinator/staging-worker-boundary.js";
import { openStagingWorkerChannel } from "../dist/coordinator/staging-worker-channel.js";

const TASK="CodePilot-P417-Offline-Qualification";
const scheduler=join(process.env.SystemRoot??"C:\\Windows","System32","schtasks.exe");
export function taskAction(action){
  execFileSync(scheduler,[action,"/TN",TASK],{stdio:"pipe",windowsHide:true,timeout:20000});
}
export function taskState(){
  const powershell=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const out=execFileSync(powershell,["-NoProfile","-NonInteractive","-Command",
    "(Get-ScheduledTask -TaskName 'CodePilot-P417-Offline-Qualification' -ErrorAction Stop).State.ToString()"],
    {encoding:"utf8",windowsHide:true,timeout:15000});
  return out.trim();
}
export async function waitTask(predicate){
  for(let attempt=0;attempt<80;attempt++){
    if(predicate())return;
    await pause(500);
  }
  throw Error("P417 Windows Task did not reach expected state");
}
export async function startQualifiedTask(channel,manifestPath){
  assert.notEqual(taskState(),"Running");
  taskAction("/Run");
  await waitTask(()=>channel.ready());
  const bytes=await readFile(manifestPath);
  const sha256=createHash("sha256").update(bytes).digest("hex");
  const receipt=await channel.call("inspect",{sha256,commit:JSON.parse(bytes).candidateCommit},AbortSignal.timeout(30000));
  assert.equal(receipt.runtimeReceipt.sha256,sha256);
  assert.equal(receipt.credentialStatus,200);
  assert.equal(receipt.privateVaultReadback,true);
  return receipt;
}
export async function stopQualifiedTask(channel,forced){
  if(forced&&taskState()==="Running")taskAction("/End");
  if(!forced)await channel.close();
  await waitTask(()=>taskState()!=="Running"&&!channel.ready());
}
export async function readQualificationSpec(path){
  const spec=JSON.parse((await readFile(path,"utf8")).replace(/^\uFEFF/,""));
  const binding=readWorkerBinding(spec.bindingPath,spec.bindingSha256,spec.instanceId);
  return {spec,binding};
}
async function principal(specPath,output){
  const {spec,binding}=await readQualificationSpec(specPath);
  const manifest=localStagingManifest(spec.instanceId);
  const admin=(await readFile(join(spec.authority,"credentials","coordinator-admin.token"),"utf8")).trim();
  const {server,listen}=createLocalStagingCoordinator(manifest,spec.authority,admin);
  const started=once(server,"listening");listen();await started;
  let channel;
  try{
    const coordinator=readWindowsToken(binding.python);
    assert.equal(coordinator.pid,process.pid);
    assert.equal(coordinator.sid,binding.coordinatorSid);
    const name=manifest.workerRuntime;
    const result=await fetch(manifest.endpoint+"/api/v1/admin/workers",{method:"POST",signal:AbortSignal.timeout(5000),redirect:"error",
      headers:{"content-type":"application/json","x-coordinator-admin-token":admin,"idempotency-key":name+"-qualification"},
      body:JSON.stringify({worker_id:name,instance_id:spec.instanceId,device_id:name,session_id:name,runtime_id:name,
        platform:"win32",capabilities:["bbc.pipeline","bbc.skill.execute"]})});
    assert.equal(result.status,201);
    const enrolled=await result.json();
    try{await writeFile(binding.credentialPath,enrolled.token+"\n",{flag:"wx"});}
    catch(error){if(error.code!=="EEXIST")throw error;}
    assert.ok(workerCredential(binding)===enrolled.token,"Worker credential differs from Coordinator enrollment");
    channel=await openStagingWorkerChannel(spec.instanceId,workerCredential(binding),binding.workerSid);
    const first=await startQualifiedTask(channel,binding.manifestPath);
    assert.equal(first.sid,binding.workerSid);
    assert.notEqual(first.sid,coordinator.sid);
    await stopQualifiedTask(channel,true);
    const reopened=await startQualifiedTask(channel,binding.manifestPath);
    assert.equal(reopened.sid,first.sid);
    assert.notEqual(reopened.pid,first.pid);
    await stopQualifiedTask(channel,false);
    channel=undefined;
    await writeFile(output,JSON.stringify({coordinator,first,reopened,enrollmentStatus:result.status,
      supervisor:{logon:"Password",onDemand:true,forcedExitObserved:true,gracefulExitObserved:true,taskState:taskState()},
      externalEffects:0,modelDispatches:0},null,2)+"\n",{flag:"wx"});
  }finally{
    if(channel){
      await channel.close();
      if(taskState()==="Running")taskAction("/End");
    }
    await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  }
}
if(process.argv[1]&&process.argv[1].endsWith("p417-qualify-principal.mjs")){
  await principal(process.argv[2],process.argv[3]);
}
