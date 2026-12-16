import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BBC_SKILL_DIGEST } from "./bbc-skill-contract.js";
import { authority, day, deny, fixture, get, owner, root, scope, sha, source, time } from "./bbc-skill-runtime.fixture.js";
import { openFixturePublisherEffects, type FixturePublisherConfig } from "./publisher-effect.js";
import { initializePrivatePublicationStaging } from "../publisher/private-publication-staging.js";
import { catalogInboxBinding, type CatalogIdentity, type SyntheticCatalogReader } from "../publisher/catalog-readback.js";
import { CATALOG_PROTOCOL_3 } from "../publisher/catalog-contract.js";
import { canonicalLearningPublication } from "../workflows/bbc-firebase-sync.js";
import { commandDigest, dayWindow } from "./schedule-policy.js";
import {
  applyScheduledPublisherCommand, claimPublication, claimScheduledPublication, createJobs, executeSchedulerControl, getJob, openCoordinatorDatabase,
} from "./store.js";

type Publisher = ReturnType<typeof openFixturePublisherEffects>;
type Auth = Parameters<Publisher["prepare"]>[0];
type Phase = "beforeWrite"|"afterWrite";
type ChildFixture = {phase:Phase;config:FixturePublisherConfig;path:string;auth:Auth;permit:string;now:number;resume?:boolean};

async function child(config:ChildFixture) {
  const db=openCoordinatorDatabase(config.path,root);
  const effects=openFixturePublisherEffects(db,{...config.config,clock:()=>config.now,fixtureFaults:{ackTimeoutMs:60_000,
    [config.phase]:()=>new Promise<void>((resolve)=>{
      if(config.resume) process.once("message",()=>resolve());
      process.send!({stage:config.phase,inTransaction:db.inTransaction});
    })}});
  const result=await effects.execute(config.auth,config.permit);
  if(config.resume) {
    db.close();
    process.send!(result,undefined,undefined,()=>process.disconnect());
    return;
  }
  throw Error("PUBLISHER_FIXTURE_CHILD_SHOULD_HAVE_BEEN_KILLED");
}
if (process.send) {
  process.once("message",(data:ChildFixture)=>void child(data).catch(error=>{
    console.error(String(error));
    process.exit(1);
  }));
}

async function setup(targetCount=2) {
  const f=await fixture({official:true,target:targetCount});
  const targetDir=join(f.dir,"external-fixture");
  const windowsPython=process.platform==="win32"?process.env.CODEPILOT_TEST_PYTHON:undefined;
  if(process.platform==="win32")initializePrivatePublicationStaging(targetDir,windowsPython);
  else mkdirSync(targetDir,{mode:0o700});
  const config:FixturePublisherConfig={enabled:true,authority:"synthetic-sequenced-v1",owner:{name:"owner",token:randomBytes(32).toString("hex")},
    writer:{name:"fixture-publisher",token:randomBytes(32).toString("hex")},
    reader:{name:"fixture-reconciler",token:randomBytes(32).toString("hex")},targetDir,artifactDir:f.blobs,
    ...(windowsPython?{windowsPython}:{})};
  const publisher=(role:"reader"|"writer"):Auth=>{
    const actor=owner();
    return {token:config[role].token,actor:{...actor,role:"PUBLISHER",principal:config[role].name,flags:{...actor.flags,autopublish:true}}};
  };
  const coordinator={actor:owner(),token:config.owner.token},writer=publisher("writer"),reader=publisher("reader");
  const run=f.arm();
  try {
    async function validated(index:number) {
      const provenance=source(index);
      const response=get(f.runtime.enqueue(owner(),run,[provenance]));
      const job=response.jobs[0]!;
      assert.ok(job);
      for (let stage=0;stage<9;stage++) {
        const lease=get(f.runtime.claim(owner(),run,f.a));
        assert.equal(lease.jobId,job);
        get(await f.runtime.step(owner(),f.a,lease,{id:"local"}));
      }
      const record=getJob(f.db,job)!;
      assert.equal(record.status,"COMPLETED");
      return {jobId:job,runId:run,manifestSha:String(record.checkpoint.validated_elp_artifact),skillDigest:BBC_SKILL_DIGEST,
        target:{project:scope.target.project,bucket:scope.target.bucket,uid:scope.target.ownerUid,material_id:"bbc_"+provenance.videoId},
        expectedVersion:0 as const};
    }
    const input=await validated(1);
    const connect=(db=f.db,fixtureFaults?:FixturePublisherConfig["fixtureFaults"])=>
      openFixturePublisherEffects(db,{...config,clock:f.now,...(fixtureFaults?{fixtureFaults}:{})});
    const fx=openFixturePublisherEffects(f.db,{...config,initialize:true,clock:f.now});
    get(fx.reviseGrant(coordinator,0,true));
    async function issue(leaseMs=1_000,ttlMs=800) {
      const intent=get(await fx.prepare(coordinator,input));
      const id=intent.effect.publicationId;
      const {fence}=get(fx.claim(writer,id,"WRITE",leaseMs));
      return {intent,id,fence,permit:get(fx.issue(writer,id,fence,ttlMs)).permit_id};
    }
    return {f,targetDir,config,connect,coordinator,writer,reader,input,fx,issue,validated,
      count:(table:"publication_write_permits"|"scheduler_debits"|"coordinator_publications"|"publication_effect_commits")=>
        f.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(),
      outcome:()=>f.db.prepare("SELECT json_extract(body,'$.state') FROM scheduler_effects").pluck().get()};
  } catch(error) {f.close();throw error;}
}
const manifestPath=(h:Awaited<ReturnType<typeof setup>>)=>join(h.f.blobs,h.input.manifestSha.slice(0,2),h.input.manifestSha);
const stagedPath=(h:Awaited<ReturnType<typeof setup>>)=>join(h.targetDir,h.input.manifestSha+".stage");

type TestRun=Awaited<ReturnType<typeof setup>>;
function catalogFixture(h:TestRun,input:TestRun["input"],id:string,pointerDigest:string) {
  const uid=scope.target.ownerUid,b="users/"+uid+"/",base="syncV3/catalogState";
  const run=JSON.parse(h.f.db.prepare("SELECT body FROM scheduler_runs WHERE run_id=?").pluck().get(input.runId) as string);
  const binding=run.reservations.find((x:{binding:{publicationId:string}})=>x.binding.publicationId===id).binding;
  const mid=input.target.material_id,asset=mid+"_"+binding.mediaHash.slice(0,20);
  const identity:CatalogIdentity={binding,runId:input.runId,jobId:input.jobId,materialId:mid,pointerDigest};
  const payload=catalogInboxBinding(identity),title=getJob(h.f.db,input.jobId)!.title;
  const blob=(hash:string)=>readFileSync(join(h.f.blobs,hash.slice(0,2),hash));
  const media=blob(binding.mediaHash),subtitle=blob(binding.subtitleHash);
  const learning=canonicalLearningPublication(blob(binding.learningHash),binding.learningHash);
  const mediaKey=b+"assets/"+asset+"/"+binding.mediaHash,subtitleKey=b+"subtitles/"+mid+"/"+binding.subtitleHash,
    learningKey=b+"learning/"+mid+"/"+learning.sha256;
  const objects=new Map([[mediaKey,media],[subtitleKey,subtitle],[learningKey,learning.bytes]]);
  const ownerId=uid,materialId=mid,schemaVersion=1,common={schemaVersion,ownerId,materialId};
  const tracks=["en","zh-TW"].map(languageTag=>({...common,languageTag,sha256:binding.subtitleHash,
    byteLength:subtitle.length,storagePath:subtitleKey,cueProjection:"bilingual"}));
  const lesson={...common,documentId:learning.documentId,sha256:learning.sha256,byteLength:learning.bytes.length,storagePath:learningKey};
  const generation=7,revision=11,partitionCount=8;
  const partition=createHash("sha256").update("materials\n"+mid).digest().readUInt32BE(0)%partitionCount;
  const part=base+"/snapshots/g7-p"+String(partition).padStart(2,"0"),inbox="publicationProjectionInbox/"+id;
  const snapshot={schemaVersion,epoch:generation,highWater:revision,revision,materials:[{id:mid,assetId:asset,sha256:binding.mediaHash,
    byteLength:media.length,displayName:title,folderIds:[],subtitleTracks:tracks,learningManifest:lesson}],
    folders:[],standaloneSubtitles:[],tombstones:[]};
  const docs=new Map<string,Record<string,unknown>>([
    ["syncV3/manifest",{protocolVersion:3,status:"ACTIVE",activation:"fixture"}],
    [base,{protocolVersion:3,domain:"catalog",ready:true,generation,revision,retentionFloor:0,snapshotGeneration:generation,partitionCount}],
    [part,{protocolVersion:3,domain:"catalog",generation,partitionCount,index:partition,snapshot}],
    [inbox,{protocolVersion:3,ownerId,inboxId:id,materialId,publicationId:id,publicationGeneration:binding.generation,
      payloadHash:payload,status:"COMPLETED",projectionGeneration:generation,projectionSequence:revision}],
    ["publicationGenerations/"+mid,{ownerId,materialId,publicationId:id,generation:binding.generation,payloadHash:payload}],
    ["materialIdentities/"+binding.mediaHash,{...common,sha256:binding.mediaHash}],
    ["mediaAssets/"+asset,{schemaVersion,ownerId,assetId:asset,sha256:binding.mediaHash,byteLength:media.length,storagePath:mediaKey}],
    ["materials/"+mid,{...common,title,audioAssetId:asset,assetSha256:binding.mediaHash,byteLength:media.length,
      storagePath:mediaKey,status:"cloudReady",payloadHash:payload}],
    ["materials/"+mid+"/subtitleTracks/en",tracks[0]!],["materials/"+mid+"/subtitleTracks/zh",tracks[1]!],
    ["materials/"+mid+"/learningDocuments/current",lesson],
  ]);
  const docReads:string[]=[],objectReads:string[]=[];
  let onRead:()=>void=()=>{};
  let onObject:()=>void=()=>{};
  const reader:SyntheticCatalogReader={
    mode:CATALOG_PROTOCOL_3.authority,target:scope.target,
    async readDoc(path) {
      assert.equal(h.f.db.inTransaction,false);
      const key=path.join("/");
      assert.ok(key.startsWith(b));
      docReads.push(key);
      const fields=docs.get(key.slice(b.length));
      const captured=fields&&structuredClone(fields);
      onRead();
      return captured?{fields:captured}:null;
    },
    async readObject(key) {
      assert.equal(h.f.db.inTransaction,false);
      objectReads.push(key);
      const bytes=objects.get(key);
      onObject();
      return bytes?(async function*(){yield bytes;})():null;
    },
    isCurrent(proof){
      const current=docs.get(base);
      return current?.revision===proof.revision&&current?.generation===proof.generation&&docs.get("syncV3/manifest")?.status==="ACTIVE";
    },
  };
  const connect=()=>openFixturePublisherEffects(h.f.db,{...h.config,clock:h.f.now,catalogReader:reader});
  return {connect,reader,docs,objects,identity,mid,part,inbox,snapshot,base,mediaKey,docReads,objectReads,
    onRead:(fn:()=>void)=>{onRead=fn;},onObject:(fn:()=>void)=>{onObject=fn;}};
}

async function readyCatalog(h:TestRun,input=h.input) {
  const intent=get(await h.fx.prepare(h.coordinator,input)),id=intent.effect.publicationId;
  const {fence}=get(h.fx.claim(h.writer,id,"WRITE"));
  const permit=get(h.fx.issue(h.writer,id,fence,1_000));
  const result=get(await h.fx.execute(h.writer,permit.permit_id));
  assert.equal(result.status,"VERIFIED");
  const published=h.fx.readPublication(intent.effect.targetKey)!;
  const cat=catalogFixture(h,input,id,commandDigest(published.pointer)),service=cat.connect();
  return {cat,service,id,fence:get(service.claim(h.reader,id,"CATALOG",120_000)).fence};
}

if (!process.send) {
  test("I03 rejects missing, corrupt and wrong-digest validated artifacts",async()=>{
    const h=await setup();
    try {
      deny(await h.fx.prepare(h.coordinator,{...h.input,manifestSha:commandDigest("wrong")}),"PUBLISHER_EFFECT_MANIFEST_INVALID");
      const file=manifestPath(h);
      renameSync(file,file+".hold");
      deny(await h.fx.prepare(h.coordinator,h.input),"PUBLISHER_EFFECT_MANIFEST_INVALID");
      writeFileSync(file,"corrupt");
      deny(await h.fx.prepare(h.coordinator,h.input),"PUBLISHER_EFFECT_MANIFEST_INVALID");
      assert.equal(h.count("coordinator_publications"),0);
    } finally {h.f.close();}
  });
  test("I03 refuses wrong targets, Skill drift and insufficient true quality evidence",async()=>{
    const h=await setup();
    try {
      deny(await h.fx.prepare(h.coordinator,{...h.input,target:{...h.input.target,project:"wrong"}}),"PUBLISHER_EFFECT_TARGET_OR_SKILL_MISMATCH");
      deny(await h.fx.prepare(h.coordinator,{...h.input,skillDigest:commandDigest("wrong skill")}),"PUBLISHER_EFFECT_TARGET_OR_SKILL_MISMATCH");
      deny(await h.fx.prepare(h.coordinator,{...h.input,target:{...h.input.target,material_id:"bbc_foreign"}}),"COORDINATOR_EFFECT_SCOPE_MISMATCH");
      h.f.db.prepare("DELETE FROM coordinator_quality_receipts WHERE job_id=? AND receipt_type='native_validation'").run(h.input.jobId);
      deny(await h.fx.prepare(h.coordinator,h.input),"PUBLISHER_EFFECT_QUALITY_REQUIRED");
      assert.equal(h.count("coordinator_publications"),0);
    } finally {h.f.close();}
  });
  test("I03 matches Publisher grants to roles and protects original manual and scheduled entry points",async()=>{
    const h=await setup();
    try {
      deny(await h.fx.prepare(h.writer,h.input),"PUBLISHER_AUTHORIZATION_REQUIRED");
      const intent=get(await h.fx.prepare(h.coordinator,h.input));
      const id=intent.effect.publicationId;
      deny(h.fx.claim({...h.writer,token:"unapproved"},id,"WRITE"),"PUBLISHER_AUTHORIZATION_REQUIRED");
      deny(h.fx.claim(h.reader,id,"WRITE"),"PUBLISHER_AUTHORIZATION_REQUIRED");
      deny(h.fx.claim(h.writer,id,"READ"),"PUBLISHER_AUTHORIZATION_REQUIRED");
      assert.equal(claimPublication(h.f.db,"manual-lane",time),null);
      assert.equal(claimScheduledPublication(h.f.db,h.writer.actor,id,time),null);
      deny(applyScheduledPublisherCommand(h.f.db,h.writer.actor,0,{type:"RECORD_DISPATCH",publicationId:id,
        runId:h.input.runId,qualityVerified:true},time),"COORDINATOR_EFFECT_PERMIT_REQUIRED");
      assert.throws(()=>h.f.db.prepare("UPDATE publication_effect_intents SET body='{}'").run(),/PUBLISHER_INTENT_IMMUTABLE/);
      assert.throws(()=>openFixturePublisherEffects(h.f.db,{...h.config,clock:h.f.now,reader:{...h.config.reader,token:"x".repeat(40)}}),/PROFILE_MISMATCH/);
    } finally {h.f.close();}
  });
  test("I03 two SQLite connections contend for a permit; physical write and receipt happen exactly once",async()=>{
    const h=await setup(),second=openCoordinatorDatabase(h.f.path,root);
    try {
      const fx2=h.connect(second);
      const {intent,id,permit,fence}=await h.issue();
      assert.equal(get(fx2.issue(h.writer,id,fence,800)).permit_id,permit);
      assert.deepEqual(get(await fx2.prepare(h.coordinator,h.input)),intent);
      const before=()=>{
        assert.equal(h.f.db.inTransaction,false);
        assert.equal(second.inTransaction,false);
        assert.equal(h.outcome(),"UNKNOWN");
        return Promise.resolve();
      };
      const results=await Promise.all([h.connect(h.f.db,{beforeWrite:before}).execute(h.writer,permit),fx2.execute(h.writer,permit)]);
      const success=results.find(result=>result.ok);
      assert.deepEqual(results.filter(result=>!result.ok),[{ok:false,reason:"PUBLISHER_PERMIT_UNAVAILABLE"}]);
      const value=get(success!);
      assert.equal(value.status,"VERIFIED");
      assert.equal(h.count("scheduler_debits"),1);
      assert.equal(h.count("publication_write_permits"),1);
      assert.equal(h.count("coordinator_publications"),1);
      assert.equal(h.f.db.prepare("SELECT state FROM coordinator_publications").pluck().get(),"VERIFYING");
      const payload=fx2.readPublication(intent.effect.targetKey)!;
      assert.equal(sha(payload.bytes),h.input.manifestSha);
      assert.equal(payload.pointer.targetVersion,1);
      assert.equal(payload.pointer.publicationId,id);
      assert.throws(()=>h.f.db.prepare("UPDATE publication_effect_commits SET body='{}'").run(),/PUBLISHER_INTENT_IMMUTABLE/);
      assert.deepEqual(get(fx2.reconcile(h.reader,id,0)),value);
      deny(await fx2.execute(h.writer,permit),"PUBLISHER_PERMIT_UNAVAILABLE");
      deny(fx2.claim(h.writer,id,"WRITE"),"PUBLISHER_EFFECT_CLAIM_DENIED");
      assert.equal(readdirSync(h.targetDir).length,1);
    } finally {second.close();h.f.close();}
  });
  test("I03 rejects revoked and expired permits, ended grants and stale lease fences",async()=>{
    const h=await setup();
    try {
      const {id,permit,fence}=await h.issue();
      deny(h.fx.revoke(h.reader,permit),"PUBLISHER_AUTHORIZATION_REQUIRED");
      assert.equal(get(h.fx.revoke(h.coordinator,permit)),"REVOKED");
      deny(await h.fx.execute(h.writer,permit),"PUBLISHER_PERMIT_UNAVAILABLE");
      const exp=get(h.fx.issue(h.writer,id,fence,100));
      h.f.time(time+100);
      deny(await h.fx.execute(h.writer,exp.permit_id),"PUBLISHER_PERMIT_EXPIRED");
      const old=get(h.fx.issue(h.writer,id,fence,900));
      h.f.time(time+1_001);
      const replacement=get(h.fx.claim(h.writer,id,"WRITE",1_000));
      assert.ok(replacement.fence>fence);
      deny(await h.fx.execute(h.writer,old.permit_id),"STALE_FENCE");
      assert.equal(h.count("publication_effect_commits"),0);
    } finally {h.f.close();}
  });
  test("I03 rechecks manual demand and does not create an external effect after the deadline",async()=>{
    const h=await setup();
    try {
      const {permit}=await h.issue();
      createJobs(h.f.db,scope.workflowId,[{job_key:source(99).videoId,title:"Manual lane"}],time);
      deny(await h.fx.execute(h.writer,permit),"DISPATCH_STOPPED");
      assert.equal(h.outcome(),undefined);
      h.f.db.prepare("UPDATE coordinator_jobs SET status='CANCELLED' WHERE lane='MANUAL'").run();
      const cutoff=dayWindow(day).deadlineMs;
      const publisher=h.connect(h.f.db,{beforeWrite:async()=>{get(h.fx.observeClock(h.coordinator,cutoff));}});
      const observation=get(await publisher.execute(h.writer,permit));
      assert.equal(observation.status,"UNKNOWN");
      assert.equal(h.count("publication_effect_commits"),0);
      assert.equal(h.outcome(),"UNKNOWN");
    } finally {h.f.close();}
  });
  test("I03 defaults autopublish off and rejects clock rollback after reopening",async()=>{
    const h=await setup();
    try {
      const id=get(await h.fx.prepare(h.coordinator,h.input)).effect.publicationId;
      const defaultOff={...h.writer,actor:{...h.writer.actor,flags:owner().flags}};
      deny(h.fx.claim(defaultOff,id,"WRITE"),"PUBLISHER_EFFECT_CLAIM_DENIED");
      const {fence}=get(h.fx.claim(h.writer,id,"WRITE"));
      h.f.time(time+10);
      const permit=get(h.fx.issue(h.writer,id,fence,300));
      await h.f.reopen();
      h.f.time(time+9);
      const publisher=h.connect();
      deny(await publisher.execute(h.writer,permit.permit_id),"CLOCK_REVIEW");
      assert.equal(h.count("publication_effect_commits"),0);
      h.f.time(time+11);
      assert.equal(get(await publisher.execute(h.writer,permit.permit_id)).status,"VERIFIED");
    } finally {h.f.close();}
  });
  for(const phase of ["beforeWrite","afterWrite"] as const) {
    test(`I03 SIGKILL ${phase} preserves UNKNOWN, enforces carry and allows only read recovery`,async()=>{
      const h=await setup();
      let worker:ReturnType<typeof fork>|undefined;
      try {
        const other=await h.validated(2);
        const {intent,id,permit}=await h.issue();
        worker=fork(fileURLToPath(import.meta.url),[],{execArgv:[],stdio:["ignore","ignore","inherit","ipc"]});
        const ready=once(worker,"message");
        const exited=once(worker,"exit");
        worker.send({phase,config:h.config,path:h.f.path,auth:h.writer,permit,now:time} satisfies ChildFixture);
        const [message]=await Promise.race([ready,exited.then(result=>{throw Error("Publisher exited before checkpoint "+JSON.stringify(result));})]);
        assert.deepEqual(message,{stage:phase,inTransaction:false});
        assert.equal(existsSync(stagedPath(h)),true);
        assert.equal(h.fx.readPublication(intent.effect.targetKey)!==null,phase==="afterWrite");
        assert.equal(worker.kill("SIGKILL"),true);
        assert.deepEqual(await exited,[null,"SIGKILL"]);
        await h.f.reopen();
        const restarted=h.connect();
        assert.equal(h.outcome(),phase==="afterWrite"?"VERIFIED":"UNKNOWN");
        assert.equal(h.count("scheduler_debits"),phase==="afterWrite"?1:0);
        if(phase==="beforeWrite") deny(await restarted.prepare(h.coordinator,other),"PUBLISHER_EFFECT_RECOVERY_REQUIRED");
        deny(await restarted.execute(h.writer,permit),"PUBLISHER_PERMIT_UNAVAILABLE");
        deny(restarted.claim(h.reader,id,"READ"),"PUBLISHER_EFFECT_CLAIM_DENIED");
        const next=dayWindow("2026-12-13").dueMs;
        h.f.time(next);
        const {fence}=get(restarted.claim(h.reader,id,"READ",1_000));
        deny(restarted.reconcile(h.writer,id,fence),"PUBLISHER_AUTHORIZATION_REQUIRED");
        deny(restarted.reconcile(h.reader,id,fence-1),"STALE_FENCE");
        const settlement=get(restarted.reconcile(h.reader,id,fence));
        assert.equal(settlement.status,phase==="afterWrite"?"VERIFIED":"UNKNOWN");
        assert.equal(h.count("scheduler_debits"),phase==="afterWrite"?1:0);
        if (phase==="afterWrite"){
          assert.equal(h.f.db.prepare("SELECT effect_date FROM scheduler_debits").pluck().get(),day);
          assert.deepEqual(get(restarted.reconcile(h.reader,id,fence)),settlement);
        } else {
          assert.equal(h.outcome(),"UNKNOWN");
          assert.equal(restarted.readPublication(intent.effect.targetKey),null);
        }
      } finally {
        if (worker?.exitCode===null&&worker.signalCode===null) worker.kill("SIGKILL");
        h.f.close();
      }
    });
  }
  for(const fault of ["lost-ACK","timeout"] as const) {
    test(`I03 ${fault} commits UNKNOWN and never performs a blind retry`,async()=>{
      const h=await setup();
      try {
        const {intent,id,permit}=await h.issue();
        const publisher=h.connect(h.f.db,{ackTimeoutMs:25,
          afterWrite:async()=>{
            if(fault==="lost-ACK") throw Error("PUBLISHER_FIXTURE_ACK_LOST");
            if(fault==="timeout") await new Promise<void>(()=>{});
          }});
        const result=get(await publisher.execute(h.writer,permit));
        assert.equal(result.status,"UNKNOWN");
        assert.equal(h.outcome(),"VERIFIED");
        assert.equal(h.count("scheduler_debits"),1);
        assert.deepEqual(result,{status:"UNKNOWN",reason:({timeout:"PUBLISHER_EFFECT_ACK_TIMEOUT","lost-ACK":"PUBLISHER_FIXTURE_ACK_LOST"})[fault]});
        const original=publisher.readPublication(intent.effect.targetKey);
        assert.ok(original);
        deny(await publisher.execute(h.writer,permit),"PUBLISHER_PERMIT_UNAVAILABLE");
        h.f.time(time+1_001);
        const read=get(publisher.claim(h.reader,id,"READ",1_000));
        const recover=get(publisher.reconcile(h.reader,id,read.fence));
        assert.equal(recover.status,"VERIFIED");
        assert.deepEqual(publisher.readPublication(intent.effect.targetKey),original);
        assert.equal(h.count("scheduler_debits"),1);
      } finally {h.f.close();}
    });
  }
  test("I03 private staging conflicts reject invalid bytes without creating a public version",async()=>{
    const h=await setup();
    try {
      const {intent,permit}=await h.issue();
      writeFileSync(stagedPath(h),"wrong",{mode:0o400});
      deny(await h.fx.execute(h.writer,permit),"PUBLISHER_FIXTURE_EVIDENCE_INVALID");
      assert.equal(h.fx.readPublication(intent.effect.targetKey),null);
      assert.equal(h.count("scheduler_debits"),0);
    } finally {h.f.close();}
  });
  test("I03 I05 replay requires the exact durable debit; read-only observation restores it uniquely",async()=>{
    const h=await setup();
    try {
      const {id,permit}=await h.issue();
      const expected=get(await h.fx.execute(h.writer,permit));
      assert.equal(expected.status,"VERIFIED");
      h.f.db.exec("DROP TRIGGER scheduler_debits_no_update");
      h.f.db.prepare("UPDATE scheduler_debits SET body=json_set(body,'$.evidenceDigest',?)").run(commandDigest("wrong debit"));
      deny(h.fx.reconcile(h.reader,id,0),"STALE_FENCE");
      const {fence}=get(h.fx.claim(h.reader,id,"READ",1_000));
      assert.equal(get(h.fx.reconcile(h.reader,id,fence)).status,"UNKNOWN");
      h.f.db.exec("DROP TRIGGER scheduler_debits_no_delete");
      h.f.db.prepare("DELETE FROM scheduler_debits").run();
      deny(h.fx.reconcile(h.reader,id,0),"STALE_FENCE");
      deny(h.fx.claim(h.writer,id,"WRITE"),"PUBLISHER_EFFECT_CLAIM_DENIED");
      assert.deepEqual(get(h.fx.reconcile(h.reader,id,fence)),expected);
      assert.deepEqual(get(h.fx.reconcile(h.reader,id,fence)),expected);
      assert.equal(h.count("scheduler_debits"),1);
    } finally {h.f.close();}
  });

  const conditions=[
    ["Grant Revocation","PUBLISHER_GRANT_REVOKED"],
    ["Cancel","PUBLISHER_EFFECT_NOT_ADMITTED"],
    ["Lease Expiry","PUBLISHER_LEASE_EXPIRED"],
    ["Stale Fence","STALE_FENCE"],
    ["Deadline","PUBLISHER_DEADLINE"],
    ["Taipei Business-day Boundary","PUBLISHER_BUSINESS_DAY_CHANGED"],
    ["Clock Regression","CLOCK_REVIEW"],
    ["Process Stall","PUBLISHER_PERMIT_EXPIRED"],
    ["Manual Priority","PUBLISHER_MANUAL_PRIORITY"],
  ] as const;
  for(const [condition,reason] of conditions) {
    for(const first of ["invalidation","commit"] as const) {
      test(`P3.3.1 ${condition} — ${first} first`,async()=>{
        const h=await setup(),db=openCoordinatorDatabase(h.f.path,root);
        try {
          const midnight=dayWindow(day).deadlineMs;
          const nearMidnight=condition==="Deadline"||condition==="Taipei Business-day Boundary";
          const start=nearMidnight?midnight-100:time;
          h.f.time(start);
          const {id,permit,fence,intent}=await h.issue(5_000,800);
          const key=intent.effect.targetKey;
          const other=h.connect(db);
          assert.equal(other.readPublication(key),null);
          let interleavings=0;
          function alter() {
            interleavings++;
            assert.equal(db.inTransaction,false);
            assert.equal(h.f.db.inTransaction,false);
            assert.equal(existsSync(stagedPath(h)),true);
            assert.equal(h.count("publication_effect_commits"),first==="invalidation"?0:1);
            assert.equal(h.count("scheduler_debits"),first==="invalidation"?0:1);
            switch(condition) {
              case "Grant Revocation":
                assert.equal(get(other.reviseGrant(h.coordinator,1,false)).revision,2);
                break;
              case "Cancel":
                get(executeSchedulerControl(db,authority("cancel-i03").actor,
                  {type:"CONTROL_SCHEDULE",scheduleId:"bbc",expectedRevision:2,action:"CANCEL"},start));
                break;
              case "Lease Expiry":
                get(other.observeClock(h.coordinator,start+5_000));
                break;
              case "Stale Fence": {
                const expiredBefore=db.prepare("SELECT publisher_lease_until_ms FROM coordinator_publications").pluck().get();
                assert.equal(get(other.invalidateFence(h.coordinator,id,fence)),fence+1);
                assert.equal(db.prepare("SELECT publisher_lease_until_ms FROM coordinator_publications").pluck().get(),expiredBefore);
                assert.equal(db.prepare("SELECT observed_ms FROM scheduler_metadata").pluck().get(),start);
                assert.equal(expiredBefore,start+5_000);
                break;
              }
              case "Deadline":
                get(other.observeClock(h.coordinator,midnight));
                break;
              case "Taipei Business-day Boundary":
                get(other.observeClock(h.coordinator,midnight+1));
                break;
              case "Clock Regression":
                deny(other.observeClock(h.coordinator,start-1),"CLOCK_REVIEW");
                break;
              case "Process Stall":
                // Release the parked writer only after its permit expires, with its lease still live.
                get(other.observeClock(h.coordinator,start+801));
                break;
              case "Manual Priority":
                createJobs(db,scope.workflowId,[{job_key:source(99).videoId,title:"Manual waiting"}],start);
                break;
            }
          }
          const effects=h.connect(h.f.db,{[first==="invalidation"?"beforeWrite":"afterWrite"]:async()=>alter()});
          const result=get(await effects.execute(h.writer,permit));
          assert.equal(interleavings,1);
          const published=other.readPublication(key);
          if(first==="invalidation") {
            assert.deepEqual(result,{status:"UNKNOWN",reason});
            assert.equal(published,null);
            assert.equal(h.count("publication_effect_commits"),0);
            assert.equal(h.count("scheduler_debits"),0);
          } else {
            assert.ok(published);
            assert.equal(published.pointer.publicationId,id);
            assert.equal(published.pointer.targetVersion,1);
            assert.equal(published.pointer.committedAtMs,start);
            assert.equal(h.count("publication_effect_commits"),1);
            assert.equal(h.count("scheduler_debits"),1);
            assert.equal(db.prepare("SELECT effect_date FROM scheduler_debits WHERE publication_id=?").pluck().get(id),day);
          }
          deny(await effects.execute(h.writer,permit),"PUBLISHER_PERMIT_UNAVAILABLE");
          assert.equal(h.count("coordinator_publications"),1);
          console.log(JSON.stringify({kind:"atomic-order",condition,first,reason:result.status==="UNKNOWN"?result.reason:null,
            visible:!!published,publications:h.count("publication_effect_commits"),debits:h.count("scheduler_debits")}));
        } finally {db.close();h.f.close();}
      });
    }
  }

  test("P3.3.1 durable revoke then reactivate cannot authorize a parked writer in another process",async()=>{
    const h=await setup();
    let worker:ReturnType<typeof fork>|undefined;
    try {
      const {intent,id,permit}=await h.issue();
      const target=intent.effect.targetKey;
      worker=fork(fileURLToPath(import.meta.url),[],{execArgv:[],stdio:["ignore","ignore","inherit","ipc"]});
      const done=once(worker,"exit");
      const first=once(worker,"message");
      worker.send({phase:"beforeWrite",config:h.config,path:h.f.path,auth:h.writer,permit,now:time,resume:true} satisfies ChildFixture);
      const [checkpoint]=await Promise.race([first,done.then(()=>{throw Error("writer exited before staging");})]);
      assert.deepEqual(checkpoint,{stage:"beforeWrite",inTransaction:false});
      assert.equal(h.fx.readPublication(target),null);
      assert.ok(existsSync(stagedPath(h)));
      assert.equal(get(h.fx.reviseGrant(h.coordinator,1,false)).active,0);
      await h.f.reopen();
      const reopened=h.connect();
      assert.equal(h.f.db.prepare("SELECT active FROM publication_grant_revisions WHERE revision=2").pluck().get(),0);
      deny(reopened.reviseGrant(h.coordinator,1,true),"PUBLISHER_GRANT_REVISION_CONFLICT");
      get(reopened.reviseGrant(h.coordinator,2,true));
      const result=once(worker,"message");
      worker.send("resume");
      const [response]=await result;
      assert.deepEqual(response,{ok:true,value:{status:"UNKNOWN",reason:"PUBLISHER_GRANT_REVOKED"}});
      assert.deepEqual(await done,[0,null]);
      assert.equal(reopened.readPublication(target),null);
      assert.equal(h.count("scheduler_debits"),0);
      assert.equal(h.f.db.prepare("SELECT grant_revision FROM publication_write_permits WHERE publication_id=?").pluck().get(id),1);
    } finally {
      if(worker?.exitCode===null&&worker.signalCode===null) worker.kill("SIGKILL");
      h.f.close();
    }
  });

  test("P3.3.1 consumed permit remains revocable, adapter without atomic authority fails closed",async()=>{
    const h=await setup();
    try {
      assert.throws(()=>openFixturePublisherEffects(h.f.db,{...h.config,clock:h.f.now,authority:"legacy-filesystem" as never}),
        /PUBLISHER_ATOMIC_AUTHORITY_UNSUPPORTED/);
      assert.throws(()=>openFixturePublisherEffects(h.f.db,h.config),/PUBLISHER_ATOMIC_AUTHORITY_UNSUPPORTED/);
      const {intent,permit}=await h.issue();
      const service=h.connect(h.f.db,{beforeWrite:async()=>{get(h.fx.revoke(h.coordinator,permit));}});
      assert.deepEqual(get(await service.execute(h.writer,permit)),{status:"UNKNOWN",reason:"PUBLISHER_PERMIT_UNAVAILABLE"});
      assert.equal(service.readPublication(intent.effect.targetKey),null);
      assert.equal(h.count("scheduler_debits"),0);
    } finally {h.f.close();}
  });

  test("P3.3.1 uses the commit instant for Debit and distinguishes staging, authorization, observation and acceptance",async()=>{
    const h=await setup();
    try {
      const midnight=dayWindow(day).deadlineMs;
      h.f.time(midnight-100);
      const {intent,id,permit}=await h.issue();
      const service=h.connect(h.f.db,{
        afterStage:async()=>{h.f.time(midnight-90);},
        beforeWrite:async()=>{get(h.fx.observeClock(h.coordinator,midnight-11));},
        afterWrite:async()=>{throw Error("PUBLISHER_FIXTURE_ACK_LOST");},
      });
      assert.equal(get(await service.execute(h.writer,permit)).status,"UNKNOWN");
      const published=service.readPublication(intent.effect.targetKey)!;
      assert.equal(published.pointer.stagedAtMs,midnight-100);
      assert.equal(published.pointer.authorizedAtMs,midnight-90);
      assert.equal(published.pointer.committedAtMs,midnight-11);
      h.f.time(midnight+6_000);
      const {fence}=get(service.claim(h.reader,id,"READ"));
      const result=get(service.reconcile(h.reader,id,fence));
      assert.equal(result.status,"VERIFIED");
      assert.equal(result.receipt.observedAtMs,midnight+6_000);
      assert.equal(result.receipt.acceptedAtMs,midnight+6_000);
      assert.equal(h.f.db.prepare("SELECT effect_date FROM scheduler_debits").pluck().get(),day);
    } finally {h.f.close();}
  });

  test("P3.3.1 rolls back the debit and observation if pointer insertion fails",async()=>{
    const h=await setup();
    try {
      const {intent,permit}=await h.issue();
      h.f.db.exec(`CREATE TEMP TRIGGER fixture_fail_publication BEFORE INSERT ON publication_effect_commits
        BEGIN SELECT RAISE(ABORT,'PUBLISHER_FIXTURE_COMMIT_FAILURE'); END`);
      assert.deepEqual(get(await h.fx.execute(h.writer,permit)),{status:"UNKNOWN",reason:"PUBLISHER_FIXTURE_COMMIT_FAILURE"});
      assert.equal(h.fx.readPublication(intent.effect.targetKey),null);
      assert.equal(h.count("scheduler_debits"),0);
      assert.equal(h.outcome(),"UNKNOWN");
    } finally {h.f.close();}
  });

  test("I04 authoritative V3 readback recognizes one debit and one credit, with bounded point reads and replay",async()=>{
    const h=await setup(1);
    try {
      const {cat,service,id,fence}=await readyCatalog(h);
      deny(await service.acceptCatalog(h.writer,id,fence),"PUBLISHER_AUTHORIZATION_REQUIRED");
      deny(await service.acceptCatalog(h.reader,id,fence-1),"STALE_FENCE");
      const result=get(await service.acceptCatalog(h.reader,id,fence));
      assert.equal(result.recognition,"CREDIT_RECORDED");
      assert.equal(result.evidence.proof.revision,11);
      assert.equal(result.acceptedAtMs,time);
      assert.equal(cat.docReads.length,14);
      assert.equal(cat.objectReads.length,3);
      assert.equal(cat.docReads.filter(path=>path.includes("/snapshots/")).length,1);
      console.log(JSON.stringify({kind:"i04-catalog-budget",documentReads:cat.docReads.length,objectReads:cat.objectReads.length,
        partitionReads:1,queries:0,lists:0,remoteWrites:0}));
      await h.f.reopen();
      const replay=cat.connect();
      assert.deepEqual(get(await replay.acceptCatalog(h.reader,id,0)),result);
      assert.equal(cat.docReads.length,14);
      assert.equal(h.count("scheduler_debits"),1);
      assert.equal(h.f.db.prepare("SELECT state FROM coordinator_publications").pluck().get(),"COMPLETED");
      assert.deepEqual(get(replay.completeRun(h.coordinator,h.input.runId)),{status:"SUCCEEDED",target:1,credited:1,late:0,shortfall:0});
    } finally {h.f.close();}
  });

  test("I04 validated content and private staging cannot be counted, regardless of claimed Catalog success",async()=>{
    const h=await setup();
    try {
      const {intent,id,permit}=await h.issue();
      const cat=catalogFixture(h,h.input,id,commandDigest("forged pointer"));
      const check=cat.connect();
      deny(await check.acceptCatalog(h.reader,id,0),"PUBLISHER_CATALOG_EFFECT_REQUIRED");
      const publisher=h.connect(h.f.db,{beforeWrite:async()=>{
        assert.equal(existsSync(stagedPath(h)),true);
        assert.equal(check.readPublication(intent.effect.targetKey),null);
        deny(await check.acceptCatalog(h.reader,id,1),"PUBLISHER_CATALOG_EFFECT_REQUIRED");
        await Promise.resolve();
        throw Error("PUBLISHER_FIXTURE_ACK_LOST");
      }});
      assert.deepEqual(get(await publisher.execute(h.writer,permit)),{status:"UNKNOWN",reason:"PUBLISHER_FIXTURE_ACK_LOST"});
      assert.equal(cat.docReads.length,0);
      assert.equal(h.count("scheduler_debits"),0);
      assert.equal(get(check.completeRun(h.coordinator,h.input.runId)).credited,0);
    } finally {h.f.close();}
  });

  test("I04 rejects mismatched Publication, Generation, Run, Job, Target, Material and Artifact binding",async()=>{
    const h=await setup();
    try {
      const {cat,service,id,fence}=await readyCatalog(h);
      const original=cat.docs.get(cat.inbox)!;
      const i=cat.identity,b=i.binding;
      const mismatches:CatalogIdentity[]=[
        {...i,binding:{...b,publicationId:"different"}},{...i,binding:{...b,generation:b.generation+1}},
        {...i,runId:"another-run"},{...i,jobId:"another-job"},
        {...i,binding:{...b,target:{...b.target,database:"another-db"}}},{...i,materialId:"another-material"},
        {...i,binding:{...b,manifestHash:commandDigest("another manifest")}},
      ];
      for(const wrong of mismatches) {
        cat.docs.set(cat.inbox,{...original,payloadHash:catalogInboxBinding(wrong)});
        deny(await service.acceptCatalog(h.reader,id,fence),"PUBLISHER_CATALOG_READBACK_REQUIRED");
      }
      cat.docs.set(cat.inbox,original);
      assert.throws(()=>openFixturePublisherEffects(h.f.db,{...h.config,clock:h.f.now,
        catalogReader:{...cat.reader,mode:"firebase" as never}}),/CATALOG_AUTHORITY_UNSUPPORTED/);
      assert.equal(get(await service.acceptCatalog(h.reader,id,fence)).recognition,"CREDIT_RECORDED");
    } finally {h.f.close();}
  });

  test("I04 rejects partial, stale, tombstoned or contradictory V3 and content",async()=>{
    const h=await setup();
    try {
      const {cat,service,id,fence}=await readyCatalog(h);
      for(const [path,patch] of [
        ["syncV3/manifest",{status:"RETIRED"}],
        [cat.inbox,{status:"PENDING"}],
        [cat.inbox,{projectionSequence:12}],
        [cat.inbox,{projectionGeneration:6}],
        [cat.part,{index:7+Number(cat.docs.get(cat.part)!.index)}],
        [cat.part,{snapshot:{...cat.snapshot,highWater:10,revision:10}}],
        [cat.part,{snapshot:{...cat.snapshot,tombstones:[{scope:"learning",id:cat.mid}]}}],
        ["materials/"+cat.mid,{status:"pending"}],
        ["materials/"+cat.mid+"/learningDocuments/current",null],
      ] as const) {
        const original=cat.docs.get(path)!;
        if(patch) cat.docs.set(path,{...original,...patch}); else cat.docs.delete(path);
        deny(await service.acceptCatalog(h.reader,id,fence),"PUBLISHER_CATALOG_READBACK_REQUIRED");
        cat.docs.set(path,original);
      }
      const good=cat.objects.get(cat.mediaKey)!;
      cat.objects.set(cat.mediaKey,Buffer.alloc(good.length));
      deny(await service.acceptCatalog(h.reader,id,fence),"PUBLISHER_CATALOG_READBACK_REQUIRED");
      cat.objects.set(cat.mediaKey,good);
      const manifest=cat.docs.get("syncV3/manifest")!;
      cat.onObject(()=>cat.docs.set("syncV3/manifest",{...manifest,activation:"rotated"}));
      deny(await service.acceptCatalog(h.reader,id,fence),"PUBLISHER_CATALOG_READBACK_REQUIRED");
      cat.onObject(()=>{});
      assert.equal(get(await service.acceptCatalog(h.reader,id,fence)).recognition,"CREDIT_RECORDED");
    } finally {h.f.close();}
  });

  test("I04 rejects expired evidence and enforces unique Credit during concurrent reader calls",async()=>{
    const h=await setup();
    try {
      const {cat,service,id,fence}=await readyCatalog(h);
      cat.onObject(()=>h.f.time(time+CATALOG_PROTOCOL_3.maxEvidenceAgeMs+1));
      deny(await service.acceptCatalog(h.reader,id,fence),"PUBLISHER_CATALOG_EVIDENCE_STALE");
      cat.onObject(()=>{});
      const results=await Promise.all([service.acceptCatalog(h.reader,id,fence),service.acceptCatalog(h.reader,id,fence)]);
      assert.equal(results.filter(x=>x.ok).length,1);
      const accepted=get(results.find(x=>x.ok)!);
      assert.deepEqual(get(await service.acceptCatalog(h.reader,id,0)),accepted);
      assert.equal(get(service.completeRun(h.coordinator,h.input.runId)).credited,1);
    } finally {h.f.close();}
  });

  test("I04 missing or misplaced I05 Debit stops receipt replay until authorized unique recovery",async()=>{
    const h=await setup();
    try {
      const {service,id,fence}=await readyCatalog(h);
      const receipt=get(await service.acceptCatalog(h.reader,id,fence));
      h.f.db.exec("DROP TRIGGER scheduler_debits_no_update");
      h.f.db.prepare("UPDATE scheduler_debits SET effect_date=?").run("2026-12-13");
      deny(await service.acceptCatalog(h.reader,id,0),"PHYSICAL_DEBIT_REQUIRED");
      deny(service.completeRun(h.coordinator,h.input.runId),"PHYSICAL_DEBIT_REQUIRED");
      h.f.db.exec("DROP TRIGGER scheduler_debits_no_delete");
      h.f.db.prepare("DELETE FROM scheduler_debits").run();
      deny(await service.acceptCatalog(h.reader,id,0),"PHYSICAL_DEBIT_REQUIRED");
      const repair=get(service.claim(h.reader,id,"READ"));
      assert.equal(get(service.reconcile(h.reader,id,repair.fence)).status,"VERIFIED");
      assert.deepEqual(get(await service.acceptCatalog(h.reader,id,0)),receipt);
      assert.equal(h.count("scheduler_debits"),1);
      assert.equal(get(service.completeRun(h.coordinator,h.input.runId)).credited,1);
    } finally {h.f.close();}
  });

  for(const seconds of [0,60] as const) {
    test(`I04 acceptedAt +${seconds}s from cutoff records LATE and actual shortfall after restart`,async()=>{
      const h=await setup(2);
      try {
        const cutoff=dayWindow(day).deadlineMs;
        h.f.time(cutoff-5_000);
        const intent=get(await h.fx.prepare(h.coordinator,h.input)),id=intent.effect.publicationId;
        const {fence}=get(h.fx.claim(h.writer,id,"WRITE",1_000));
        const permit=get(h.fx.issue(h.writer,id,fence,800));
        const lost=h.connect(h.f.db,{afterWrite:async()=>{throw Error("PUBLISHER_FIXTURE_ACK_LOST");}});
        assert.equal(get(await lost.execute(h.writer,permit.permit_id)).status,"UNKNOWN");
        const ptr=h.fx.readPublication(intent.effect.targetKey)!;
        await h.f.reopen();
        h.f.time(cutoff+seconds*1_000);
        const service=catalogFixture(h,h.input,id,commandDigest(ptr.pointer)).connect();
        const reader=get(service.claim(h.reader,id,"CATALOG"));
        const result=get(await service.acceptCatalog(h.reader,id,reader.fence));
        assert.equal(result.recognition,"LATE_RECORDED");
        assert.equal(result.acceptedAtMs,cutoff+seconds*1_000);
        assert.equal(h.f.db.prepare("SELECT effect_date FROM scheduler_debits").pluck().get(),day);
        assert.deepEqual(get(service.completeRun(h.coordinator,h.input.runId)),{status:"FAILED",target:2,credited:0,late:1,shortfall:2});
      } finally {h.f.close();}
    });
  }

  test("I04 five actual Catalog credits reach the run cap, completed jobs alone do not",async()=>{
    const h=await setup(5);
    try {
      let service:Publisher|undefined;
      for(let video=1;video<=5;video++) {
        const input=video===1?h.input:await h.validated(video);
        const next=await readyCatalog(h,input);
        service=next.service;
        assert.equal(get(service.completeRun(h.coordinator,input.runId)).credited,video-1);
        get(await service.acceptCatalog(h.reader,next.id,next.fence));
      }
      assert.deepEqual(get(service!.completeRun(h.coordinator,h.input.runId)),{status:"SUCCEEDED",target:5,credited:5,late:0,shortfall:0});
      assert.equal(h.count("scheduler_debits"),5);
      const sixth=h.f.runtime.enqueue(owner(),h.input.runId,[source(6)]);
      assert.ok(!sixth.ok||sixth.value.jobs.length===0);
    } finally {h.f.close();}
  });
}
