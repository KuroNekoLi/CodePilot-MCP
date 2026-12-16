import type Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateBbcLearningSidecar, validateBbcSrt } from "../workflows/bbc-quality.js";
import { openAutonomousRuntime, type AutonomousAuthority } from "./autonomous-runtime.js";
import { YOUTUBE_CHANNELS } from "./bbc-retention.js";
import {
  BBC_SKILL_CAPABILITY, BBC_SKILL_CONTRACT, BBC_SKILL_DIGEST, BBC_SKILL_STAGES, verifyBbcSkillFiles,
  type BbcSkillStage, type SkillBudget, type SkillExecutionInput, type SkillExecutionIntent, type SkillOutput,
  type SkillProviderAdapter, type StageArtifact, type VerifiedBbcSource,
} from "./bbc-skill-contract.js";
import {
  accept, budgetAdmission, commandDigest, count, dayWindow, digest, identifier, reject, runtimeAdmission, selectCandidates,
  taipeiBusinessDate, type Budget, type Decision,
} from "./schedule-policy.js";
import { observeSchedulerClock, schedulerRoot, type SchedulerActor } from "./scheduler-store.js";
import { isP41Scope, P41_PROVIDER } from "./staging-scope.js";
import { putCoordinatorFixtureArtifact, verifyCoordinatorFixtureArtifact } from "./server.js";
import {
  assertWorkerLease, authenticateWorker, BBC_WORKFLOW_ID, claimNextJob, completeValidatedBbcSkill, createScheduledJob,
  getJob, hashCanonical, listJobQualityReceipts, registerArtifact, reportCheckpoint, schedulerWorkRun, submitQualityReceipt,
  type CoordinatorJob, type Lease,
} from "./store.js";

const ZERO = {calls:0,tokens:0,currencyMinor:0};
const MAXIMUM = {calls:1,tokens:16,currencyMinor:0};
const MODEL_STAGES: readonly BbcSkillStage[] = ["SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"];
const exec=promisify(execFile);
const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const channels = new Set(YOUTUBE_CHANNELS.filter(x=>x.enabled).map(x=>x.id));
const object = (x:unknown): Record<string,unknown> => x && typeof x==="object" && !Array.isArray(x) ? x as Record<string,unknown> : {};
type Binding = {job_id:string;run_id:string;contract_digest:string;source_json:string};
type IntentRow = {state:"STARTED"|"SETTLED"|"REJECTED";result:string|null};
type WorkerLease = {readonly jobId:string;readonly runId:string;readonly workerId:string;readonly fence:number};
type AcquiredStage = {readonly replay:string} | {
  readonly job:CoordinatorJob;readonly source:VerifiedBbcSource;readonly intent:SkillExecutionIntent;
  readonly adapter:SkillProviderAdapter|undefined;readonly binding:Binding;
};
type ProviderRequest = { readonly id:string;readonly remaining?:Readonly<Record<string,number>> };
type SqlDb = Database.Database;
export interface BbcSkillConfig {
  readonly owner:string;
  readonly workerRuntime:string;
  readonly enabled?:boolean;
  readonly artifactDirectory:string;
  readonly providers:readonly SkillBudget[];
  readonly adapters:readonly SkillProviderAdapter[];
  readonly nativeFixture:(input:SkillExecutionInput)=>Promise<SkillOutput>;
  readonly nativeValidate?:(subtitlePath:string,learningPath:string)=>unknown;
  readonly shortNativeProfile?:true;
  /** Live Staging must use the same qualified Python as its Native driver. */
  readonly nativeScratch?:string;
  readonly nativePython?:{readonly executable:string;readonly environment:NodeJS.ProcessEnv};
  readonly checkLiveGrant?:()=>void;
  readonly clock?:()=>number;
  readonly stagingOnly?:true;
}

function verifyWorkflow(db:SqlDb): boolean {
  const workflow = db.prepare("SELECT version,stages_json FROM coordinator_workflows WHERE workflow_id=?").get(BBC_WORKFLOW_ID) as
    {version:string;stages_json:string}|undefined;
  return !!workflow && commandDigest({workflow_id:BBC_WORKFLOW_ID,version:workflow.version,stages:JSON.parse(workflow.stages_json)})===BBC_SKILL_CONTRACT.workflowDigest;
}

/** Explicit sandbox attachment to the Coordinator; the existing BBC workflow remains the stage authority. */
export async function openBbcSkillRuntime(db:SqlDb,config:BbcSkillConfig,initialize=false) {
  if (db.inTransaction) throw Error("BBC_SKILL_OUTSIDE_WRITER_REQUIRED");
  const scopeRoot = schedulerRoot(db);
  const staging=!!scopeRoot&&isP41Scope(scopeRoot.scope,scopeRoot.epoch);
  if (!scopeRoot || (staging ? config.stagingOnly!==true : scopeRoot.scope.environment!=="synthetic"||config.stagingOnly===true) ||
      scopeRoot.scope.workflowId!==BBC_WORKFLOW_ID ||
      scopeRoot.contract.kitDigest!==BBC_SKILL_CONTRACT.kitManifestSha256 || !isAbsolute(config.artifactDirectory) ||
      !identifier(config.owner) || !identifier(config.workerRuntime)) throw Error("BBC_SKILL_CONTRACT_MISMATCH");
  const root=scopeRoot;
  await verifyBbcSkillFiles();
  const selected = new Map<string,{spec:SkillBudget;adapter:SkillProviderAdapter}>();
  const specs=structuredClone(config.providers);
  const {owner,workerRuntime,nativeFixture,nativeValidate,checkLiveGrant,shortNativeProfile}=config;
  if(shortNativeProfile&&(!staging||!nativeValidate||!checkLiveGrant))throw Error("BBC_STAGING_NATIVE_GRANT_REQUIRED");
  const modelStage=(stage:string)=>shortNativeProfile
    ? ["TRANSCRIPTION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"].includes(stage)
    : (MODEL_STAGES as readonly string[]).includes(stage);
  const clock=config.clock ?? Date.now, enabled=config.enabled===true, artifactDirectory=resolve(config.artifactDirectory);
  if(staging&&(specs.length!==1||config.adapters.length!==1)) throw Error("BBC_SKILL_PROVIDER_CONTRACT_INVALID");
  for (const spec of specs) {
    const capability=staging?"CHATGPT_CODEPILOT":"SYNTHETIC";
    const adapter=config.adapters.find(x=>x.id===spec.id && x.capability===capability);
    const windows=spec.windows??[];
    const qualification=adapter?.qualification;
    if (selected.has(spec.id) || !identifier(spec.id) || spec.capability!==capability || !adapter ||
        (staging&&(spec.id!==P41_PROVIDER||!qualification||qualification.instanceId!==root.epoch||!adapter.admit||
          commandDigest(spec.daily)!==commandDigest(qualification.daily))) ||
        !Object.values(spec.daily).every(count) || spec.daily.currencyMinor!==0 ||
        new Set(windows.map(x=>x.id)).size!==windows.length ||
        windows.some(x=>!identifier(x.id)||!count(x.stopRemaining)||x.stopRemaining>100)) throw Error("BBC_SKILL_PROVIDER_CONTRACT_INVALID");
    if(qualification?.kind==="official-cli"&&(!staging||!nativeValidate||!checkLiveGrant||!config.nativePython||!isAbsolute(config.nativePython.executable)))
      throw Error("BBC_STAGING_NATIVE_GRANT_REQUIRED");
    selected.set(spec.id,{spec,adapter});
  }
  const pin=commandDigest([BBC_SKILL_DIGEST,owner,workerRuntime,enabled,artifactDirectory,specs,
    ...(staging?[config.adapters[0]!.qualification]:[]),...(shortNativeProfile?["short-native-v1"]:[])]);
  const wake=db.transaction(()=>{
    if(!verifyWorkflow(db)) throw Error("BBC_SKILL_WORKFLOW_MISMATCH");
    const hasMeta=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='bbc_skill_meta'").get();
    if(!hasMeta){
      if(!initialize)throw Error("BBC_SKILL_INITIALIZATION_REQUIRED");
      db.exec(`CREATE TABLE bbc_skill_meta (id INTEGER PRIMARY KEY CHECK(id=1), contract TEXT NOT NULL) STRICT;
        CREATE TABLE bbc_skill_bindings (
          job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs, run_id TEXT NOT NULL REFERENCES scheduler_runs,
          contract_digest TEXT NOT NULL CHECK(length(contract_digest)=64), source_json TEXT NOT NULL CHECK(json_valid(source_json))
        ) STRICT;
        CREATE TRIGGER bbc_skill_bindings_immutable BEFORE UPDATE ON bbc_skill_bindings
          BEGIN SELECT RAISE(ABORT,'BBC_SKILL_BINDING_IMMUTABLE'); END;
        CREATE TRIGGER bbc_skill_bindings_no_delete BEFORE DELETE ON bbc_skill_bindings
          BEGIN SELECT RAISE(ABORT,'BBC_SKILL_BINDING_IMMUTABLE'); END;
        CREATE TABLE bbc_skill_intents (
          job_id TEXT NOT NULL REFERENCES bbc_skill_bindings, fence INTEGER NOT NULL CHECK(fence>0),
          stage TEXT NOT NULL, intent_digest TEXT NOT NULL, provider TEXT, business_day TEXT NOT NULL,
          calls INTEGER NOT NULL, tokens INTEGER NOT NULL, currency INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('STARTED','SETTLED','REJECTED')), result TEXT,
          PRIMARY KEY(job_id,fence)
        ) STRICT;
        CREATE INDEX bbc_skill_budget ON bbc_skill_intents(provider,business_day);`);
      db.prepare("INSERT INTO bbc_skill_meta VALUES(1,?)").run(pin);
    }
    if (db.prepare("SELECT contract FROM bbc_skill_meta WHERE id=1").pluck().get()!==pin) throw Error("BBC_SKILL_CONTRACT_MISMATCH");
    return openAutonomousRuntime(db,{owner,workerRuntime,wakeEnabled:enabled,bbcWakeOnly:true,dailyBudget:ZERO},initialize);
  }).immediate();

  function writer<T>(actor:SchedulerActor,run:(now:number)=>Decision<T>):Decision<T> {
    return db.transaction(()=>{
      const now=clock();
      if(!observeSchedulerClock(db,now)) return reject("CLOCK_REVIEW");
      if(!enabled || actor.principal!==owner || !verifyWorkflow(db)) return reject("BBC_SKILL_NOT_ADMITTED");
      return run(now);
    }).immediate();
  }
  function worker(token:string,now:number) {
    try {
      const authenticated=authenticateWorker(db,token,now);
      return authenticated.capabilities.includes(BBC_SKILL_CAPABILITY) &&
        db.prepare("SELECT 1 FROM coordinator_workers WHERE worker_id=? AND platform=? AND runtime_id=?")
          .get(authenticated.worker_id,staging?"win32":"linux",workerRuntime) ? authenticated.worker_id : undefined;
    } catch(error) {
      if (error instanceof Error && error.message.startsWith("COORDINATOR_AUTH_")) return undefined;
      throw error;
    }
  }

  function enqueue(actor:SchedulerActor,runId:string,sources:readonly VerifiedBbcSource[]):Decision<{jobs:string[];shortfall:number}> {
    return writer(actor,now=>{
      const run=schedulerWorkRun(db,{actor,runId},BBC_WORKFLOW_ID,now);
      if(!run) return reject("BBC_SKILL_RUN_STOPPED");
      if(staging&&run.snapshot.targetCount!==1)return reject("STAGING_SCHEDULE_INVALID");
      if(actor.materialLookup.checked!==true) return reject("BBC_SKILL_MATERIAL_LOOKUP_REQUIRED");
      const countAt=(column:string,value:string)=>Number(db.prepare(`SELECT count(*) FROM scheduler_run_jobs x
        JOIN scheduler_occurrences o USING(run_id) WHERE ${column}=?`).pluck().get(value));
      const scheduled=countAt("o.business_date",run.businessDate), inRun=countAt("o.run_id",runId);
      const remaining=Math.min((staging?1:5)-scheduled,run.snapshot.targetCount-inRun);
      const jobs:string[]=[];
      if(remaining<=0) return accept({jobs,shortfall:Math.max(0,run.snapshot.targetCount-inRun)});
      const approved=sources.filter(x=>digest(x.evidenceSha256) && x.title.trim().length>0 && x.title.length<=500);
      // Keep all verified sources for collision detection before intersecting allowlists.
      const allowed=run.snapshot.allowedChannelIds.filter(id=>channels.has(id));
      if(!allowed.length) return reject("BBC_SKILL_NO_APPROVED_SOURCE");
      const existing=db.prepare(`SELECT job_key FROM coordinator_jobs WHERE workflow_id=? AND job_key IN (
        SELECT json_extract(value,'$.videoId') FROM json_each(?)
        UNION SELECT 'bbc-'||json_extract(value,'$.videoId') FROM json_each(?))`);
      const videos=JSON.stringify(approved.map(({videoId})=>({videoId})));
      const known=(existing.pluck().all(BBC_WORKFLOW_ID,videos,videos) as string[]).map(x=>x.length===11?x:x.slice(4));
      const picks=selectCandidates(approved,dayWindow(run.businessDate),remaining,allowed,now,
        [...known,...actor.materialLookup.existingVideoIds]);
      if(!picks.ok) return picks;
      for(const pick of picks.value as readonly VerifiedBbcSource[]){
        const job=createScheduledJob(db,{actor,runId,source:pick},{
          job_key:pick.videoId,title:pick.title,stage:"DISCOVERY",max_attempts:3,checkpoint:{
            source_channel_id:pick.channelId,source_url:"https://www.youtube.com/watch?v="+pick.videoId,
            published_at:new Date(pick.publishedAtMs!).toISOString(),published_at_precision:"actual",
          },
        },now);
        if(!job) continue;
        db.prepare("INSERT INTO bbc_skill_bindings VALUES(?,?,?,?)").run(job.job_id,runId,BBC_SKILL_DIGEST,JSON.stringify(pick));
        jobs.push(job.job_id);
      }
      return accept({jobs,shortfall:Math.max(0,run.snapshot.targetCount-inRun-jobs.length)});
    });
  }

  function claim(actor:SchedulerActor,runId:string,token:string):Decision<WorkerLease> {
    return writer(actor,now=>{
      const workerId=worker(token,now);
      if(!workerId) return reject("BBC_SKILL_WORKER_DENIED");
      const job=claimNextJob(db,workerId,BBC_WORKFLOW_ID,shortNativeProfile?300000:30000,now,undefined,1,undefined,undefined,false,
        BBC_SKILL_STAGES,false,false,false,{actor,runId,skillDigest:BBC_SKILL_DIGEST});
      return job ? accept({jobId:job.job_id,runId,workerId,fence:job.fencing_token}) : reject("BBC_SKILL_NO_CLAIM");
    });
  }

  function status(actor:SchedulerActor,runId:string) {
    return db.transaction(()=>{
      if(actor.principal!==owner || actor.role!=="OWNER" || !runtimeAdmission(root.contract,actor.contract,true).ok)
        return reject("BBC_SKILL_NOT_ADMITTED");
      const target=db.prepare(`SELECT json_extract(p.body,'$.targetCount') FROM scheduler_occurrences o
        JOIN scheduler_policy_revisions p ON p.schedule_id=o.schedule_id AND p.revision=o.revision AND p.digest=o.policy_digest
        WHERE o.run_id=?`)
        .pluck().get(runId);
      if(!count(target) || target<1 || target>5) return reject("BBC_SKILL_RUN_NOT_FOUND");
      const rows=db.prepare(`SELECT count(*) AS admitted,
        coalesce(sum(CASE WHEN j.status='REVIEW_REQUIRED' THEN 1 ELSE 0 END),0) AS review_required,
        coalesce(sum(CASE WHEN j.stage='NATIVE_VALIDATION' AND j.status='COMPLETED' AND EXISTS (
          SELECT 1 FROM coordinator_artifact_refs r WHERE r.job_id=j.job_id AND r.artifact_type='validated_elp_artifact'
          AND r.sha256=json_extract(j.checkpoint_json,'$.validated_elp_artifact')) THEN 1 ELSE 0 END),0) AS validated
        FROM bbc_skill_bindings b JOIN coordinator_jobs j USING(job_id)
        WHERE b.run_id=? AND b.contract_digest=?`).get(runId,BBC_SKILL_DIGEST) as
        {admitted:number;review_required:number;validated:number};
      return accept({...rows,target,shortfall:Math.max(0,target-rows.validated)});
    })();
  }

  function check(actor:SchedulerActor,token:string,lease:WorkerLease,now:number) {
    if (worker(token,now)!==lease.workerId) return reject("BBC_SKILL_WORKER_DENIED");
    const job=getJob(db,lease.jobId);
    const binding=db.prepare("SELECT * FROM bbc_skill_bindings WHERE job_id=?").get(lease.jobId) as Binding|undefined;
    if(!job || job.fencing_token!==lease.fence || job.lane!=="SCHEDULED" ||
        binding?.run_id!==lease.runId || binding.contract_digest!==BBC_SKILL_DIGEST) return reject("BBC_SKILL_STALE_FENCE");
    const run=schedulerWorkRun(db,{actor,runId:lease.runId},BBC_WORKFLOW_ID,now);
    if(!run) return reject("BBC_SKILL_RUN_STOPPED");
    const stored=db.prepare("SELECT state,result FROM bbc_skill_intents WHERE job_id=? AND fence=?").get(lease.jobId,lease.fence) as IntentRow|undefined;
    return accept({job,binding,stored,run});
  }

  function modelPermit(request:ProviderRequest|undefined,now:number):Decision<SkillProviderAdapter> {
    const chosen=request?selected.get(request.id):undefined;
    if(!chosen) return reject("BBC_SKILL_PROVIDER_UNAVAILABLE");
    for (const window of chosen.spec.windows??[]) {
      const value=request?.remaining?.[window.id];
      if(value===undefined || !Number.isFinite(value) || value<0 || value>100) return reject("BBC_SKILL_USAGE_UNVERIFIED");
      if(value<=window.stopRemaining) return reject("BBC_SKILL_PROVIDER_STOP_LINE");
    }
    const businessDay=taipeiBusinessDate(now);
    const requested=chosen.adapter.qualification?.maximum??MAXIMUM;
    const spent=db.prepare(`SELECT coalesce(sum(calls),0) AS calls,coalesce(sum(tokens),0) AS tokens,
      coalesce(sum(currency),0) AS currencyMinor FROM bbc_skill_intents WHERE provider=? AND business_day=?`)
      .get(chosen.spec.id,businessDay) as Budget;
    if(staging) {
      if(db.prepare("SELECT 1 FROM bbc_skill_intents WHERE provider=? AND state='STARTED' LIMIT 1").get(chosen.spec.id))
        return reject("BBC_SKILL_EXECUTION_IN_DOUBT");
      if(spent.tokens>chosen.spec.daily.tokens || db.prepare("SELECT 1 FROM bbc_skill_intents WHERE provider=? AND business_day=? AND tokens>? LIMIT 1")
        .get(chosen.spec.id,businessDay,requested.tokens)) return reject("BBC_CODEX_TOKEN_TARGET_REACHED");
    }
    // Reserve the estimate before dispatch. Successful metering settles the observed tokens.
    const permitted=budgetAdmission(chosen.spec.daily,spent,ZERO,requested);
    return permitted.ok?accept(chosen.adapter):permitted;
  }

  function observeModelTokens(intent:SkillExecutionIntent,workerId:string,tokens:number) {
    db.transaction(()=>{
      const recorded=db.prepare("SELECT 1 FROM coordinator_events WHERE event_id=?").get(commandDigest([intent.id,"model-tokens"]));
      if(recorded) return;
      const updated=db.prepare("UPDATE bbc_skill_intents SET tokens=? WHERE job_id=? AND fence=? AND intent_digest=? AND state='STARTED'")
        .run(tokens,intent.jobId,intent.fence,intent.id);
      if(updated.changes===1) db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,payload_json,occurred_at_ms) VALUES(?,?,?,?,'BBC_CODEX_TOKENS_OBSERVED',?,?)")
        .run(commandDigest([intent.id,"model-tokens"]),BBC_WORKFLOW_ID,intent.jobId,workerId,JSON.stringify({intentId:intent.id,tokens}),clock());
    }).immediate();
  }

  async function readJobArtifact(jobId:string,sha:string):Promise<Buffer> {
    if(!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND sha256=?").get(jobId,sha))
      throw Error("BBC_SKILL_ARTIFACT_NOT_REGISTERED");
    return readFile((await verifyCoordinatorFixtureArtifact(artifactDirectory,sha)).path);
  }

  async function prepareLearningPlan(subtitle:Buffer) {
    const work=await mkdtemp(join(config.nativeScratch??tmpdir(),"bp-"));
    const path=join(work,"fixture.srt");
    try {
      await writeFile(path,subtitle,{flag:"wx",mode:0o600});
      const nativeWork=shortNativeProfile&&config.nativeScratch?join(work,"k"):undefined;
      const script=fileURLToPath(new URL(nativeWork?"../../skills/learning-content/chatgpt-learning-kit/learning_kit.py":
        "../../skills/learning-content/workflow.py",import.meta.url));
      const python=config.nativePython;
      const executable=python?.executable??process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3");
      const {stdout}=await exec(executable,[script,"prepare","--srt",path,...(nativeWork?["--work",nativeWork]:[])],{
        encoding:"utf8",timeout:30_000,maxBuffer:256*1024,windowsHide:true,
        env:{...(python?.environment??{PATH:process.env.PATH}),HOME:work,TMPDIR:work,TEMP:work,TMP:work,LANG:"C.UTF-8",PYTHONUTF8:"1"},
      });
      const response=object(JSON.parse(stdout));
      let plan=response;
      if(nativeWork){
        const rows=response.results;
        if(!Array.isArray(rows)||rows.length!==1||object(rows[0]).status!=="prepared")throw Error("BBC_SKILL_KIT_PREPARE_FAILED");
        const metadata=object(JSON.parse(await readFile(join(nativeWork,"manifest.json"),"utf8")));
        if(!Array.isArray(metadata.jobs)||metadata.jobs.length!==1)throw Error("BBC_SKILL_KIT_PREPARE_FAILED");
        const job=object(metadata.jobs[0]);
        if(!digest(job.jobId)||object(rows[0]).jobId!==job.jobId)throw Error("BBC_SKILL_KIT_PREPARE_FAILED");
        plan={status:"prepared",source:job.sourcePath,jobId:job.jobId,jobDirectory:join(nativeWork,job.jobId),chunkIds:job.chunks};
      }
      const chunkIds=plan.chunkIds;
      const folder=typeof plan.jobDirectory==="string" ? resolve(plan.jobDirectory) : "";
      const subpath=relative(work,folder);
      if(plan.status!=="prepared" || !digest(plan.jobId) || plan.source!==path ||
          !folder || !subpath || subpath===".." || subpath.startsWith(".."+sep) || isAbsolute(subpath) ||
          !Array.isArray(chunkIds) || chunkIds.length===0 || chunkIds.length>256 || !chunkIds.every(digest))
        throw Error("BBC_SKILL_KIT_PREPARE_FAILED");
      if(staging&&chunkIds.length!==1)throw Error("BBC_STAGING_SINGLE_CHUNK_REQUIRED");
      const requests=await Promise.all(chunkIds.map(async id=>{
        const payload=object(JSON.parse(await readFile(join(folder,id+".request.json"),"utf8")));
        if(payload.chunkId!==id) throw Error("BBC_SKILL_KIT_REQUEST_MISMATCH");
        return payload;
      }));
      return Buffer.from(JSON.stringify({jobId:plan.jobId,requests}));
    }finally{await rm(work,{recursive:true,force:true});}
  }

  async function portableValidation(input:SkillExecutionInput):Promise<SkillOutput> {
    const hashes=object(input.checkpoint.hashes);
    const media=String(hashes.media),subtitle=String(hashes.subtitle),learning=String(hashes.learning_content);
    if(![media,subtitle,learning].every(digest)) throw Error("BBC_SKILL_VALIDATION_INPUT_REQUIRED");
    const [audio,srt,document]=await Promise.all([media,subtitle,learning].map(input.readArtifact));
    const srtResult=validateBbcSrt(srt!.toString("utf8"),Number(object(input.checkpoint.v3_preflight).duration_ms));
    if(!audio?.length || !srt?.length || !srtResult.ok || !document?.length) throw Error("BBC_SKILL_VALIDATION_INPUT_REQUIRED");
    let native:Record<string,unknown>|undefined;
    const work=await mkdtemp(join(config.nativeScratch??tmpdir(),"bv-"));
    try {
      const path=join(work,"fixture.srt"),json=join(work,"fixture.learning.json");
      await Promise.all([writeFile(path,srt,{flag:"wx",mode:0o600}),writeFile(json,document,{flag:"wx",mode:0o600})]);
      const kit=await validateBbcLearningSidecar(path,json,work,undefined,config.nativePython);
      const rows=object(kit.kit_report).results;
      if(!Array.isArray(rows) || rows.length!==1 || object(rows[0]).status!=="valid" ||
          kit.srt_sha256!==subtitle || kit.learning_content_sha256!==learning)
        throw Error("BBC_SKILL_LEARNING_VALIDATION_FAILED");
      if(input.intent.stage==="NATIVE_VALIDATION"&&nativeValidate){
        checkLiveGrant?.();
        const result=object(nativeValidate(path,json));
        if(result.status!=="PASSED"||result.engine!=="ELP Dart VM"||result.subtitle_sha256!==subtitle||result.learning_content_sha256!==learning)
          throw Error("BBC_ELP_NATIVE_VALIDATION_FAILED");
        native={engine:result.engine,report_digest:commandDigest(result.report)};
      }
    } finally { await rm(work,{recursive:true,force:true}); }
    const values={media,subtitle,learning_content:learning};
    const dependency=hashCanonical(values);
    if(input.intent.stage==="CONTENT_VALIDATION") return {
      artifacts:[{type:"learning_content",bytes:document,dependency:subtitle}],
      receipts:[{type:"content_validation",validator:"elp-kit-1.2",dependency,payload:{ok:true,stale:false,hashes:values}}],
    };
    const payload={status:"PASSED",validation_scope:native?"windows-dart-vm":"portable-kit-fixture",
      subtitle_sha256:subtitle,learning_content_sha256:learning,...native};
    const evidence=listJobQualityReceipts(db,input.intent.jobId).map(row=>{
      const record=object(row);
      return {type:record.receipt_type,sha256:record.receipt_sha256,stage:record.stage};
    });
    const manifest={schema:"validated-elp-artifact-v1",skill_digest:BBC_SKILL_DIGEST,workflow:BBC_WORKFLOW_ID,
      video_id:input.source.videoId,run_id:input.intent.runId,source_sha256:input.checkpoint.skill_source_sha256,
      elp_kit_plan_sha256:input.checkpoint.elp_kit_plan_sha256,
      hashes:values,transcript_path:input.checkpoint.v3_transcript_path,quality_scope:payload.validation_scope,
      evidence:[...evidence,{type:"native_validation",sha256:hashCanonical(payload),stage:"NATIVE_VALIDATION"}]};
    return {
      artifacts:[{type:"validated_elp_artifact",bytes:Buffer.from(JSON.stringify(manifest)),dependency}],
      receipts:[{type:"native_validation",validator:native?"elp-dart-vm-1.2":"elp-kit-1.2-linux-fixture",dependency,payload}],
    };
  }

  function validateOutput(job:CoordinatorJob,out:SkillOutput,path:SkillExecutionInput["transcriptPath"]) {
    const patch=out.checkpoint??{};
    if(["source_url","source_channel_id","published_at","published_at_precision","skill_source_sha256","skill_source_dependency",
      "validated_elp_artifact","elp_kit_plan_sha256","local_publication","firebase_readback"].some(key=>Object.hasOwn(patch,key)))
      throw Error("BBC_SKILL_IMMUTABLE_CHECKPOINT");
    if (job.stage==="TRANSCRIPTION" && (!path||patch.v3_transcript_path!==path)) throw Error("BBC_SKILL_TRANSCRIPT_PATH_MISMATCH");
    if (job.stage==="DOWNLOAD" && patch.quality_pipeline_version!==3) throw Error("BBC_SKILL_V3_REQUIRED");
    if ((out.artifacts?.length??0)>200 || (out.receipts?.length??0)>20 ||
        out.artifacts?.some(a=>!digest(a.dependency)||a.bytes.length===0||a.bytes.length>8*1024*1024) ||
        out.receipts?.some(a=>!digest(a.dependency))) throw Error("BBC_SKILL_ARTIFACT_INVALID");
  }

  async function step(actor:SchedulerActor,token:string,lease:WorkerLease,request?:ProviderRequest):Promise<Decision<string>> {
    if(db.inTransaction) throw Error("BBC_SKILL_OUTSIDE_WRITER_REQUIRED");
    if(shortNativeProfile)checkLiveGrant!();
    const unfinished=(jobId:string,stage:string)=>db.prepare(`SELECT 1 FROM bbc_skill_intents
      WHERE job_id=? AND stage=? AND provider IS NOT NULL AND state='STARTED' LIMIT 1`).get(jobId,stage);
    let qualificationStart=false;
    let metered:Awaited<ReturnType<NonNullable<SkillProviderAdapter["admit"]>>>|undefined;
    if(staging) {
      const preflight=writer(actor,now=>{
        const checked=check(actor,token,lease,now);
        if(!checked.ok) return checked;
        const {job,stored}=checked.value;
        if(stored?.state==="SETTLED") return accept(undefined);
        if(stored||unfinished(job.job_id,job.stage)) return reject("BBC_SKILL_EXECUTION_IN_DOUBT");
        if(!modelStage(job.stage)) return accept(undefined);
        try {assertWorkerLease(db,lease.jobId,lease.workerId,lease.fence,now);}
        catch {return reject("BBC_SKILL_STALE_FENCE");}
        const permitted=modelPermit(request,now);
        if(!permitted.ok) return permitted;
        const prior=db.prepare("SELECT 1 FROM bbc_skill_intents WHERE provider=? AND business_day=? LIMIT 1")
          .get(permitted.value.id,taipeiBusinessDate(now));
        return accept({adapter:permitted.value,initial:!prior});
      });
      if(!preflight.ok)return preflight;
      if(preflight.value) {
        qualificationStart=preflight.value.initial;
        try {metered=await preflight.value.adapter.admit!(qualificationStart);}
        catch(error) {
          const reason=error instanceof Error&&/^BBC_CODEX_[A-Z_]+$/.test(error.message)?error.message:"BBC_CODEX_USAGE_UNVERIFIED";
          return reject(reason);
        }
      }
    }
    const acquired=writer<AcquiredStage>(actor,now=>{
      const checked=check(actor,token,lease,now);
      if(!checked.ok) return checked;
      const {job,binding,stored,run}=checked.value;
      if(stored?.state==="SETTLED") return accept({replay:stored.result!} as const);
      if(stored) return reject("BBC_SKILL_EXECUTION_IN_DOUBT");
      try { assertWorkerLease(db,lease.jobId,lease.workerId,lease.fence,now); }
      catch(error) { if(error instanceof Error&&error.message==="COORDINATOR_LEASE_LOST")return reject("BBC_SKILL_STALE_FENCE"); throw error; }
      const stage=BBC_SKILL_STAGES.find(value=>value===job.stage);
      if(!stage) return reject("BBC_SKILL_PUBLICATION_FORBIDDEN");
      if(stage==="LEARNING_CONTENT_GENERATION" && !db.prepare(`SELECT 1 FROM coordinator_artifact_refs
        WHERE job_id=? AND artifact_type='elp_kit_plan' AND sha256=? AND dependency_hash=?`)
        .get(job.job_id,job.checkpoint.elp_kit_plan_sha256??null,object(job.checkpoint.hashes).subtitle??null))
        return reject("BBC_SKILL_KIT_PLAN_REQUIRED");
      const source=JSON.parse(binding.source_json) as VerifiedBbcSource;
      let adapter:SkillProviderAdapter|undefined;
      if(modelStage(stage)){
        if(staging&&unfinished(job.job_id,stage))return reject("BBC_SKILL_EXECUTION_IN_DOUBT");
        if(staging&&(!metered||metered.observedAtMs>now||now-metered.observedAtMs>15_000))return reject("BBC_CODEX_USAGE_STALE");
        const admitted=modelPermit(request,now);
        if(!admitted.ok) return admitted;
        adapter=admitted.value;
      }
      const inputDigest=commandDigest([BBC_SKILL_DIGEST,job.job_id,stage,job.checkpoint,binding.source_json]);
      const intent:SkillExecutionIntent={id:commandDigest([job.job_id,lease.fence,inputDigest]),jobId:job.job_id,
        runId:lease.runId,stage,fence:lease.fence,inputDigest,skillDigest:BBC_SKILL_DIGEST,deadlineMs:run.deadlineMs,
        providerId:adapter?.id??null,...(staging?{leaseUntilMs:job.lease_until_ms!,qualificationStart}:{})};
      const max=adapter?(adapter.qualification?.maximum??MAXIMUM):ZERO;
      db.prepare("INSERT INTO bbc_skill_intents VALUES(?,?,?,?,?,?,?,?,?,'STARTED',NULL)").run(
        job.job_id,lease.fence,stage,intent.id,intent.providerId,run.businessDate,max.calls,max.tokens,max.currencyMinor);
      if(adapter&&metered) db.prepare(`INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,payload_json,occurred_at_ms)
        VALUES(?,?,?,?,'BBC_CODEX_ATTEMPT_ADMITTED',?,?)`).run(intent.id,BBC_WORKFLOW_ID,job.job_id,lease.workerId,
        JSON.stringify({intentId:intent.id,usage:metered,maximum:max,fence:lease.fence,stage}),now);
      return accept({job,source,intent,adapter,binding});
    });
    if(!acquired.ok) return acquired;
    if("replay" in acquired.value) return accept(acquired.value.replay);
    const {job,source,intent,adapter,binding}=acquired.value;
    const c=object(job.checkpoint.v3_source_caption),s=object(c.source_evidence);
    const official=c.source_state==="PROVIDED_EN"&&c.status==="AVAILABLE"&&c.kind==="human"&&s.metadata_field==="subtitles"&&
      s.video_id===source.videoId&&s.channel_id===source.channelId&&s.automatic===false&&s.translated===false&&/^en(?:-[a-z]{2,8})*$/i.test(String(s.native_language));
    const route=job.checkpoint.p415_transcript_route;
    const transcriptPath=intent.stage==="TRANSCRIPTION"?
      (shortNativeProfile?(route==="PUBLISHER"||route==="ASR"?route:undefined):(official?"PUBLISHER":"ASR")):undefined;
    const input:SkillExecutionInput={intent,source,checkpoint:job.checkpoint,readArtifact:sha=>readJobArtifact(job.job_id,sha),
      ...(transcriptPath?{transcriptPath}:{})};
    const anchor={source,runId:binding.run_id,contract:BBC_SKILL_DIGEST};
    const fence:Lease={worker_id:lease.workerId,fencing_token:lease.fence};
    let output:SkillOutput;
    let written: {artifact:StageArtifact;stored:Awaited<ReturnType<typeof putCoordinatorFixtureArtifact>>}[];
    try {
      const learningPlan=intent.stage==="LEARNING_CONTENT_GENERATION"
        ? object(JSON.parse((await input.readArtifact(String(job.checkpoint.elp_kit_plan_sha256))).toString("utf8")))
        : null;
      if(learningPlan && (!digest(learningPlan.jobId)||!Array.isArray(learningPlan.requests)||!learningPlan.requests.length))
        throw Error("BBC_SKILL_KIT_PLAN_REQUIRED");
      if(staging&&learningPlan&&(learningPlan.requests as unknown[]).length!==1)
        throw Error("BBC_STAGING_SINGLE_CHUNK_REQUIRED");
      const executionInput=learningPlan
        ? {...input,learningPlan:{jobId:learningPlan.jobId as string,requests:learningPlan.requests as unknown[]}} : input;
      const start=clock();
      if(start>=intent.deadlineMs || start>=job.lease_until_ms!) throw Error("BBC_SKILL_RUN_STOPPED");
      const beforeDispatch=adapter?.qualification?.kind==="official-cli"?()=>{
        checkLiveGrant!();
        const authorized=writer(actor,now=>{
          const checked=check(actor,token,lease,now);
          if(!checked.ok)return checked;
          const current=checked.value;
          if(current.job.stage!==intent.stage||!db.prepare(`SELECT 1 FROM bbc_skill_intents
            WHERE job_id=? AND fence=? AND intent_digest=? AND state='STARTED'`).get(job.job_id,lease.fence,intent.id))
            return reject("BBC_SKILL_INTENT_STALE");
          try {assertWorkerLease(db,lease.jobId,lease.workerId,lease.fence,now);}
          catch{return reject("BBC_SKILL_STALE_FENCE");}
          return accept(undefined);
        });
        if(!authorized.ok)throw Error(authorized.reason);
      }:undefined;
      output=intent.stage==="DISCOVERY"
        ? {artifacts:[{type:"skill_source",bytes:Buffer.from(JSON.stringify(anchor)),dependency:commandDigest(anchor)}]}
        : intent.stage==="CONTENT_VALIDATION"||intent.stage==="NATIVE_VALIDATION" ? await portableValidation(input)
        : adapter ? await adapter.execute(executionInput,staging?tokens=>observeModelTokens(intent,lease.workerId,tokens):undefined,beforeDispatch) : await nativeFixture(input);
      validateOutput(job,output,transcriptPath);
      if(intent.stage==="SUBTITLE_REVIEW"){
        const subtitle=output.artifacts?.find(a=>a.type==="bilingual_srt");
        if(!subtitle || sha(subtitle.bytes)!==object(job.checkpoint.hashes).subtitle) throw Error("BBC_SKILL_SUBTITLE_VALIDATION_FAILED");
        const bytes=await prepareLearningPlan(subtitle.bytes);
        output={...output,artifacts:[...(output.artifacts??[]),{type:"elp_kit_plan",bytes,dependency:sha(subtitle.bytes)}],
          checkpoint:{...output.checkpoint,elp_kit_plan_sha256:sha(bytes)}};
      }
      if(shortNativeProfile)checkLiveGrant!();
      const completed=clock();
      if(completed>=intent.deadlineMs || completed>=job.lease_until_ms!) throw Error("BBC_SKILL_RUN_STOPPED");
      written=[];
      for(const artifact of output.artifacts??[]) written.push({artifact,stored:await putCoordinatorFixtureArtifact(artifactDirectory,artifact.bytes)});
    } catch(error) {
      return rejectStep(actor,token,lease,fence,intent,error);
    }
    return writer(actor,now=>{
      const checked=check(actor,token,lease,now);
      if(!checked.ok) return checked;
      if(checked.value.job.stage!==intent.stage ||
          commandDigest([BBC_SKILL_DIGEST,job.job_id,intent.stage,checked.value.job.checkpoint,binding.source_json])!==intent.inputDigest)
        return reject("BBC_SKILL_INTENT_STALE");
      try {
        return db.transaction(()=>{
          for(const {artifact,stored} of written) registerArtifact(db,job.job_id,fence,{
            sha256:stored.sha256,size_bytes:stored.size_bytes,artifact_type:artifact.type,storage_key:stored.storage_key,dependency_hash:artifact.dependency,
          },now);
          for(const receipt of output.receipts??[]) submitQualityReceipt(db,job.job_id,fence,{
            receipt_type:receipt.type,receipt_sha256:hashCanonical(receipt.payload),dependency_hash:receipt.dependency,
            validator_version:receipt.validator,payload:receipt.payload,
          },now);
          const first=written[0]?.stored;
          if(staging&&adapter&&output.providerUsage) db.prepare(`INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,payload_json,occurred_at_ms)
            VALUES(?,?,?,?,'BBC_CODEX_ATTEMPT_COMPLETED',?,?)`).run(commandDigest([intent.id,"completed"]),BBC_WORKFLOW_ID,job.job_id,
            lease.workerId,JSON.stringify({intentId:intent.id,usage:output.providerUsage,artifacts:written.map(item=>item.stored.sha256)}),now);
          const result=intent.stage==="NATIVE_VALIDATION"
            ? (completeValidatedBbcSkill(db,job.job_id,fence,first?.sha256??"",now),first!.sha256)
            : reportCheckpoint(db,job.job_id,fence,{stage:intent.stage,status:"PENDING",checkpoint:{
              ...output.checkpoint,...(intent.stage==="DISCOVERY"?{skill_source_sha256:first!.sha256,skill_source_dependency:commandDigest(anchor)}:{}),
            }},now).stage;
          db.prepare("UPDATE bbc_skill_intents SET state='SETTLED',result=? WHERE job_id=? AND fence=? AND intent_digest=?")
            .run(result,job.job_id,lease.fence,intent.id);
          return accept(result);
        })();
      } catch(error) { return rejectStep(actor,token,lease,fence,intent,error); }
    });
  }

  function rejectStep(actor:SchedulerActor,token:string,lease:WorkerLease,fence:Lease,intent:SkillExecutionIntent,error:unknown):Decision<never> {
    const raw=error instanceof Error?error.message:"";
    const reason=/^(BBC|COORDINATOR)_[A-Z0-9_]+(?::[a-z_]+)?$/.test(raw)?raw:"BBC_SKILL_QUALITY_OR_EXECUTION_FAILED";
    if(staging&&intent.providerId&&(reason==="BBC_CODEX_RESULT_UNKNOWN"||reason==="BBC_CODEX_TIMEOUT"||reason==="BBC_CODEX_TRANSPORT_FAILED"))
      return reject(reason); // Retain STARTED/charged. A different fence cannot launch this model stage again.
    if(reason==="BBC_SKILL_RUN_STOPPED"||reason==="COORDINATOR_LEASE_LOST") return reject(reason);
    return writer(actor,now=>{
      const checked=check(actor,token,lease,now);
      if(!checked.ok) return checked;
      try { assertWorkerLease(db,lease.jobId,lease.workerId,lease.fence,now); }
      catch(error) { if(error instanceof Error&&error.message==="COORDINATOR_LEASE_LOST")return reject("BBC_SKILL_STALE_FENCE"); throw error; }
      reportCheckpoint(db,lease.jobId,fence,{stage:intent.stage,status:"REVIEW_REQUIRED"},now);
      db.prepare("UPDATE bbc_skill_intents SET state='REJECTED',result=? WHERE job_id=? AND fence=? AND intent_digest=?")
        .run(reason,lease.jobId,lease.fence,intent.id);
      return reject(reason);
    });
  }

  function control(authority:AutonomousAuthority,command:Parameters<typeof wake.control>[1]) {
    return writer(authority.actor,now=>{
      const result=wake.control(authority,command,now);
      if(!result.ok) return result;
      if(command.type==="CONTROL_SCHEDULE" && command.action==="CANCEL"){
        db.prepare(`UPDATE coordinator_jobs SET status='CANCELLED',lease_owner=NULL,lease_until_ms=NULL,
          fencing_token=fencing_token+1,updated_at_ms=? WHERE status IN ('PENDING','RETRYABLE','RUNNING','REVIEW_REQUIRED')
          AND job_id IN (SELECT b.job_id FROM bbc_skill_bindings b JOIN scheduler_occurrences o USING(run_id) WHERE o.schedule_id=?)`)
          .run(now,command.scheduleId);
      }
      return result;
    });
  }
  async function stagingTick(actor:SchedulerActor) {
    if(!staging||actor.principal!==owner||actor.role!=="OWNER"||actor.grantActive!==true||
      !runtimeAdmission(root.contract,actor.contract,true).ok) return reject("BBC_SKILL_NOT_ADMITTED");
    try {
      const usage=await selected.get(P41_PROVIDER)!.adapter.admit!(true);
      const now=clock();
      return wake.tick({actor,provider:{id:P41_PROVIDER,capability:"AUTONOMOUS_PROVIDER"},
        modelUsage:{windows:usage}},now);
    } catch(error) {
      const reason=error instanceof Error&&/^BBC_CODEX_[A-Z_]+$/.test(error.message)?error.message:"BBC_CODEX_USAGE_UNVERIFIED";
      return reject(reason);
    }
  }
  return {wake:{arm:wake.arm,tick:staging?()=>reject("BBC_CODEX_USAGE_UNVERIFIED"):wake.tick,start:wake.start},stagingTick,
    enqueue,claim,step,control,status};
}
