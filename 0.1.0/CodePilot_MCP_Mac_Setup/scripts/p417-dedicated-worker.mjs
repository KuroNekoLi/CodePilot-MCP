/** Task Scheduler entry for the dedicated, batch-logon Windows worker. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat,readFile,realpath } from "node:fs/promises";
import { dirname,isAbsolute,join,resolve } from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const runtime=dirname(dirname(fileURLToPath(import.meta.url)));
const [bindingPath,bindingSha]=process.argv.slice(2);
const REQUIRED="BBC_STAGING_WINDOWS_PRINCIPAL_REQUIRED";
const sha=data=>createHash("sha256").update(data).digest("hex");
async function readPin(path,digest){
  if(typeof path!=="string"||!isAbsolute(path)||await realpath(path)!==resolve(path)||!/^[a-f0-9]{64}$/.test(digest))
    throw Error(REQUIRED);
  const stat=await lstat(path);
  if(!stat.isFile()||stat.nlink!==1)throw Error(REQUIRED);
  const value=await readFile(path);
  if(sha(value)!==digest)throw Error("BBC_STAGING_FILE_PIN_MISMATCH");
  return value;
}
async function verifyTool(file){
  if(!file?.path||!isAbsolute(file.path)||await realpath(file.path)!==resolve(file.path)||!/^[a-f0-9]{64}$/.test(file.sha256))
    throw Error(REQUIRED);
  const stat=await lstat(file.path);
  if(!stat.isFile()||stat.nlink!==1)throw Error(REQUIRED);
  const sum=createHash("sha256");
  for await(const bytes of createReadStream(file.path))sum.update(bytes);
  if(sum.digest("hex")!==file.sha256)throw Error("BBC_STAGING_FILE_PIN_MISMATCH");
}

async function start(){
  if(process.platform!=="win32"||process.argv.length!==4||process.execArgv.length||process.env.NODE_OPTIONS||process.env.NODE_PATH)
    throw Error(REQUIRED);
  const raw=JSON.parse((await readPin(bindingPath,bindingSha)).toString("utf8").replace(/^\uFEFF/,""));
  const trust=JSON.parse((await readPin(raw.trustPath,raw.trustSha256)).toString("utf8").replace(/^\uFEFF/,""));
  const verifier=join(runtime,"scripts","p416-runtime-integrity.mjs");
  await readPin(verifier,trust.runtimeVerifierSha256);
  const {verifyRuntimeManifest}=await import(pathToFileURL(verifier).href);
  await verifyRuntimeManifest(runtime,await readPin(raw.manifestPath,trust.runtimeManifestSha256),
    trust.runtimeManifestSha256,trust.candidateCommit);
  const {readWorkerBinding,requireWindowsWorker,workerCredential}=await import("../dist/coordinator/staging-worker-boundary.js");
  const binding=readWorkerBinding(bindingPath,bindingSha);
  const driverPath=join(runtime,"scripts","bbc-stage-driver.mjs");
  const modifyFile=path=>({path,rights:["write","delete","writeDacl","writeOwner"]});
  const modifyDirectory=path=>({path,rights:["addChild","deleteChild","delete","writeDacl","writeOwner"]});
  const token=requireWindowsWorker(binding,{runtime:modifyDirectory(runtime),runtimeParent:modifyDirectory(dirname(runtime)),
    verifier:modifyFile(verifier),driver:modifyFile(driverPath),manifest:modifyFile(binding.manifestPath),
    trust:modifyFile(binding.trustPath),binding:modifyFile(bindingPath),control:modifyDirectory(dirname(bindingPath)),
    manifestParent:modifyDirectory(dirname(binding.manifestPath)),trustParent:modifyDirectory(dirname(binding.trustPath))});
  if(Object.values(token.access??{}).some(rights=>Object.values(rights).some(right=>right.allowed||right.error!==5)))
    throw Error(REQUIRED);
  const {openPrivatePublicationStaging}=await import("../dist/publisher/private-publication-staging.js");
  openPrivatePublicationStaging(binding.scratch,512*1024,binding.python);
  openPrivatePublicationStaging(binding.codexHome,512*1024,binding.python);
  const {localStagingManifest}=await import("../dist/coordinator/local-staging.js");
  const scope=localStagingManifest(binding.instanceId);
  const {verifyP41LiveGrant}=await import("../dist/coordinator/p41-live-worker.js");
  const {commandDigest}=await import("../dist/coordinator/schedule-policy.js");
  const {openCodexAccountStdio}=await import("../dist/coordinator/codex-account-stdio.js");
  const {connectStagingWorker}=await import("../dist/coordinator/staging-worker-channel.js");
  const credential=workerCredential(binding);
  const capability=await fetch(scope.endpoint+"/api/v1/workers/"+scope.workerRuntime,{
    headers:{authorization:"Bearer "+credential},signal:AbortSignal.timeout(3000),redirect:"error",
  });
  if(!capability.ok)throw Error(REQUIRED);
  const record=await capability.json();
  if(record.worker_id!==scope.workerRuntime||!record.capabilities?.includes("bbc.skill.execute"))
    throw Error(REQUIRED);

  let active,driver,transport,busy=false,stopped=false;
  function grant(signed){
    const current=verifyP41LiveGrant(scope,trust,signed,Date.now());
    if(current.workerBindingSha256!==bindingSha||current.nodeSha256!==binding.nodeSha256||
      current.nativeFiles?.python?.sha256!==binding.pythonSha256||current.nativeFiles?.python?.path!==binding.python||
      current.notBeforeMs>Date.now())throw Error(REQUIRED);
    return current;
  }
  async function authorize(value){
    const now=grant(value.signed);
    if(active){
      if(commandDigest(active.body)!==commandDigest(now)||active.executable!==value.executable)throw Error(REQUIRED);
      return true;
    }
    for(const file of Object.values(now.nativeFiles))await verifyTool(file);
    await verifyTool({path:driverPath,sha256:now.driverSha256});
    await verifyTool({path:value.executable,sha256:now.cliSha256});
    const tools=now.nativeFiles;
    const env=Object.fromEntries(["SystemRoot","WINDIR","ComSpec","USERPROFILE","LOCALAPPDATA"].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    Object.assign(env,{BBC_ELP_PROJECT_ROOT:join(runtime,"native","elp"),BBC_ELP_DART_PATH:tools.dart.path,
      BBC_RUNTIME_ROOT:runtime,BBC_QUALITY_DRIVER:join(runtime,"scripts","bbc-quality-v3.py"),
      BBC_DOWNLOAD_DRIVER:join(runtime,"skills","youtube-download","workflow.py"),BBC_STAGE_SCRATCH:binding.scratch,
      PATH:dirname(process.execPath),PYTHONUTF8:"1",PYTHONNOUSERSITE:"1",PYTHONDONTWRITEBYTECODE:"1",TEMP:binding.scratch,TMP:binding.scratch,
      PYTHON_PATH:binding.python,FFMPEG_PATH:tools.ffmpeg.path,FFPROBE_PATH:tools.ffprobe.path,YT_DLP_PATH:tools["yt-dlp"].path,
      BBC_WHISPER_PATH:tools.whisper.path,BBC_WHISPER_MODEL:tools.whisperModel.path});
    const {createDriver}=await import(pathToFileURL(driverPath).href);
    driver=await createDriver(Object.freeze(env));
    transport=await openCodexAccountStdio({instanceId:binding.instanceId,executable:value.executable,
      executableSha256:now.cliSha256,home:binding.codexHome,execution:now.approval});
    active={...value,signed:value.signed,body:now};
    return true;
  }
  async function handle(method,value,controls){
    if(busy)throw Error("BBC_STAGING_WORKER_UNAVAILABLE");
    busy=true;
    try{
      if(method==="shutdown"){stopped=true;return true;}
      if(method==="authorize")return await authorize(value);
      if(!active)throw Error(REQUIRED);
      grant(active.signed);
      if(method==="discover")return await driver.discover(controls.signal);
      if(method==="usage")return await transport.readUsage();
      if(method==="model")return await transport.run({...value,signal:controls.signal,beforeDispatch:async()=>{
        await controls.dispatch(value.intentId);
        grant(active.signed);
      }});
      const input={...value.wire,readArtifact:controls.readArtifact,executionSignal:controls.signal};
      if(method==="native")return await driver.execute(input);
      if(method==="prompt")return await driver.modelInput(input);
      if(method==="candidate")return await driver.validateCandidate(input,value.text);
      throw Error(REQUIRED);
    }finally{busy=false;}
  }
  const connection=await connectStagingWorker(binding.instanceId,credential,binding.workerSid,handle);
  console.log(JSON.stringify({role:"worker",pid:token.pid,sid:token.sid,session:token.sessionId,logonType:token.logonType}));
  if(!connection.closed.aborted)await new Promise(resolve=>connection.closed.addEventListener("abort",resolve,{once:true}));
  if(!stopped)throw Error("BBC_STAGING_WORKER_UNAVAILABLE");
}

start().catch(async error=>{
  const code=typeof error?.message==="string"&&/^BBC_[A-Z0-9_]{4,84}$/.test(error.message)?error.message:"BBC_STAGING_WORKER_START_FAILED";
  console.error(code);
  await delay(1000);
  process.exitCode=1;
});
