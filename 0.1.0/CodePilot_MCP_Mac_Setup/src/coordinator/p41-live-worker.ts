import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { nativeContract, validateNativeArtifacts } from "../workflows/bbc-bootstrap.js";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import { BBC_SKILL_CONTRACT, BBC_SKILL_DIGEST, type SkillExecutionInput, type SkillOutput, type VerifiedBbcSource } from "./bbc-skill-contract.js";
import { openBbcSkillRuntime } from "./bbc-skill-runtime.js";
import { openStagingWorkerChannel } from "./staging-worker-channel.js";
import { readWindowsToken,readWorkerBinding,workerCredential as readWorkerCredential,WORKER_BOUNDARY_REQUIRED } from "./staging-worker-boundary.js";
import { checkCodexLiveAuthorization, codexMonitoringBudget, openCodexStagingAdapter,
  verifyCodexUsage, P415_BUDGET, type CodexQualificationApproval } from "./codex-staging-provider.js";
import { localStagingRoot, type localStagingManifest } from "./local-staging.js";
import { commandDigest, dayWindow, digest, identifier, instant, taipeiBusinessDate, validBusinessDate } from "./schedule-policy.js";
import type { SchedulerActor } from "./scheduler-store.js";
import { openPrivatePublicationStaging } from "../publisher/private-publication-staging.js";
import { stagePrivateMaterial } from "./staging-private-artifact.js";
import { P41_PROVIDER } from "./staging-scope.js";
import { activeSchedulerRun, openCoordinatorDatabase, registerWorkflow } from "./store.js";

type Runtime=Awaited<ReturnType<typeof openBbcSkillRuntime>>;
type Manifest=ReturnType<typeof localStagingManifest>;

interface NativeDriver {
  discover(signal:AbortSignal):Promise<readonly VerifiedBbcSource[]>;
  execute(input:SkillExecutionInput):Promise<SkillOutput>;
  validateCandidate(input:SkillExecutionInput,text:string):Promise<SkillOutput>;
  modelInput(input:SkillExecutionInput):Promise<unknown>;
}

type FilePin={readonly path:string;readonly sha256:string};
export interface P41LiveGrant {
  readonly instanceId:string;readonly ownerPrincipal:string;readonly scheduleId:string;
  readonly businessDate:string;readonly notBeforeMs:number;readonly expiresAtMs:number;
  readonly candidateCommit:string;readonly cliSha256:string;readonly nodeSha256:string;
  readonly skillDigest:string;readonly kitDigest:string;
  readonly nativeReceiptSha256:string;readonly driverSha256:string;
  readonly nativeFiles:Readonly<Record<string,FilePin>>;
  readonly qualityDriverSha256:string;readonly downloadDriverSha256:string;
  readonly runtimeManifestSha256:string;
  readonly codexPinSha256:string;
  readonly workerBindingSha256?:string;
  readonly approval:CodexQualificationApproval;
}

interface SignedGrant {readonly body:P41LiveGrant;readonly signature:string}
export interface P41ActivationTrust {
  readonly candidateCommit:string;readonly publicKeyPem:string;readonly publicKeySha256:string;
  readonly runtimeManifestSha256:string;readonly runtimeVerifierSha256:string;
}
export const P415_GRANT_DOMAIN="p415-owner-ed25519-single-video-v1:";


function physicalFile(path:string) {
  const stat=lstatSync(path);
  if(!isAbsolute(path)||!stat.isFile()||stat.nlink!==1||realpathSync(path)!==resolve(path))
    throw Error("BBC_STAGING_FILE_UNSAFE");
}

async function verifyNativePin(pin:FilePin) {
  physicalFile(pin.path);
  const hash=createHash("sha256");
  for await(const bytes of createReadStream(pin.path))hash.update(bytes);
  if(!digest(pin.sha256)||hash.digest("hex")!==pin.sha256)throw Error("BBC_STAGING_FILE_PIN_MISMATCH");
}

export function verifyP41LiveGrant(manifest:Manifest,trust:P41ActivationTrust,input:unknown,now:number):P41LiveGrant {
  const {body,signature}=(input??{}) as Partial<SignedGrant>;
  if(!body||typeof signature!=="string"||!/^[a-f0-9]{128}$/.test(signature)||
    !trust||!/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(trust.publicKeyPem)||
    !digest(trust.publicKeySha256)||createHash("sha256").update(trust.publicKeyPem).digest("hex")!==trust.publicKeySha256)
    throw Error("BBC_STAGING_OWNER_GRANT_REQUIRED");
  try {
    const publicKey=createPublicKey(trust.publicKeyPem);
    if(publicKey.asymmetricKeyType!=="ed25519"||
      !verify(null,Buffer.from(P415_GRANT_DOMAIN+commandDigest(body)),publicKey,Buffer.from(signature,"hex")))
      throw Error("BBC_STAGING_OWNER_GRANT_REQUIRED");
  } catch {throw Error("BBC_STAGING_OWNER_GRANT_REQUIRED");}
  if(!/^[a-f0-9]{40}$/.test(trust.candidateCommit)||body.candidateCommit!==trust.candidateCommit||
    body.skillDigest!==BBC_SKILL_DIGEST||body.kitDigest!==BBC_SKILL_CONTRACT.kitManifestSha256||
    !digest(body.cliSha256)||!digest(body.nodeSha256)||!digest(body.qualityDriverSha256)||!digest(body.downloadDriverSha256)||!digest(trust.runtimeManifestSha256)||!digest(trust.runtimeVerifierSha256)||body.runtimeManifestSha256!==trust.runtimeManifestSha256)
    throw Error("BBC_STAGING_ACTIVATION_PIN_MISMATCH");
  if(body.instanceId!==manifest.instanceId||body.ownerPrincipal!==manifest.scope.target.ownerUid||
    !identifier(body.scheduleId)||!validBusinessDate(body.businessDate)||!instant(body.notBeforeMs)||
    !instant(body.expiresAtMs)||body.expiresAtMs<=now||body.notBeforeMs>=body.expiresAtMs||
    taipeiBusinessDate(body.notBeforeMs)!==body.businessDate||body.notBeforeMs<dayWindow(body.businessDate).dueMs||
    body.expiresAtMs>=dayWindow(body.businessDate).deadlineMs||
    !digest(body.nativeReceiptSha256)||!digest(body.driverSha256)||!digest(body.codexPinSha256))
    throw Error("BBC_STAGING_OWNER_GRANT_REQUIRED");
  const grant=body.approval;
  if(!grant||grant.instanceId!==body.instanceId||grant.businessDate!==body.businessDate||grant.plan!=="plus"||
    grant.dailyCalls>3||!grant.approvedBudget||grant.validUntilMs!==body.expiresAtMs)
    throw Error("BBC_STAGING_BUDGET_NOT_APPROVED");
  const budget=codexMonitoringBudget(grant);
  if(grant.approvedBudget.reference!==P415_BUDGET.reference||budget.perAttempt!==P415_BUDGET.perAttempt||
    budget.perVideo!==P415_BUDGET.perVideo)throw Error("BBC_STAGING_BUDGET_NOT_APPROVED");
  checkCodexLiveAuthorization(grant,Math.max(now,body.notBeforeMs));
  return body;
}

export function createP41WorkerCycle(options:{
  db:Database.Database;runtime:Runtime;directory:string;actor:SchedulerActor;scheduleId:string;
  clock:()=>number;workerCredential:string;discover:NativeDriver["discover"];checkGrant:()=>void;windowsPython?:string | undefined;
}) {
  const {db,runtime,directory,actor,scheduleId,clock,workerCredential,discover,checkGrant}=options;
  let running=false;
  return async ():Promise<string>=>{
    if(running)return "IN_PROGRESS";
    running=true;
    try{
      checkGrant();
      const now=clock();
      const timers=db.prepare(`SELECT t.schedule_id FROM autonomous_timers t JOIN scheduler_policies p USING(schedule_id)
        WHERE t.next_day IS NOT NULL AND p.status='ACTIVE'`).pluck().all() as string[];
      if(timers.length!==1||timers[0]!==scheduleId)throw Error("BBC_STAGING_SCHEDULE_NOT_BOUND");
      const day=taipeiBusinessDate(now);
      const previous=db.prepare("SELECT run_id FROM scheduler_occurrences WHERE schedule_id=? AND business_date=?")
        .pluck().get(scheduleId,day) as string|undefined;
      if(previous&&!activeSchedulerRun(db,previous,now))return "NO_ACTIVE_RUN";
      const wake=previous?{ok:true as const,value:previous}:await runtime.stagingTick(actor);
      if(!wake.ok)return wake.reason;
      const runId=wake.value;
      if(runId==="NO_DUE_TICK")return runId;
      const status=runtime.status(actor,runId);
      if(!status.ok)return status.reason;
      if(!status.value.admitted){
        const run=activeSchedulerRun(db,runId,clock());
        if(!run)return "NO_ACTIVE_RUN";
        const signal=AbortSignal.timeout(Math.min(30_000,Math.max(1,run.deadlineMs-clock())));
        const sources=await discover(signal);
        checkGrant();
        if(signal.aborted)return "DISCOVERY_TIMEOUT";
        const enqueued=runtime.enqueue(actor,runId,sources);
        if(!enqueued.ok)return enqueued.reason;
        if(!enqueued.value.jobs.length)return "NO_ELIGIBLE_SOURCE";
      }
      checkGrant();
      const claim=runtime.claim(actor,runId,workerCredential);
      if(claim.ok) {
        const step=await runtime.step(actor,workerCredential,claim.value,{id:P41_PROVIDER});
        if(!step.ok)return step.reason;
      } else if(claim.reason!=="BBC_SKILL_NO_CLAIM")return claim.reason;
      const complete=db.prepare(`SELECT j.job_id FROM bbc_skill_bindings b JOIN coordinator_jobs j USING(job_id)
        WHERE b.run_id=? AND j.stage='NATIVE_VALIDATION' AND j.status='COMPLETED'`).pluck().get(runId) as string|undefined;
      if(!complete)return claim.ok?"CHECKPOINTED":"NO_CLAIM";
      checkGrant();
      await stagePrivateMaterial(db,directory,actor,complete,options.windowsPython);
      return "PRIVATE_STAGED";
    }finally{running=false;}
  };
}

/** Host entry. In the absence of a signed activation file the Coordinator has no execution worker. */
export async function startP41LiveWorker(manifest:Manifest,directory:string,onState:(state:string)=>void,trust?:P41ActivationTrust) {
  const grantPath=join(directory,"credentials","p415-live-grant.json");
  if(existsSync(join(directory,"credentials","p414-live-grant.json")))throw Error("BBC_STAGING_LEGACY_GRANT_REJECTED");
  if(!existsSync(grantPath))return undefined;
  if(!trust)throw Error("BBC_STAGING_ACTIVATION_TRUST_REQUIRED");
  if(process.platform!=="win32"||basename(directory)!==manifest.instanceId||realpathSync(directory)!==resolve(directory))
    throw Error("BBC_STAGING_WINDOWS_REQUIRED");
  function checkedBytes(file:string,sha?:string) {
    physicalFile(file);
    const raw=readFileSync(file);
    if(sha&&createHash("sha256").update(raw).digest("hex")!==sha)throw Error("BBC_STAGING_FILE_PIN_MISMATCH");
    return raw;
  }
  const grant=verifyP41LiveGrant(manifest,trust,JSON.parse(checkedBytes(grantPath).toString("utf8")),Date.now());
  const grantDigest=commandDigest(grant);
  function checkGrant() {
    const current=verifyP41LiveGrant(manifest,trust!,JSON.parse(checkedBytes(grantPath).toString("utf8")),Date.now());
    if(commandDigest(current)!==grantDigest)throw Error("BBC_STAGING_OWNER_GRANT_CHANGED");
  }
  const binding=readWorkerBinding(join(directory,"credentials","p417-worker-binding.json"),grant.workerBindingSha256,manifest.instanceId);
  const pin=JSON.parse(checkedBytes(join(directory,"provider-cli-qualification-pin.json"),grant.codexPinSha256).toString("utf8").replace(/^\uFEFF/,""));
  if(pin.instanceId!==manifest.instanceId||pin.qualificationOnly!==true||pin.executionEnabled!==false||
    pin.remotePublisherEnabled!==false||pin.executableSha256!==grant.cliSha256||
    pin.plan!=="plus"||pin.accountSha256!==grant.approval.accountSha256||pin.usageAccountSha256!==grant.approval.usageAccountSha256||
    commandDigest(pin.ownerBinding)!==commandDigest(grant.approval.ownerBinding)||
    pin.home!==binding.codexHome)throw Error("BBC_STAGING_PROVIDER_PIN_MISMATCH");
  const root=join(directory,"native");
  const nativeReceipt=JSON.parse(checkedBytes(join(root,"Native-Qualification.json"),grant.nativeReceiptSha256).toString("utf8"));
  if(nativeReceipt.status!=="NATIVE_FIXTURES_PASS"||nativeReceipt.native?.kitVersion!=="1.2"||
    nativeReceipt.paidModelTurns!==0||nativeReceipt.networkSources!==0)throw Error("BBC_STAGING_NATIVE_RECEIPT_REQUIRED");
  const {nativeFiles}=grant;
  for(const name of ["ffmpeg","ffprobe","yt-dlp","python","whisper","whisperModel","dart"]){
    const pin=nativeFiles?.[name];
    if(!pin||pin.sha256!==nativeReceipt.tools?.[name]?.sha256||pin.path!==nativeReceipt.tools?.[name]?.path)
      throw Error("BBC_STAGING_NATIVE_RECEIPT_REQUIRED");
  }
  const libraries=nativeReceipt.tools.whisper.localLibraries;
  if(!libraries||!Object.keys(libraries).length)throw Error("BBC_STAGING_NATIVE_RECEIPT_REQUIRED");
  for(const [name,sha256] of Object.entries(libraries)){
    const file=nativeFiles["whisper-dll:"+name];
    if(!/^[A-Za-z0-9_.-]+[.]dll$/i.test(name)||!file||file.sha256!==sha256||
      file.path!==join(dirname(nativeFiles.whisper!.path),name))throw Error("BBC_STAGING_NATIVE_RECEIPT_REQUIRED");
  }
  for(const file of Object.values(nativeFiles))await verifyNativePin(file);
  await verifyNativePin({path:process.execPath,sha256:grant.nodeSha256});
  if(binding.nodeSha256!==grant.nodeSha256||binding.python!==nativeFiles.python!.path||
    binding.pythonSha256!==nativeFiles.python!.sha256||readWindowsToken(binding.python).sid!==binding.coordinatorSid)
    throw Error(WORKER_BOUNDARY_REQUIRED);
  const packageRoot=fileURLToPath(new URL("../../",import.meta.url));
  const verifier=join(packageRoot,"scripts","p416-runtime-integrity.mjs");
  await verifyNativePin({path:verifier,sha256:trust.runtimeVerifierSha256});
  const {verifyRuntimeManifest}=await import(pathToFileURL(verifier).href);
  await verifyRuntimeManifest(packageRoot,checkedBytes(join(root,"Runtime-Manifest.json")),trust.runtimeManifestSha256,grant.candidateCommit);
  const qualityDriver=resolve(packageRoot,"scripts/bbc-quality-v3.py"),downloadDriver=resolve(packageRoot,"skills/youtube-download/workflow.py");
  await verifyNativePin({path:qualityDriver,sha256:grant.qualityDriverSha256});
  await verifyNativePin({path:downloadDriver,sha256:grant.downloadDriverSha256});
  if(!process.env.LOCALAPPDATA||!isAbsolute(process.env.LOCALAPPDATA))throw Error("BBC_STAGING_NATIVE_SCRATCH_REQUIRED");
  const privateScratch=join(process.env.LOCALAPPDATA,"CodePilotStaging",manifest.instanceId,"native-scratch");
  openPrivatePublicationStaging(privateScratch,512*1024,nativeFiles.python!.path);
  openPrivatePublicationStaging(join(directory,manifest.privateStaging),512*1024,nativeFiles.python!.path);
  const env:NodeJS.ProcessEnv={BBC_ELP_PROJECT_ROOT:join(packageRoot,"native","elp"),BBC_ELP_DART_PATH:nativeFiles.dart!.path,
    BBC_RUNTIME_ROOT:packageRoot,BBC_QUALITY_DRIVER:qualityDriver,BBC_DOWNLOAD_DRIVER:downloadDriver,
    BBC_STAGE_SCRATCH:privateScratch,TEMP:privateScratch,TMP:privateScratch,
    PATH:dirname(process.execPath),PATHEXT:".COM;.EXE;.BAT;.CMD",PYTHONUTF8:"1",PYTHONNOUSERSITE:"1",PYTHONDONTWRITEBYTECODE:"1",
    FFMPEG_PATH:nativeFiles.ffmpeg!.path,FFPROBE_PATH:nativeFiles.ffprobe!.path,YT_DLP_PATH:nativeFiles["yt-dlp"]!.path,
    PYTHON_PATH:nativeFiles.python!.path,BBC_WHISPER_PATH:nativeFiles.whisper!.path,BBC_WHISPER_MODEL:nativeFiles.whisperModel!.path};
  for(const key of ["SystemRoot","WINDIR","ComSpec","USERPROFILE","LOCALAPPDATA"] as const)
    if(process.env[key])env[key]=process.env[key];
  await verifyNativePin({path:join(env.BBC_ELP_PROJECT_ROOT!,"tool","chatgpt_learning_kit","engine_vm.dart"),sha256:nativeReceipt.native.engineSha256});
  if(!nativeContract(env))throw Error("BBC_STAGING_NATIVE_RECEIPT_REQUIRED");
  const driverPath=join(packageRoot,"scripts","bbc-stage-driver.mjs");
  await verifyNativePin({path:driverPath,sha256:grant.driverSha256});
  const workerCredential=readWorkerCredential(binding);
  const rootScope=localStagingRoot(manifest.instanceId);
  const db=openCoordinatorDatabase(join(directory,manifest.database),rootScope);
  let stop=false,timer:ReturnType<typeof setTimeout>|undefined;
  let channel:Awaited<ReturnType<typeof openStagingWorkerChannel>>|undefined;
  try{
    const connection=channel=await openStagingWorkerChannel(manifest.instanceId,workerCredential,binding.workerSid);
    const transport=connection.transport;
    const driver:NativeDriver={
      discover:signal=>connection.call("discover",null,signal),
      execute:input=>connection.stage("native",input),
      modelInput:input=>connection.stage("prompt",input),
      validateCandidate:(input,text)=>connection.stage("candidate",input,text),
    };
    const adapter=openCodexStagingAdapter(grant.approval,transport,(input,text)=>driver.validateCandidate(input,text),Date.now,input=>driver.modelInput(input));
    checkGrant();
    const authority:SchedulerActor={principal:grant.ownerPrincipal,role:"OWNER",grantActive:true,
      requestId:"p414-"+grant.approval.reference,contract:rootScope.contract,
      flags:{toolsVisible:true,timer:true,scheduledAdmission:true,executor:true,autopublish:false},
      resources:{manualHeadroomVerified:true,manualDemand:false,automaticSlots:1,watermarksSafe:true},
      materialLookup:{checked:true,existingVideoIds:[]}};
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,Date.now());
    const runtime=await openBbcSkillRuntime(db,{owner:grant.ownerPrincipal,workerRuntime:manifest.workerRuntime,stagingOnly:true,
      enabled:true,artifactDirectory:join(directory,manifest.artifacts),adapters:[adapter],
      providers:[{id:P41_PROVIDER,capability:"CHATGPT_CODEPILOT",daily:adapter.qualification!.daily}],
      nativeFixture:input=>driver.execute(input),shortNativeProfile:true,nativeValidate:(srt,learning)=>validateNativeArtifacts(env,srt,learning),
      nativeScratch:privateScratch,nativePython:{executable:nativeFiles.python!.path,environment:env},checkLiveGrant:checkGrant},true);
    const cycle=createP41WorkerCycle({db,runtime,directory,actor:authority,scheduleId:grant.scheduleId,clock:Date.now,
      workerCredential,discover:signal=>driver.discover(signal),checkGrant,windowsPython:nativeFiles.python!.path});
    let armed=false,busy=false,closed=false;
    let finish!:()=>void;
    const stopped=new Promise<void>(resolve=>{finish=resolve;});
    function closeWorker(){
      if(closed)return;
      closed=true;
      void connection.close().finally(()=>{try{db.close();}finally{finish();}}).catch(()=>onState("BBC_STAGING_WORKER_STOPPED"));
    }
    const run=async()=>{
      busy=true;
      try{
        if(Date.now()<grant.notBeforeMs||!connection.ready())return;
        checkGrant();
        await connection.call("authorize",{signed:JSON.parse(checkedBytes(grantPath).toString("utf8")),executable:pin.executable},AbortSignal.timeout(30_000));
        if(!armed){
          const usage=verifyCodexUsage(await transport.readUsage(),grant.approval,Date.now());
          const result=runtime.wake.arm({actor:authority,modelUsage:{windows:usage},
            provider:{id:P41_PROVIDER,capability:"AUTONOMOUS_PROVIDER"}},grant.scheduleId);
          if(!result.ok)throw Error(result.reason);
          armed=true;
        }
        const state=await cycle();
        if(state!=="NO_DUE_TICK"&&state!=="NO_CLAIM")onState(state);
        if(["PRIVATE_STAGED","BBC_SKILL_EXECUTION_IN_DOUBT","BBC_CODEX_TOKEN_TARGET_REACHED",
          "BBC_CODEX_STOP_LINE","BBC_CODEX_INCLUDED_ONLY_UNPROVEN"].includes(state))stop=true;
      }catch(error){
        onState(error instanceof Error&&/^[A-Z0-9_]+$/.test(error.message)?error.message:"BBC_STAGING_WORKER_STOPPED");
        stop=true;
      }finally{
        busy=false;
        if(stop)closeWorker();else timer=setTimeout(()=>void run(),1000);
      }
    };
    timer=setTimeout(()=>void run(),0);
    return ()=>{stop=true;clearTimeout(timer);if(!busy)closeWorker();return stopped;};
  }catch(error){await channel?.close();db.close();throw error;}
}
