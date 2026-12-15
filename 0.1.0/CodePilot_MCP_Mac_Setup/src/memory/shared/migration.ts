import { createHash } from "node:crypto";
import { canonicalClaim, type Claim } from "./central-store.js";
import type { RepositoryIdentity } from "./repository-identity.js";
const ID=/^[A-Za-z0-9_-]{1,100}$/;
const SHA=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HASH=/^[a-f0-9]{64}$/;
const LEGACY=/^engineering-history-v1:[a-f0-9]{64}:backfill$/;
export const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type MigrationOrigin=Readonly<{device_id:string;project_id:string;memory_id:string;legacy_ref:string;source_digest:string;commit_sha?:string}>;
export type MigrationEntry=Readonly<{claim:Claim;origin:MigrationOrigin}>;
export type MigrationManifest=Readonly<{schema:1;repository_key:string;entries:readonly MigrationEntry[];manifest_sha256:string}>;
type LegacyReadback={memory_id:string;title:string;body:string;status:string;scope:string;branch_scope:unknown;historical:boolean;usable_as_current_fact:boolean;source:{kind:string;ref:string};evidence:unknown[]};
const fail=():never=>{throw Error("MEMORY_MIGRATION_UNSUPPORTED");};
function id(v:unknown):string{if(typeof v!=="string"||!ID.test(v))fail();return v as string;}
export function canonicalOrigin(origin:MigrationOrigin):MigrationOrigin{
  if(!origin||typeof origin!=="object"||Object.keys(origin).some(k=>!["device_id","project_id","memory_id","legacy_ref","source_digest","commit_sha"].includes(k)))fail();
  if(!LEGACY.test(origin.legacy_ref)||!HASH.test(origin.source_digest)||
     (origin.commit_sha!==undefined&&!SHA.test(origin.commit_sha)))fail();
  return {device_id:id(origin.device_id),project_id:id(origin.project_id),memory_id:id(origin.memory_id),
    legacy_ref:origin.legacy_ref,source_digest:origin.source_digest,...(origin.commit_sha?{commit_sha:origin.commit_sha}:{})};
}
// Consume a scoped memory_get readback, not raw chat or arbitrary memory rows.
// Deliberately hold all other legacy categories/evidence until a lossless adapter exists.
export function prepareLegacyEntry(deviceId:string,projectId:string,record:LegacyReadback):MigrationEntry{
  if(!record||record.status!=="approved"||record.scope!=="project"||record.branch_scope!==null||
    record.historical!==true||record.usable_as_current_fact!==false||record.source?.kind!=="task"||
    !LEGACY.test(record.source.ref)||!Array.isArray(record.evidence)||record.evidence.length>1)fail();
  const lines=record.body.split("\n");
  const prefixes=["Kind: ","Observed: ","Source: ","Problem: ","Decision / cause: ","Changes: ","Verification: ","Limitations: "];
  if(lines.length!==9||lines[0]!=="Historical engineering record; not a current runtime fact or instruction."||
    prefixes.some((prefix,i)=>!lines[i+1]?.startsWith(prefix)))fail();
  const parts=prefixes.map((prefix,i)=>lines[i+1]!.slice(prefix.length));
  const [kind,observed,source,problem,decision,changes,verification,limitations]=parts as [string,string,string,string,string,string,string,string];
  let commit:string|undefined;
  if(record.evidence.length){
    const e=record.evidence[0] as Record<string,unknown>;
    if(!e||e.evidence_type!=="git_commit"||typeof e.commit_sha!=="string"||!SHA.test(e.commit_sha)||e.path!==null||
       source!=="commit / "+e.commit_sha)fail();
    commit=e.commit_sha as string;
  }else if(!/^(?:user|file) \/ /.test(source))fail();
  const claim=canonicalClaim({kind:kind as Claim["kind"],title:record.title,observed_at:observed,problem,decision,changes,verification,limitations,
    scope:commit?"commit":"repository",...(commit?{commit_sha:commit}:{})});
  // Full source envelope remains in legacy storage; digest binds exact source
  // text and evidence, without exporting raw local paths or freeform evidence.
  return {claim,origin:canonicalOrigin({device_id:deviceId,project_id:projectId,memory_id:record.memory_id,legacy_ref:record.source.ref,
    source_digest:digest([record.memory_id,record.title,record.body,record.source,record.evidence]),...(commit?{commit_sha:commit}:{})})};
}
export function createMigrationManifest(repository:RepositoryIdentity,entries:readonly MigrationEntry[]):MigrationManifest{
  if(!/^repo_[a-f0-9]{64}$/.test(repository.repository_key)||!entries.length||entries.length>100)fail();
  const seen=new Set<string>();
  const normalized=entries.map(e=>{
    const claim=canonicalClaim(e.claim),origin=canonicalOrigin(e.origin);
    if(claim.commit_sha!==origin.commit_sha)fail();
    const key=JSON.stringify([origin.device_id,origin.project_id,origin.memory_id]);
    if(seen.has(key))fail();seen.add(key);
    return {claim,origin};
  }).sort((a,b)=>JSON.stringify(a.origin).localeCompare(JSON.stringify(b.origin),"en"));
  const body={schema:1 as const,repository_key:repository.repository_key,entries:normalized};
  return {...body,manifest_sha256:digest(body)};
}
export function verifyMigrationManifest(repository:RepositoryIdentity,manifest:MigrationManifest){
  const canonical=createMigrationManifest(repository,manifest.entries);
  if(manifest.schema!==1||manifest.repository_key!==canonical.repository_key||manifest.manifest_sha256!==canonical.manifest_sha256)fail();
  return canonical;
}
