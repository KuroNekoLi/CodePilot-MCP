import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type Database from "better-sqlite3";
import { openPrivatePublicationStaging, type PublicationIdentity } from "../publisher/private-publication-staging.js";
import { publisherCredentialMatches } from "../publisher/contract.js";
import { CATALOG_PROTOCOL_3, CATALOG_PROTOCOL_3_DIGEST } from "../publisher/catalog-contract.js";
import { verifyPublicationCatalog, type CatalogIdentity, type SyntheticCatalogReader } from "../publisher/catalog-readback.js";
import { canonicalLearningPublication, type CatalogExpected } from "../workflows/bbc-firebase-sync.js";
import { BBC_SKILL_DIGEST } from "./bbc-skill-contract.js";
import { activeSession, effectiveSession } from "./maintenance.js";
import {
  accept, commandDigest, dayWindow, digest, dispatchAdmission, identifier, instant, reject, runtimeAdmission, scopeKey, taipeiBusinessDate,
  validBinding, type Decision, type PhysicalDebit,
} from "./schedule-policy.js";
import type { ProjectedEffect, RunProjection } from "./schedule-reducer.js";
import { applySchedulerCommand, observeSchedulerClock, schedulerFlags, schedulerManualDemand, schedulerRoot, type SchedulerActor } from "./scheduler-store.js";
import { verifyCoordinatorFixtureArtifact } from "./server.js";
import {
  activeSchedulerRun, claimI03Publication, completedBbcSkillEvidence, executeSchedulerControl, reserveCompletedBbcEffect, schedulerWorkRun,
  type PublicationRow, type PublicationTarget,
} from "./store.js";

type Principal = { readonly name:string; readonly token:string };
type Credential = { readonly actor:SchedulerActor; readonly token:string };
export interface FixturePublisherConfig {
  readonly enabled: true;
  readonly authority: "synthetic-sequenced-v1";
  readonly initialize?: boolean;
  readonly owner: Principal;
  readonly writer: Principal;
  readonly reader: Principal;
  readonly targetDir: string;
  readonly artifactDir: string;
  readonly clock?: () => number;
  readonly windowsPython?: string;
  readonly catalogReader?: SyntheticCatalogReader;
  readonly fixtureFaults?: {
    readonly afterStage?: () => Promise<void>;
    readonly beforeWrite?: () => Promise<void>;
    readonly afterWrite?: () => Promise<void>;
    readonly ackTimeoutMs?: number;
  };
}
interface PrepareEffect {
  readonly jobId:string;
  readonly runId:string;
  readonly manifestSha:string;
  readonly skillDigest:string;
  readonly target:PublicationTarget;
  readonly expectedVersion:0;
}
interface EffectIntent extends PrepareEffect {
  readonly effect:PublicationIdentity;
  readonly qualityDigest:string;
}
type Permit = {
  permit_id:string; publication_id:string; owner:string; fence:number; expires_at_ms:number;
  grant_revision:number; staged_at_ms:number|null; authorized_at_ms:number|null;
  status:"READY"|"CONSUMED"|"REVOKED"|"EXPIRED";
};
type Pointer = PublicationIdentity & {
  type:"i03-synthetic-pointer-v2"; targetVersion:1; grantRevision:number; fence:number;
  stagedAtMs:number; authorizedAtMs:number; committedAtMs:number;
};
type Receipt = Pointer & { observedAtMs:number; acceptedAtMs:number; evidenceDigest:string };
type CatalogEvidence = NonNullable<Awaited<ReturnType<typeof verifyPublicationCatalog>>>;
type CatalogReceipt = {
  readonly identity:CatalogIdentity; readonly evidence:CatalogEvidence; readonly evidenceDigest:string;
  readonly observedAtMs:number; readonly acceptedAtMs:number; readonly recognition:"CREDIT_RECORDED"|"LATE_RECORDED";
};
type EffectResult = {status:"UNKNOWN"; reason:string}|{status:"VERIFIED"; receipt:Receipt};
type Publication = PublicationRow & {receipt_json:string|null};
type DebitRow = {effect_date:string;body:string};
const unknown = (reason:string):EffectResult => ({status:"UNKNOWN",reason});
const sha = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
const MAX_MANIFEST_BYTES=512*1024;

/** The synthetic Publisher uses the original publication, reservation, lease and debit rows. */
export function openFixturePublisherEffects(db:Database.Database,config:FixturePublisherConfig) {
  const root=schedulerRoot(db);
  const actors={owner:{...config.owner},writer:{...config.writer},reader:{...config.reader}};
  const directories=[config.targetDir,config.artifactDir];
  const [targetDir,artifactDir]=directories.map(dir=>resolve(dir)) as [string,string];
  const separate=(a:string,b:string)=>{
    const child=relative(a,b);
    return child===".." || child.startsWith(".."+sep) || isAbsolute(child);
  };
  if (config.authority!=="synthetic-sequenced-v1"||typeof config.clock!=="function"||!root||root.scope.environment!=="synthetic")
    throw Error("PUBLISHER_ATOMIC_AUTHORITY_UNSUPPORTED");
  const catalogReader=config.catalogReader;
  if(catalogReader && (catalogReader.mode!==CATALOG_PROTOCOL_3.authority||typeof catalogReader.isCurrent!=="function"||
    commandDigest(catalogReader.target)!==commandDigest(root.scope.target))) throw Error("PUBLISHER_CATALOG_AUTHORITY_UNSUPPORTED");
  if (config.enabled!==true || db.inTransaction ||
      directories.some(dir=>!isAbsolute(dir)) || !separate(targetDir,artifactDir) || !separate(artifactDir,targetDir) ||
      new Set(Object.values(actors).map(value=>value.name)).size!==3 ||
      new Set(Object.values(actors).map(value=>value.token)).size!==3 ||
      Object.values(actors).some(value=>!identifier(value.name)||typeof value.token!=="string"||value.token.length<32))
    throw Error("PUBLISHER_EFFECT_CONFIGURATION_INVALID");
  const staging=openPrivatePublicationStaging(targetDir,512*1024,config.windowsPython);
  const pin=commandDigest([config.authority,scopeKey(root.scope),root.epoch,root.contract,targetDir,artifactDir,
    Object.values(actors).map(value=>[value.name,sha(Buffer.from(value.token))])]);
  db.transaction(()=>{
    const initialized=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='publication_effect_profile'").get();
    if(!initialized && config.initialize===true) {
      db.exec(`
        CREATE TABLE publication_effect_profile (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), pin TEXT NOT NULL CHECK(length(pin)=64)
        ) STRICT;
        CREATE TABLE publication_effect_intents (
          publication_id TEXT PRIMARY KEY REFERENCES coordinator_publications,
          job_id TEXT NOT NULL UNIQUE REFERENCES coordinator_jobs,
          target_key TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL CHECK(json_valid(body))
        ) STRICT;
        CREATE TABLE publication_write_permits (
          permit_id TEXT PRIMARY KEY,
          publication_id TEXT NOT NULL REFERENCES publication_effect_intents,
          owner TEXT NOT NULL, fence INTEGER NOT NULL CHECK(fence>0),
          expires_at_ms INTEGER NOT NULL,
          grant_revision INTEGER NOT NULL REFERENCES publication_grant_revisions,
          staged_at_ms INTEGER, authorized_at_ms INTEGER,
          status TEXT NOT NULL CHECK(status IN ('READY','CONSUMED','REVOKED','EXPIRED')),
          CHECK ((staged_at_ms IS NULL AND authorized_at_ms IS NULL AND status<>'CONSUMED') OR
            (staged_at_ms IS NOT NULL AND authorized_at_ms IS NOT NULL AND
             staged_at_ms<=authorized_at_ms AND authorized_at_ms<expires_at_ms AND status IN ('CONSUMED','REVOKED')))
        ) STRICT;
        CREATE UNIQUE INDEX publication_one_ready ON publication_write_permits(publication_id) WHERE status='READY';
        CREATE UNIQUE INDEX publication_one_consumed ON publication_write_permits(publication_id) WHERE authorized_at_ms IS NOT NULL;
        CREATE TABLE publication_grant_revisions (
          revision INTEGER PRIMARY KEY CHECK(revision>0), active INTEGER NOT NULL CHECK(active IN (0,1)),
          changed_at_ms INTEGER NOT NULL, owner TEXT NOT NULL
        ) STRICT;
        CREATE TABLE publication_effect_clock (singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          fault INTEGER NOT NULL CHECK(fault IN (0,1))) STRICT;
        INSERT INTO publication_effect_clock VALUES(1,0);
        CREATE TABLE publication_effect_commits (
          publication_id TEXT PRIMARY KEY REFERENCES publication_effect_intents,
          target_key TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL CHECK(json_valid(body))
        ) STRICT;
        CREATE TRIGGER publication_permit_transition BEFORE UPDATE ON publication_write_permits
        WHEN NOT(OLD.status='READY' AND NEW.status<>'READY' OR
          OLD.status='CONSUMED' AND NEW.status='REVOKED' AND NEW.staged_at_ms IS OLD.staged_at_ms AND
          NEW.authorized_at_ms IS OLD.authorized_at_ms AND NOT EXISTS(
            SELECT 1 FROM publication_effect_commits WHERE publication_id=OLD.publication_id)) OR NEW.permit_id<>OLD.permit_id OR
          NEW.publication_id<>OLD.publication_id OR NEW.owner<>OLD.owner OR NEW.fence<>OLD.fence OR
          NEW.expires_at_ms<>OLD.expires_at_ms OR NEW.grant_revision<>OLD.grant_revision
        BEGIN SELECT RAISE(ABORT,'PUBLISHER_PERMIT_IMMUTABLE'); END;
        CREATE TRIGGER publication_permit_no_delete BEFORE DELETE ON publication_write_permits
        BEGIN SELECT RAISE(ABORT,'PUBLISHER_PERMIT_IMMUTABLE'); END;
      `);
      for(const table of ["publication_effect_profile","publication_effect_intents","publication_grant_revisions","publication_effect_commits"])
        for(const verb of ["UPDATE","DELETE"])
          db.exec(`CREATE TRIGGER ${table}_no_${verb.toLowerCase()} BEFORE ${verb} ON ${table}
            BEGIN SELECT RAISE(ABORT,'PUBLISHER_INTENT_IMMUTABLE'); END`);
      db.prepare("INSERT INTO publication_effect_profile VALUES(1,?)").run(pin);
    } else if (!initialized || db.prepare("SELECT pin FROM publication_effect_profile").pluck().get()!==pin) {
      throw Error("PUBLISHER_EFFECT_PROFILE_MISMATCH");
    }
  }).immediate();
  const clock=config.clock;
  if(catalogReader && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='publication_catalog_receipts'").get()) {
    db.transaction(()=>db.exec(`
      CREATE TABLE IF NOT EXISTS publication_catalog_receipts (
        publication_id TEXT PRIMARY KEY REFERENCES publication_effect_commits,
        body TEXT NOT NULL CHECK(json_valid(body))
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS publication_catalog_receipt_no_update BEFORE UPDATE ON publication_catalog_receipts
      BEGIN SELECT RAISE(ABORT,'PUBLISHER_CATALOG_RECEIPT_IMMUTABLE'); END;
      CREATE TRIGGER IF NOT EXISTS publication_catalog_receipt_no_delete BEFORE DELETE ON publication_catalog_receipts
      BEGIN SELECT RAISE(ABORT,'PUBLISHER_CATALOG_RECEIPT_IMMUTABLE'); END;
    `)).immediate();
  }
  const faults={...config.fixtureFaults};
  const needsRecovery=()=>!!db.prepare("SELECT 1 FROM scheduler_effects WHERE unresolved=1").get();
  const maintenance=()=>!!effectiveSession(db)||!!activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"});
  function authorized(auth:Credential,role:keyof typeof actors) {
    return auth.actor.principal===actors[role].name && (role==="writer"||auth.actor.grantActive===true) &&
      auth.actor.role===(role==="owner"?"OWNER":"PUBLISHER") && runtimeAdmission(root!.contract,auth.actor.contract,true).ok &&
      publisherCredentialMatches(auth.token,actors[role].token);
  }
  type Grant = {revision:number;active:number;changed_at_ms:number;owner:string};
  const grant=()=>db.prepare("SELECT * FROM publication_grant_revisions ORDER BY revision DESC LIMIT 1").get() as Grant|undefined;
  const granted=(p:Permit)=> {
    const latest=grant();
    return latest?.active===1 && latest.revision===p.grant_revision;
  };
  const writerActor=(auth:Credential)=>({...auth.actor,grantActive:true});
  const clockState=()=>db.prepare(`SELECT observed_ms AS now,fault FROM scheduler_metadata JOIN publication_effect_clock USING(singleton)`)
    .get() as {now:number;fault:number};
  function sampleClock(now:number):boolean {
    const prior=clockState();
    if(!instant(now)||!observeSchedulerClock(db,now)) {
      db.prepare("UPDATE publication_effect_clock SET fault=1 WHERE singleton=1").run();
      return false;
    }
    if(prior.fault===1 && now<=prior.now) return false;
    if(prior.fault===1) db.prepare("UPDATE publication_effect_clock SET fault=0 WHERE singleton=1").run();
    return true;
  }
  function observeClock(auth:Credential,now:number):Decision<number> {
    if(!authorized(auth,"owner")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>sampleClock(now)?accept(now):reject("CLOCK_REVIEW")).immediate();
  }
  function reviseGrant(auth:Credential,expected:number,active:boolean):Decision<Grant> {
    if(!authorized(auth,"owner")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>{
      const previous=grant();
      if((previous?.revision??0)!==expected||typeof active!=="boolean") return reject("PUBLISHER_GRANT_REVISION_CONFLICT");
      const row:Grant={revision:expected+1,active:Number(active),changed_at_ms:clockState().now,owner:auth.actor.principal};
      db.prepare("INSERT INTO publication_grant_revisions VALUES(?,?,?,?)").run(row.revision,row.active,row.changed_at_ms,row.owner);
      return accept(row);
    }).immediate();
  }
  function intentFor(id:string):EffectIntent|undefined {
    const value=db.prepare("SELECT body FROM publication_effect_intents WHERE publication_id=?").pluck().get(id);
    return typeof value==="string" ? JSON.parse(value) as EffectIntent : undefined;
  }
  const publication=(id:string)=>db.prepare("SELECT * FROM coordinator_publications WHERE publication_id=?").get(id) as Publication|undefined;
  const permit=(id:string)=>db.prepare("SELECT * FROM publication_write_permits WHERE permit_id=?").get(id) as Permit|undefined;
  const consumed=(id:string)=>!!db.prepare("SELECT 1 FROM publication_write_permits WHERE publication_id=? AND authorized_at_ms IS NOT NULL").get(id);
  const pointer=(id:string)=>db.prepare("SELECT body FROM publication_effect_commits WHERE publication_id=?").pluck().get(id) as string|undefined;
  const runFor=(id:string)=>{
    const body=db.prepare("SELECT body FROM scheduler_runs WHERE run_id=?").pluck().get(id);
    return typeof body==="string"?JSON.parse(body) as RunProjection:undefined;
  };
  function catalogReceipt(id:string) {
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='publication_catalog_receipts'").get()) return undefined;
    const body=db.prepare("SELECT body FROM publication_catalog_receipts WHERE publication_id=?").pluck().get(id);
    return typeof body==="string"?JSON.parse(body) as CatalogReceipt:undefined;
  }
  function readPublication(targetKey:string) {
    if(db.inTransaction) throw Error("PUBLISHER_EXTERNAL_EFFECT_INSIDE_TRANSACTION");
    const body=db.prepare("SELECT body FROM publication_effect_commits WHERE target_key=?").pluck().get(targetKey);
    if(typeof body!=="string") return null;
    const committed=JSON.parse(body) as Pointer;
    return {pointer:committed,bytes:staging.read(committed.artifactSha256)};
  }
  function audit(row:PublicationRow,type:string,payload:object,now:number) {
    db.prepare(`INSERT INTO coordinator_events(event_id,workflow_id,job_id,event_type,payload_json,occurred_at_ms)
      SELECT ?,workflow_id,?,?,?,? FROM coordinator_jobs WHERE job_id=?`)
      .run(randomUUID(),row.job_id,type,JSON.stringify({publication_id:row.publication_id,...payload}),now,row.job_id);
  }
  function live(row:Publication|undefined,auth:Credential,fence:number,now:number):row is Publication & {publisher_lease_until_ms:number} {
    return !!row && row.state==="PUBLISHING" && row.publisher_owner===auth.actor.principal &&
      row.execution_attempt===fence && row.publisher_lease_until_ms!==null && now<row.publisher_lease_until_ms;
  }
  function hasDebit(receipt:Pointer,evidenceDigest=commandDigest(receipt)):boolean {
    const d=db.prepare("SELECT effect_date,body FROM scheduler_debits WHERE publication_id=?").get(receipt.publicationId) as DebitRow|undefined;
    const effect=db.prepare("SELECT body FROM scheduler_effects WHERE publication_id=? AND unresolved=0")
      .pluck().get(receipt.publicationId);
    if (!d || typeof effect!=="string" || d.effect_date!==taipeiBusinessDate(receipt.committedAtMs)) return false;
    const observed=JSON.parse(effect) as ProjectedEffect;
    const debit=JSON.parse(d.body) as PhysicalDebit;
    return debit.publicationId===receipt.publicationId && debit.lane==="SCHEDULED" && scopeKey(debit.scope)===scopeKey(root!.scope) &&
      debit.effectDate===d.effect_date && debit.evidenceDigest===evidenceDigest &&
      observed.state==="VERIFIED" && !observed.settlementPending && observed.effectAtMs===receipt.committedAtMs &&
      observed.effectDate===debit.effectDate && observed.evidenceDigest===debit.evidenceDigest;
  }
  function settled(row:Publication|undefined) {
    if (!row || !row.receipt_json) return undefined;
    const result=JSON.parse(row.receipt_json) as Receipt;
    const committed=pointer(row.publication_id);
    const {observedAtMs,acceptedAtMs,evidenceDigest,...identity}=result;
    return committed && result.type==="i03-synthetic-pointer-v2" && result.publicationId===row.publication_id &&
      instant(observedAtMs)&&instant(acceptedAtMs)&&result.committedAtMs<=observedAtMs&&observedAtMs<=acceptedAtMs&&
      evidenceDigest===commandDigest(identity)&&evidenceDigest===commandDigest(JSON.parse(committed))&&
      hasDebit(result,evidenceDigest) ? result : undefined;
  }
  function dispatchAllowed(intent:EffectIntent,auth:Credential,now:number) {
    const run=activeSchedulerRun(db,intent.runId,now);
    return run && dispatchAdmission({flags:schedulerFlags(auth.actor),grantActive:grant()?.active===1,
      versionAdmitted:true,ownerValid:true,qualityVerified:true,maintenance:maintenance(),status:run.status,
      nowMs:now,dueMs:run.dueMs,deadlineMs:run.deadlineMs,
      resources:{...auth.actor.resources,manualDemand:auth.actor.resources.manualDemand||schedulerManualDemand(db,root!.scope.workflowId,now)}
    }).ok && auth.actor.materialLookup.checked===true &&
      !auth.actor.materialLookup.existingVideoIds.includes(intent.target.material_id.slice(4)) ? run : undefined;
  }
  async function manifestBytes(hash:string) {
    if (!digest(hash)) throw Error("PUBLISHER_EFFECT_MANIFEST_INVALID");
    const result=await verifyCoordinatorFixtureArtifact(artifactDir,hash);
    if (result.size_bytes>MAX_MANIFEST_BYTES) throw Error("PUBLISHER_EFFECT_MANIFEST_INVALID");
    const bytes=await readFile(result.path);
    if (bytes.length>MAX_MANIFEST_BYTES || sha(bytes)!==hash) throw Error("PUBLISHER_EFFECT_MANIFEST_INVALID");
    const manifest=JSON.parse(bytes.toString("utf8"));
    const refs=[manifest.source_sha256,manifest.elp_kit_plan_sha256,manifest.hashes?.media,manifest.hashes?.subtitle,manifest.hashes?.learning_content];
    if(!refs.every(digest)) throw Error("PUBLISHER_EFFECT_MANIFEST_INVALID");
    await Promise.all(refs.map(ref=>verifyCoordinatorFixtureArtifact(artifactDir,ref)));
    return bytes;
  }
  function quality(input:PrepareEffect,bytes:Buffer) {
    const {job,evidence,qualityDigest}=completedBbcSkillEvidence(db,input.jobId,input.manifestSha);
    const data=JSON.parse(bytes.toString("utf8")) as Record<string,unknown>;
    if(data.schema!=="validated-elp-artifact-v1" || data.quality_scope!=="portable-kit-fixture" ||
       data.workflow!==job.workflow_id || data.video_id!==job.job_key || data.run_id!==input.runId || data.skill_digest!==input.skillDigest ||
       data.source_sha256!==job.checkpoint.skill_source_sha256 || data.elp_kit_plan_sha256!==job.checkpoint.elp_kit_plan_sha256 ||
       commandDigest(data.hashes)!==commandDigest(evidence.hashes)) throw Error("PUBLISHER_EFFECT_MANIFEST_INVALID");
    return qualityDigest;
  }
  async function prepare(auth:Credential,input:PrepareEffect):Promise<Decision<EffectIntent>> {
    if (!authorized(auth,"owner")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    if (!identifier(input.jobId)||!identifier(input.runId)||input.skillDigest!==BBC_SKILL_DIGEST||input.expectedVersion!==0||
        input.target.project!==root!.scope.target.project||input.target.bucket!==root!.scope.target.bucket||
        input.target.uid!==root!.scope.target.ownerUid||!identifier(input.target.material_id))
      return reject("PUBLISHER_EFFECT_TARGET_OR_SKILL_MISMATCH");
    const sealed={...input,target:{project:input.target.project,bucket:input.target.bucket,uid:input.target.uid,material_id:input.target.material_id}};
    let bytes:Buffer;
    try {bytes=await manifestBytes(sealed.manifestSha);} catch {return reject("PUBLISHER_EFFECT_MANIFEST_INVALID");}
    return db.transaction(()=>{
      const now=clock();
      if (!sampleClock(now)) return reject("CLOCK_REVIEW");
      let qualityDigest:string;
      try { qualityDigest=quality(sealed,bytes); } catch { return reject("PUBLISHER_EFFECT_QUALITY_REQUIRED"); }
      const existing=db.prepare("SELECT publication_id FROM publication_effect_intents WHERE job_id=?").pluck().get(sealed.jobId);
      const intentDigest=commandDigest([sealed,qualityDigest,scopeKey(root!.scope)]);
      if(typeof existing==="string") {
        const prior=intentFor(existing)!;
        return prior.effect.intentDigest===intentDigest ? accept(prior) : reject("PUBLISHER_EFFECT_INTENT_CONFLICT");
      }
      if (needsRecovery()) return reject("PUBLISHER_EFFECT_RECOVERY_REQUIRED");
      if (maintenance() || !schedulerWorkRun(db,{actor:auth.actor,runId:sealed.runId},root!.scope.workflowId,now))
        return reject("PUBLISHER_EFFECT_NOT_ADMITTED");
      const created=reserveCompletedBbcEffect(db,sealed.jobId,sealed.manifestSha,sealed.runId,sealed.skillDigest,sealed.target,auth.actor,now,CATALOG_PROTOCOL_3_DIGEST);
      if(!created.ok) return created;
      const {publicationId,generation}=created.value;
      const intent:EffectIntent={...sealed,qualityDigest,effect:{publicationId,generation,intentDigest,
        targetKey:publication(publicationId)!.target_key,artifactSha256:sealed.manifestSha,expectedVersion:0}};
      db.prepare("INSERT INTO publication_effect_intents VALUES(?,?,?,?)").run(publicationId,sealed.jobId,intent.effect.targetKey,JSON.stringify(intent));
      return accept(intent);
    }).immediate();
  }
  function claim(auth:Credential,id:string,mode:"WRITE"|"READ"|"CATALOG",leaseMs=30_000):Decision<{fence:number}> {
    if (!authorized(auth,mode==="WRITE"?"writer":"reader")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>{
      const now=clock();
      if (!sampleClock(now)) return reject("CLOCK_REVIEW");
      const intent=intentFor(id);
      const eligible=intent && (mode==="WRITE" ? !consumed(id) && !needsRecovery() && dispatchAllowed(intent,auth,now) :
        mode==="READ" ? consumed(id) && !settled(publication(id)) : catalogReader && pointer(id) && !catalogReceipt(id));
      const result=eligible ? claimI03Publication(db,mode==="WRITE"?writerActor(auth):auth.actor,id,now,leaseMs,mode!=="WRITE") : null;
      return result ? accept({fence:result.execution_attempt}) : reject("PUBLISHER_EFFECT_CLAIM_DENIED");
    }).immediate();
  }
  function issue(auth:Credential,id:string,fence:number,ttlMs:number):Decision<Permit> {
    if (!authorized(auth,"writer")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>{
      const now=clock(),row=publication(id),intent=intentFor(id);
      if (!sampleClock(now)) return reject("CLOCK_REVIEW");
      if (!live(row,auth,fence,now)) return reject("STALE_FENCE");
      if (!Number.isSafeInteger(ttlMs)||ttlMs<1||ttlMs>30_000||!intent||consumed(id)||needsRecovery())
        return reject("PUBLISHER_PERMIT_UNAVAILABLE");
      const run=dispatchAllowed(intent,auth,now);
      const revision=grant();
      if (!run || revision?.active!==1) return reject("PUBLISHER_EFFECT_NOT_ADMITTED");
      const expires=Math.min(now+ttlMs,row.publisher_lease_until_ms,run.deadlineMs);
      if (expires<=now) return reject("PUBLISHER_PERMIT_EXPIRED");
      const prior=db.prepare("SELECT * FROM publication_write_permits WHERE publication_id=? AND status='READY'").get(id) as Permit|undefined;
      if (prior && prior.fence===fence && prior.expires_at_ms>now && granted(prior)) return accept(prior);
      if (prior) db.prepare("UPDATE publication_write_permits SET status='EXPIRED' WHERE permit_id=?").run(prior.permit_id);
      const idempotent:Permit={permit_id:randomUUID(),publication_id:id,owner:auth.actor.principal,fence,expires_at_ms:expires,
        status:"READY",grant_revision:revision.revision,staged_at_ms:null,authorized_at_ms:null};
      db.prepare("INSERT INTO publication_write_permits VALUES(?,?,?,?,?,?,NULL,NULL,'READY')")
        .run(idempotent.permit_id,id,idempotent.owner,fence,expires,revision.revision);
      audit(row,"PUBLISHER_WRITE_PERMIT_ISSUED",{fence,expires_at_ms:expires},now);
      return accept(idempotent);
    }).immediate();
  }
  function revoke(auth:Credential,id:string):Decision<string> {
    const isOwner=authorized(auth,"owner");
    if (!isOwner && !authorized(auth,"writer")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>{
      const now=clockState().now,p=permit(id),row=p&&publication(p.publication_id);
      if (!p||!row||!(p.status==="READY"||p.status==="CONSUMED")||pointer(p.publication_id)||
          (!isOwner && (!live(row,auth,p.fence,now)||p.owner!==auth.actor.principal)))
        return reject("PUBLISHER_PERMIT_UNAVAILABLE");
      db.prepare("UPDATE publication_write_permits SET status='REVOKED' WHERE permit_id=?").run(id);
      audit(row,"PUBLISHER_WRITE_PERMIT_REVOKED",{fence:p.fence},now);
      return accept("REVOKED");
    }).immediate();
  }
  function invalidateFence(auth:Credential,id:string,expected:number):Decision<number> {
    if(!authorized(auth,"owner")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>{
      const row=publication(id),now=clockState().now;
      if(!row||!intentFor(id)||row.state!=="PUBLISHING"||row.execution_attempt!==expected||
         row.publisher_lease_until_ms===null||row.publisher_lease_until_ms<=now) return reject("STALE_FENCE");
      db.prepare("UPDATE coordinator_publications SET execution_attempt=execution_attempt+1 WHERE publication_id=?").run(id);
      audit(row,"PUBLISHER_FENCE_INVALIDATED",{fence:expected},now);
      return accept(expected+1);
    }).immediate();
  }
  function observeEffect(auth:Credential,intent:EffectIntent,record:Pointer,fence:number,now:number) {
    return applySchedulerCommand(db,{type:"OBSERVE_EFFECT",state:"VERIFIED",publicationId:record.publicationId,runId:intent.runId,
      effectAtMs:record.committedAtMs,evidenceDigest:commandDigest(record),ownership:{submittedFence:fence,currentFence:fence}},
    {...auth.actor,requestId:randomUUID()},now,{maintenance:maintenance()});
  }
  function commitVisibility(auth:Credential,id:string,intent:EffectIntent):Decision<Pointer> {
    // Linearization is this transaction's durable commit in the synthetic authority.
    // Its clock is ordered state. Never infer real commit time from a wall-clock sample.
    return db.transaction(()=>{
      const {now,fault}=clockState(),p=permit(id),row=publication(intent.effect.publicationId);
      if(fault) return reject("CLOCK_REVIEW");
      if(!p||p.status!=="CONSUMED"||p.authorized_at_ms===null||p.staged_at_ms===null) return reject("PUBLISHER_PERMIT_UNAVAILABLE");
      if(!authorized(auth,"writer")||!granted(p)) return reject("PUBLISHER_GRANT_REVOKED");
      if(!row||row.execution_attempt!==p.fence||row.publisher_owner!==p.owner||p.owner!==auth.actor.principal||row.state!=="PUBLISHING")
        return reject("STALE_FENCE");
      const date=db.prepare("SELECT business_date FROM scheduler_runs WHERE run_id=?").pluck().get(intent.runId) as string;
      const deadline=dayWindow(date).deadlineMs;
      if(now>deadline && taipeiBusinessDate(now)!==date) return reject("PUBLISHER_BUSINESS_DAY_CHANGED");
      if(now>=deadline) return reject("PUBLISHER_DEADLINE");
      if(row.publisher_lease_until_ms===null||now>=row.publisher_lease_until_ms) return reject("PUBLISHER_LEASE_EXPIRED");
      if(now>=p.expires_at_ms) return reject("PUBLISHER_PERMIT_EXPIRED");
      if(schedulerManualDemand(db,root!.scope.workflowId,now)) return reject("PUBLISHER_MANUAL_PRIORITY");
      if(!dispatchAllowed(intent,auth,now)) return reject("PUBLISHER_EFFECT_NOT_ADMITTED");
      if(intent.effect.expectedVersion!==0||db.prepare("SELECT 1 FROM publication_effect_commits WHERE target_key=?").get(intent.effect.targetKey))
        return reject("PUBLISHER_FIXTURE_PRECONDITION");
      const record:Pointer={...intent.effect,type:"i03-synthetic-pointer-v2",targetVersion:1,grantRevision:p.grant_revision,
        fence:p.fence,stagedAtMs:p.staged_at_ms,authorizedAtMs:p.authorized_at_ms,committedAtMs:now};
      // Same-day UNKNOWN already owns the hold. The frozen reducer validates the loaded
      // projection, including the capacity invariant, and converts the hold into one debit.
      const decision=observeEffect(auth,intent,record,p.fence,now);
      if(!decision.ok) throw Error(decision.reason);
      if(!hasDebit(record)) throw Error("PHYSICAL_DEBIT_REQUIRED");
      db.prepare("INSERT INTO publication_effect_commits VALUES(?,?,?)").run(record.publicationId,record.targetKey,JSON.stringify(record));
      audit(row,"PUBLISHER_VISIBILITY_COMMITTED",{committed_at_ms:now,fence:p.fence,grant_revision:p.grant_revision},now);
      return accept(record);
    }).immediate();
  }
  function settle(auth:Credential,id:string,fence:number,observedAtMs:number):EffectResult {
    return db.transaction(()=>{
      const {now,fault}=clockState(),row=publication(id),intent=intentFor(id),body=pointer(id);
      if(fault) return unknown("CLOCK_REVIEW");
      if(!live(row,auth,fence,now)||!intent||!consumed(id)||maintenance()) return unknown("STALE_FENCE");
      if(!body) return unknown("PUBLISHER_EFFECT_UNPROVEN");
      const record=JSON.parse(body) as Pointer;
      if(!instant(observedAtMs)||record.committedAtMs>observedAtMs||observedAtMs>now) return unknown("CLOCK_REVIEW");
      const evidenceDigest=commandDigest(record);
      if(!hasDebit(record)) {
        const decision=observeEffect(auth,intent,record,fence,now);
        if(!decision.ok) return unknown(decision.reason);
        if(!hasDebit(record)) return unknown("PHYSICAL_DEBIT_REQUIRED");
      }
      const prior=row.receipt_json?JSON.parse(row.receipt_json) as Receipt:undefined;
      const receipt:Receipt=prior?.evidenceDigest===evidenceDigest?prior:{...record,evidenceDigest,observedAtMs,acceptedAtMs:now};
      db.prepare(`UPDATE coordinator_publications SET state=?,receipt_json=?,publisher_owner=NULL,publisher_lease_until_ms=NULL,
        updated_at_ms=? WHERE publication_id=?`).run(catalogReceipt(id)?"COMPLETED":"VERIFYING",JSON.stringify(receipt),now,id);
      audit(row,"PUBLISHER_EFFECT_SETTLED",{effect_date:taipeiBusinessDate(record.committedAtMs),evidence_digest:evidenceDigest},now);
      return {status:"VERIFIED",receipt} as const;
    }).immediate();
  }
  async function execute(auth:Credential,id:string):Promise<Decision<EffectResult>> {
    if (db.inTransaction) throw Error("PUBLISHER_EXTERNAL_EFFECT_INSIDE_TRANSACTION");
    if (!authorized(auth,"writer")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    const initial=permit(id),intent=initial&&intentFor(initial.publication_id);
    if (!initial||initial.status!=="READY"||!intent||initial.owner!==auth.actor.principal) return reject("PUBLISHER_PERMIT_UNAVAILABLE");
    let bytes:Buffer;
    try {bytes=await manifestBytes(intent.manifestSha);} catch {return reject("PUBLISHER_EFFECT_MANIFEST_INVALID");}
    try {staging.stage(intent.manifestSha,bytes);} catch {return reject("PUBLISHER_FIXTURE_EVIDENCE_INVALID");}
    const stagedAt=clockState().now;
    await faults.afterStage?.();
    const dispatch=db.transaction(()=>{
      const now=clock(),p=permit(id),row=publication(initial.publication_id);
      if (!sampleClock(now)) return reject("CLOCK_REVIEW");
      if (!p||p.status!=="READY") return reject("PUBLISHER_PERMIT_UNAVAILABLE");
      if (!granted(p)) return reject("PUBLISHER_GRANT_REVOKED");
      if (!live(row,auth,p.fence,now)) return reject("STALE_FENCE");
      if (now>=p.expires_at_ms) {
        db.prepare("UPDATE publication_write_permits SET status='EXPIRED' WHERE permit_id=?").run(id);
        audit(row,"PUBLISHER_WRITE_PERMIT_EXPIRED",{fence:p.fence},now);
        return reject("PUBLISHER_PERMIT_EXPIRED");
      }
      try {
        if(quality(intent,bytes)!==intent.qualityDigest) return reject("PUBLISHER_EFFECT_QUALITY_REQUIRED");
      } catch { return reject("PUBLISHER_EFFECT_QUALITY_REQUIRED"); }
      const args={publicationId:p.publication_id,runId:intent.runId,ownership:{submittedFence:p.fence,currentFence:row.execution_attempt}};
      const facts={maintenance:maintenance()};
      // The savepoint rolls both reducer transitions back on denial, while preserving the clock observation.
      db.exec("SAVEPOINT permit_consumption");
      try {
        const result=applySchedulerCommand(db,{...args,type:"RECORD_DISPATCH",qualityVerified:true},
          {...writerActor(auth),requestId:"dispatch-"+id},now,facts);
        const observation=result.ok ? applySchedulerCommand(db,{...args,type:"OBSERVE_EFFECT",state:"UNKNOWN",effectAtMs:null,evidenceDigest:null},
          {...auth.actor,requestId:"unknown-"+id},now,facts) : result;
        if(!observation.ok) {
          db.exec("ROLLBACK TO permit_consumption");
          return observation;
        }
        db.prepare("UPDATE publication_write_permits SET status='CONSUMED',staged_at_ms=?,authorized_at_ms=? WHERE permit_id=?")
          .run(stagedAt,now,id);
        audit(row,"PUBLISHER_WRITE_PERMIT_CONSUMED",{fence:p.fence},now);
        return accept(p);
      } catch(error) {
        db.exec("ROLLBACK TO permit_consumption");
        throw error;
      } finally { db.exec("RELEASE permit_consumption"); }
    }).immediate();
    if (!dispatch.ok) return dispatch;
    const p=dispatch.value;
    try {
      await faults.beforeWrite?.();
      staging.read(intent.manifestSha);
      const committed=commitVisibility(auth,id,intent);
      if(!committed.ok) return accept(unknown(committed.reason));
      if(faults.afterWrite) {
        let timer:ReturnType<typeof setTimeout>|undefined;
        try {
          await Promise.race([faults.afterWrite(),new Promise<never>((_,fail)=>{
            timer=setTimeout(()=>fail(Error("PUBLISHER_EFFECT_ACK_TIMEOUT")),faults.ackTimeoutMs??5_000);
          })]);
        } finally { clearTimeout(timer); }
      }
      return accept(settle(auth,p.publication_id,p.fence,clockState().now));
    } catch(error) {
      const code=error instanceof Error && /^PUBLISHER_[A-Z_]+$/.test(error.message) ? error.message : "PUBLISHER_EFFECT_RESULT_UNCERTAIN";
      return accept(unknown(code));
    }
  }
  function reconcile(auth:Credential,id:string,fence:number):Decision<EffectResult> {
    if (db.inTransaction) throw Error("PUBLISHER_EXTERNAL_EFFECT_INSIDE_TRANSACTION");
    if (!authorized(auth,"reader")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    const preflight=db.transaction(()=>{
      const now=clock();
      if (!sampleClock(now)) return reject("CLOCK_REVIEW");
      const row=publication(id),prior=settled(row);
      if (prior) return accept({prior});
      const intent=intentFor(id);
      return intent && consumed(id) && live(row,auth,fence,now) && !maintenance()
        ? accept({intent}) : reject("STALE_FENCE");
    }).immediate();
    if (!preflight.ok) return preflight;
    if ("prior" in preflight.value)
      return accept({status:"VERIFIED",receipt:preflight.value.prior});
    let record:ReturnType<typeof readPublication>;
    try { record=readPublication(preflight.value.intent.effect.targetKey); }
    catch { return accept(unknown("PUBLISHER_EFFECT_EVIDENCE_CONFLICT")); }
    return accept(record ? settle(auth,id,fence,clockState().now) : unknown("PUBLISHER_EFFECT_UNPROVEN"));
  }
  async function acceptCatalog(auth:Credential,id:string,fence:number):Promise<Decision<CatalogReceipt>> {
    if(!catalogReader) return reject("PUBLISHER_CATALOG_AUTHORITY_UNSUPPORTED");
    if(db.inTransaction) throw Error("PUBLISHER_EXTERNAL_EFFECT_INSIDE_TRANSACTION");
    if(!authorized(auth,"reader")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    const pending=db.transaction(()=>{
      const started=clock();
      if(!sampleClock(started)) return reject("CLOCK_REVIEW");
      const body=pointer(id),intent=intentFor(id),row=publication(id);
      if(!body||!intent||!row) return reject("PUBLISHER_CATALOG_EFFECT_REQUIRED");
      const record=JSON.parse(body) as Pointer,pointerDigest=commandDigest(record);
      if(!hasDebit(record)) return reject("PHYSICAL_DEBIT_REQUIRED");
      const run=runFor(intent.runId),binding=run?.reservations.find(item=>item.binding.publicationId===id)?.binding;
      if(!run||!validBinding(binding)||binding.catalogHash!==CATALOG_PROTOCOL_3_DIGEST||
        binding.generation!==record.generation||binding.manifestHash!==record.artifactSha256||
        row.job_id!==intent.jobId||row.target_key!==record.targetKey||intent.effect.intentDigest!==record.intentDigest||
        run.businessDate!==taipeiBusinessDate(record.committedAtMs)||record.committedAtMs<run.dueMs||record.committedAtMs>=run.deadlineMs||
        row.publication_generation!==record.generation||row.manifest_hash!==record.artifactSha256)
        return reject("PUBLISHER_CATALOG_BINDING_INVALID");
      const identity:CatalogIdentity={binding,runId:intent.runId,jobId:intent.jobId,materialId:intent.target.material_id,pointerDigest};
      const prior=catalogReceipt(id);
      if(prior) {
        const found=(prior.recognition==="LATE_RECORDED"?run.late:run.credits).find(item=>item.publicationId===id);
        return commandDigest(prior.identity)===commandDigest(identity)&&prior.evidenceDigest===commandDigest(prior.evidence)&&
          !!found&&found.acceptedAtMs===prior.acceptedAtMs&&found.receiptDigest===commandDigest(binding)
          ? accept({prior}) : reject("PUBLISHER_CATALOG_RECEIPT_INVALID");
      }
      if(!live(row,auth,fence,started)||maintenance()) return reject("STALE_FENCE");
      return accept({started,identity,record,intent});
    }).immediate();
    if(!pending.ok) return pending;
    if("prior" in pending.value) return accept(pending.value.prior);
    const {started,identity,record,intent}=pending.value;
    let evidence:CatalogEvidence|null;
    try {
      staging.read(record.artifactSha256);
      const {job,evidence:quality,qualityDigest}=completedBbcSkillEvidence(db,intent.jobId,intent.manifestSha);
      const b=identity.binding;
      if(job.job_key!==b.videoId||qualityDigest!==b.qualityDigest||quality.hashes.media!==b.mediaHash||
        quality.hashes.subtitle!==b.subtitleHash||quality.hashes.learning_content!==b.learningHash)
        return reject("PUBLISHER_CATALOG_BINDING_INVALID");
      const [media,subtitle,learning]=await Promise.all([b.mediaHash,b.subtitleHash,b.learningHash]
        .map(hash=>verifyCoordinatorFixtureArtifact(artifactDir,hash))) as [
          Awaited<ReturnType<typeof verifyCoordinatorFixtureArtifact>>,Awaited<ReturnType<typeof verifyCoordinatorFixtureArtifact>>,
          Awaited<ReturnType<typeof verifyCoordinatorFixtureArtifact>>,
        ];
      const canonical=canonicalLearningPublication(await readFile(learning.path),b.learningHash);
      const expected:CatalogExpected={materialId:identity.materialId,title:job.title,assetId:identity.materialId+"_"+b.mediaHash.slice(0,20),
        mediaHash:b.mediaHash,mediaBytes:media.size_bytes,subtitleHash:b.subtitleHash,subtitleBytes:subtitle.size_bytes,
        learningHash:canonical.sha256,learningBytes:canonical.bytes.length,documentId:canonical.documentId,
        folderId:null,rootId:null,folderName:null};
      evidence=await verifyPublicationCatalog(catalogReader,identity,expected);
    } catch {return reject("PUBLISHER_CATALOG_READBACK_REQUIRED");}
    if(!evidence) return reject("PUBLISHER_CATALOG_READBACK_REQUIRED");
    const observed=clock();
    const verified=evidence;
    return db.transaction(()=>{
      const now=clock(),row=publication(id);
      if(!sampleClock(now)) return reject("CLOCK_REVIEW");
      if(!live(row,auth,fence,now)||maintenance()) return reject("STALE_FENCE");
      if(!instant(observed)||observed<started||now<observed||now-started>CATALOG_PROTOCOL_3.maxEvidenceAgeMs||
        catalogReader.isCurrent(verified.proof)!==true) return reject("PUBLISHER_CATALOG_EVIDENCE_STALE");
      if(!hasDebit(record)) return reject("PHYSICAL_DEBIT_REQUIRED");
      if(pointer(id)!==JSON.stringify(record)||catalogReceipt(id)) return reject("PUBLISHER_CATALOG_RECEIPT_INVALID");
      const decision=applySchedulerCommand(db,{type:"RECORD_RECEIPT",runId:intent.runId,publicationId:id,binding:identity.binding,
        qualityVerified:true,catalogMatched:true,ownership:{submittedFence:fence,currentFence:row.execution_attempt}},
      {...auth.actor,requestId:"i04-"+id},now,{maintenance:maintenance()});
      if(!decision.ok) return decision;
      if(decision.value!=="CREDIT_RECORDED"&&decision.value!=="LATE_RECORDED") throw Error("PUBLISHER_CATALOG_UNEXPECTED_REPLAY");
      const receipt:CatalogReceipt={identity,evidence:verified,evidenceDigest:commandDigest(verified),
        observedAtMs:observed,acceptedAtMs:now,recognition:decision.value};
      db.prepare("INSERT INTO publication_catalog_receipts VALUES(?,?)").run(id,JSON.stringify(receipt));
      db.prepare(`UPDATE coordinator_publications SET state='COMPLETED',publisher_owner=NULL,publisher_lease_until_ms=NULL,updated_at_ms=?
        WHERE publication_id=?`).run(now,id);
      audit(row,"PUBLISHER_CATALOG_ACCEPTED",{recognition:receipt.recognition,revision:verified.proof.revision,evidence_digest:receipt.evidenceDigest},now);
      return accept(receipt);
    }).immediate();
  }
  function completeRun(auth:Credential,id:string) {
    if(!catalogReader||!authorized(auth,"owner")) return reject("PUBLISHER_AUTHORIZATION_REQUIRED");
    return db.transaction(()=>{
      const now=clock();
      if(!sampleClock(now)) return reject("CLOCK_REVIEW");
      const prior=runFor(id);
      if(!prior) return reject("RUN_NOT_FOUND");
      for(const credit of [...prior.credits,...prior.late]) {
        const body=pointer(credit.publicationId);
        if(!body||!hasDebit(JSON.parse(body) as Pointer)) return reject("PHYSICAL_DEBIT_REQUIRED");
        const receipt=catalogReceipt(credit.publicationId);
        const binding=prior.reservations.find(item=>item.binding.publicationId===credit.publicationId)?.binding;
        if(!receipt||!binding||receipt.identity.pointerDigest!==commandDigest(JSON.parse(body))||
          receipt.identity.runId!==id||receipt.acceptedAtMs!==credit.acceptedAtMs||
          receipt.evidenceDigest!==commandDigest(receipt.evidence)||credit.receiptDigest!==commandDigest(binding)||
          commandDigest(receipt.identity.binding)!==credit.receiptDigest)
          return reject("PUBLISHER_CATALOG_RECEIPT_INVALID");
      }
      if(["ACTIVE","WAITING","DUE"].includes(prior.status)&&now>=prior.deadlineMs) {
        const closed=executeSchedulerControl(db,{...auth.actor,requestId:"i04-close-"+id},{type:"CLOSE_RUN",runId:id,reason:"DEADLINE"},now);
        if(!closed.ok) return closed;
      }
      if(runFor(id)?.status==="CLOSING") {
        const finalized=executeSchedulerControl(db,{...auth.actor,requestId:"i04-final-"+id},{type:"FINALIZE_RUN",runId:id},now);
        if(!finalized.ok) return finalized;
      }
      const result=runFor(id)!;
      return accept({status:result.status,target:result.snapshot.targetCount,credited:result.credits.length,
        late:result.late.length,shortfall:result.snapshot.targetCount-result.credits.length});
    }).immediate();
  }
  return {prepare,claim,issue,revoke,execute,reconcile,readPublication,reviseGrant,observeClock,invalidateFence,acceptCatalog,completeRun};
}
