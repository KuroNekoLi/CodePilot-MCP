/** Password-logon task for offline OS-boundary and Native smoke evidence. No provider route. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir,mkdtemp,readFile,rm } from "node:fs/promises";
import { dirname,join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializePrivatePublicationStaging,openPrivatePublicationStaging } from "../dist/publisher/private-publication-staging.js";
import { connectStagingWorker } from "../dist/coordinator/staging-worker-channel.js";
import { pinnedBytes,requireWindowsWorker,workerCredential } from "../dist/coordinator/staging-worker-boundary.js";
import { readWorkerBinding } from "../dist/coordinator/staging-worker-boundary.js";
import { verifyRuntimeManifest } from "./p416-runtime-integrity.mjs";
import { createOfflineFixtureDriver } from "./p417-native-fixture.mjs";

const [specification,sha]=process.argv.slice(2);
if(process.platform!=="win32"||process.argv.length!==4||process.execArgv.length||process.env.NODE_OPTIONS||process.env.NODE_PATH)
  throw Error("BBC_STAGING_WINDOWS_PRINCIPAL_REQUIRED");
const spec=JSON.parse(pinnedBytes(specification,sha).toString("utf8").replace(/^\uFEFF/,""));
const binding=readWorkerBinding(spec.bindingPath,spec.bindingSha256,spec.instanceId);
const packageRoot=dirname(dirname(fileURLToPath(import.meta.url)));
const token=requireWindowsWorker(binding,spec.access);
for(const [label,rights] of Object.entries(spec.expect)){
  for(const [right,allowed] of Object.entries(rights)){
    const value=token.access[label][right];
    assert.equal(value.allowed,allowed,label+" "+right);
    if(!allowed)assert.equal(value.error,5,label+" "+right);
  }
}
const credential=workerCredential(binding);
const status=await fetch("http://127.0.0.1:18741/api/v1/workers/"+spec.workerId,{
  headers:{authorization:"Bearer "+credential},signal:AbortSignal.timeout(5000),redirect:"error",
});
assert.equal(status.status,200);
assert.equal((await status.json()).worker_id,spec.workerId);
await mkdir(dirname(binding.scratch),{recursive:true});
initializePrivatePublicationStaging(binding.scratch,binding.python);
const area=await mkdtemp(join(binding.scratch,"q-"));
let driver,stopped=false;
try{
  const vaultPath=join(area,"vault"),bytes=Buffer.from("P417 temporary Worker-private fixture");
  const key=createHash("sha256").update(bytes).digest("hex");
  initializePrivatePublicationStaging(vaultPath,binding.python);
  const vault=openPrivatePublicationStaging(vaultPath,1024,binding.python);
  vault.stage(key,bytes);
  assert.deepEqual(vault.read(key),bytes);
  const connection=await connectStagingWorker(binding.instanceId,credential,binding.workerSid,async(method,value,controls)=>{
    if(method==="shutdown"){stopped=true;return true;}
    if(method==="inspect"){
      const runtimeReceipt=await verifyRuntimeManifest(packageRoot,pinnedBytes(binding.manifestPath,value.sha256),value.sha256,value.commit);
      return {...token,credentialStatus:status.status,privateVaultReadback:true,runtimeReceipt};
    }
    if(method==="fixture"){
      assert.ok(typeof value?.meta?.id==="string"&&Buffer.isBuffer(value.clip)&&value.clip.length<=8*1024*1024);
      const env={...spec.nativeEnv,BBC_RUNTIME_ROOT:packageRoot,BBC_STAGE_SCRATCH:binding.scratch,
        PYTHON_PATH:binding.python,TEMP:binding.scratch,TMP:binding.scratch,PYTHONUTF8:"1",PYTHONDONTWRITEBYTECODE:"1",
        PATH:dirname(process.execPath),SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR};
      driver=await createOfflineFixtureDriver(env,value.meta,value.rawCaption,value.clip);
      return true;
    }
    if(!driver)throw Error("BBC_STAGING_FIXTURE_REQUIRED");
    if(method==="discover")return driver.discover(controls.signal);
    const input={...value.wire,readArtifact:controls.readArtifact,executionSignal:controls.signal};
    if(method==="native")return driver.execute(input);
    if(method==="prompt")return driver.modelInput(input);
    if(method==="candidate")return driver.validateCandidate(input,value.text);
    throw Error("BBC_STAGING_FIXTURE_REQUIRED");
  });
  if(!connection.closed.aborted)await new Promise(resolve=>connection.closed.addEventListener("abort",resolve,{once:true}));
  if(!stopped)process.exitCode=1;
}finally{await rm(area,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
