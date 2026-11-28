import Database from "better-sqlite3";
import { chmod, lstat, mkdir, realpath, rm, statfs, open, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { getDataDirectory } from "../storage.js";
import { scrubMemoryText } from "./retrieval/redaction.js";
import { lexicalIndexStatus } from "./retrieval/lexical-index.js";
export const MEMORY_SCHEMA_MAX=12;
function errorClass(error:unknown){
  const code=(error as {code?:string})?.code;
  return code==="SQLITE_BUSY"||code==="SQLITE_LOCKED"?"MEMORY_DATABASE_BUSY":code==="SQLITE_CANTOPEN"||code==="ENOENT"?"MEMORY_DATABASE_UNAVAILABLE":"MEMORY_DATABASE_CHECK_FAILED";
}
export function inspectDatabase(db:Database.Database){
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[]);
  const versions=tables.has("schema_migrations")?db.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all() as number[]:[];
  const quick=db.pragma("quick_check",{simple:true})==="ok";
  const fk=(db.pragma("foreign_key_check") as unknown[]).length;
  // Task plan schema 7/8 is lazily initialized by task-plans.ts.
  const expected=Array.from({length:MEMORY_SCHEMA_MAX},(_,i)=>i+1).filter(v=>v!==7&&v!==8);
  const complete=expected.every(v=>versions.includes(v))&&versions.includes(7)===versions.includes(8);
  const newer=versions.some(v=>v>MEMORY_SCHEMA_MAX);
  const count=(sql:string)=>Number(db.prepare(sql).pluck().get());
  const counts:Record<string,number>={};
  for(const name of ["memories","memory_evidence","memory_events","tasks","task_events","task_packets","memory_relations","memory_relation_events","memory_embedding_chunks","embedding_jobs","memory_evidence_verifications"]){
    if(tables.has(name))counts[name]=count("SELECT count(*) FROM "+name);
  }
  const checks:Record<string,number>={};
  if(tables.has("memories")&&tables.has("memories_fts")){
    checks.legacy_orphans=count("SELECT count(*) FROM memories_fts f LEFT JOIN memories m ON m.id=f.memory_id AND m.project_id=f.project_id WHERE m.id IS NULL");
    checks.legacy_missing=count("SELECT count(*) FROM memories m WHERE NOT EXISTS(SELECT 1 FROM memories_fts f WHERE f.memory_id=m.id AND f.project_id=m.project_id)");
    checks.legacy_duplicate_rows=count("SELECT coalesce(sum(n-1),0) FROM (SELECT count(*) n FROM memories_fts GROUP BY project_id,memory_id HAVING count(*)>1)");
  }
  if(tables.has("memory_lexical_state")&&tables.has("memory_lexical_pending")){
    const projects=db.prepare("SELECT DISTINCT project_id FROM memories UNION SELECT project_id FROM memory_lexical_state UNION SELECT project_id FROM memories_lexical_v2").pluck().all() as string[];
    checks.lexical_orphan=0;checks.lexical_missing=0;checks.lexical_pending=0;checks.lexical_scope=0;
    for(const id of projects){const r=lexicalIndexStatus(db,id);if("orphan" in r){checks.lexical_orphan+=r.orphan??0;checks.lexical_missing+=r.missing??0;checks.lexical_pending+=r.pending??0;}}
    checks.lexical_scope=count("SELECT count(*) FROM memory_lexical_state s JOIN memories m ON m.id=s.memory_id WHERE m.project_id<>s.project_id");
    checks.lexical_pending_scope=count("SELECT count(*) FROM memory_lexical_pending s JOIN memories m ON m.id=s.memory_id WHERE m.project_id<>s.project_id");
    checks.identifier_scope=count("SELECT count(*) FROM memory_identifiers i JOIN memories m ON m.id=i.memory_id WHERE m.project_id<>i.project_id");
    checks.lexical_untracked=count("SELECT count(*) FROM memories m WHERE m.status IN ('approved','active','stale','superseded') AND NOT EXISTS(SELECT 1 FROM memory_lexical_state s WHERE s.memory_id=m.id AND s.project_id=m.project_id) AND NOT EXISTS(SELECT 1 FROM memory_lexical_pending p WHERE p.memory_id=m.id AND p.project_id=m.project_id)");
  }
  if(tables.has("embedding_jobs")&&tables.has("memory_embedding_chunks")){
    checks.vector_scope=count("SELECT count(*) FROM embedding_jobs j JOIN memories m ON m.id=j.memory_id WHERE j.project_id<>m.project_id OR m.status NOT IN ('approved','active')");
    checks.vector_inconsistent=count(`SELECT count(*) FROM embedding_jobs j WHERE (j.status='ready' AND (j.chunk_count<1 OR j.chunk_count<>(SELECT count(*) FROM memory_embedding_chunks c WHERE c.project_id=j.project_id AND c.memory_id=j.memory_id AND c.model_id=j.model_id AND c.model_revision=j.model_revision AND c.normalization_version=j.normalization_version AND c.content_hash=j.content_hash))) OR (j.status<>'ready' AND EXISTS(SELECT 1 FROM memory_embedding_chunks c WHERE c.project_id=j.project_id AND c.memory_id=j.memory_id AND c.model_id=j.model_id AND c.model_revision=j.model_revision AND c.normalization_version=j.normalization_version))`);
    checks.vector_missing_jobs=count(`SELECT count(*) FROM memories m JOIN memory_embedding_models v ON v.project_id=m.project_id
      WHERE m.status IN ('approved','active') AND NOT EXISTS(SELECT 1 FROM embedding_jobs j WHERE j.project_id=m.project_id AND j.memory_id=m.id AND j.model_id=v.model_id AND j.model_revision=v.model_revision AND j.normalization_version=v.normalization_version)`);
    checks.vector_pending_jobs=count("SELECT count(*) FROM embedding_jobs WHERE status<>'ready'");
    checks.vector_dimension=count("SELECT count(*) FROM memory_embedding_chunks c JOIN memory_embedding_models m USING(project_id,model_id,model_revision,normalization_version) WHERE c.dimension<>m.dimension");
  }
  if(tables.has("memory_relations")){
    checks.relation_scope=count("SELECT count(*) FROM memory_relations r LEFT JOIN memories a ON a.id=r.from_memory_id AND a.project_id=r.project_id LEFT JOIN memories b ON b.id=r.to_memory_id AND b.project_id=r.project_id WHERE a.id IS NULL OR b.id IS NULL");
  }
  const structural=quick&&fk===0&&!newer&&tables.has("memories")&&tables.has("schema_migrations");
  const inconsistent=Object.entries(checks).some(([key,v])=>!["lexical_pending","vector_pending_jobs"].includes(key)&&v!==0);
  return {schema_versions:versions,schema_complete:complete,newer_schema:newer,quick_check:quick?"ok":"failed",foreign_key_violations:fk,counts,checks,structural_ok:structural,derived_consistent:!inconsistent,ready:structural&&complete&&!inconsistent&&!(checks.lexical_pending??0)&&(process.env.CODEPILOT_MEMORY_SEMANTIC!=="active"||!(checks.vector_pending_jobs??0))};
}
async function memoryFilePermissions(path: string) {
  const owner = process.getuid?.();
  const inspect = async (entryPath: string, directory: boolean, optional = false) => {
    try {
      const info = await lstat(entryPath);
      if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) {
        throw Error("MEMORY_DATABASE_PATH_UNSAFE");
      }
      if (owner === undefined) return "windows_acl_unverified";
      return info.uid === owner && (info.mode & 0o077) === 0 ? "owner_only" : "too_broad";
    } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  };
  return {
    directory: await inspect(dirname(path), true),
    database: await inspect(path, false),
    wal: await inspect(path + "-wal", false, true),
    shm: await inspect(path + "-shm", false, true),
    journal: await inspect(path + "-journal", false, true),
  };
}

export async function memoryHealth(path=join(getDataDirectory(),"memory.sqlite3")){
  let db:Database.Database|undefined;
  try{
    await memoryFilePermissions(path);
    db=new Database(path,{readonly:true,fileMustExist:true,timeout:1000});
    const result=db.transaction(()=>inspectDatabase(db!))();
    const permission_details=await memoryFilePermissions(path);
    const permissions=process.platform==="win32"?"windows_acl_unverified":Object.values(permission_details).includes("too_broad")?"too_broad":"owner_only";
    return {...result,ready:result.ready&&permissions!=="too_broad",available:true,permissions,permission_details,
      runtime:{node:process.version,platform:process.platform,arch:process.arch,sqlite:db.prepare("SELECT sqlite_version()").pluck().get()},
      flags:{lexical:process.env.CODEPILOT_MEMORY_LEXICAL_V2==="1",semantic:["shadow","active"].includes(process.env.CODEPILOT_MEMORY_SEMANTIC??"")?process.env.CODEPILOT_MEMORY_SEMANTIC:"disabled",freshness:process.env.CODEPILOT_MEMORY_FRESHNESS_V2==="1",context:process.env.CODEPILOT_MEMORY_CONTEXT_V2==="1",relations:process.env.CODEPILOT_MEMORY_RELATIONS_V2!=="0"}};
  }catch(error){return {available:false,ready:false,reason:error instanceof Error&&error.message==="MEMORY_DATABASE_PATH_UNSAFE"?error.message:errorClass(error)};}
  finally{db?.close();}
}
export async function fileDigest(path:string){const hash=createHash("sha256");for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest("hex");}
async function privateDirectory(path:string){
  await mkdir(path,{recursive:true,mode:0o700});
  const info=await lstat(path);
  if(!info.isDirectory()||info.isSymbolicLink())throw Error("MEMORY_BACKUP_PATH_UNSAFE");
  if(process.platform!=="win32")await chmod(path,0o700);
}
async function checkedSnapshot(source:string,target:string){
  let src:Database.Database|undefined;
  let reserved=false;
  try{
    const si=await lstat(source);
    if(!si.isFile()||si.isSymbolicLink())throw Error("MEMORY_BACKUP_PATH_UNSAFE");
    const free=await statfs(dirname(target),{bigint:true});
    let wal=0n;try{wal=BigInt((await stat(source+"-wal")).size);}catch(error){if((error as {code?:string}).code!=="ENOENT")throw error;}
    if(free.bavail*free.bsize < 2n*(BigInt(si.size)+wal)+16n*1024n*1024n)throw Error("MEMORY_BACKUP_INSUFFICIENT_SPACE");
    src=new Database(source,{readonly:true,fileMustExist:true,timeout:5000});
    const before=src.transaction(()=>inspectDatabase(src!))();
    if(!before.structural_ok)throw Error("MEMORY_DATABASE_INTEGRITY_CHECK_FAILED");
    const handle=await open(target,"wx",0o600);reserved=true;await handle.close();
    await src.backup(target);
    if(process.platform!=="win32")await chmod(target,0o600);
    const copied=new Database(target,{readonly:true,fileMustExist:true,timeout:5000});
    let inspection;
    try{inspection=copied.transaction(()=>inspectDatabase(copied))();}finally{copied.close();}
    if(!inspection.structural_ok)throw Error("MEMORY_BACKUP_INTEGRITY_CHECK_FAILED");
    return {sha256:await fileDigest(target),bytes:(await stat(target)).size,inspection};
  }catch(error){if(reserved)await rm(target,{force:true});throw error;}finally{src?.close();}
}
export async function createCheckedBackup(){
  const directory=resolve(getDataDirectory(),"backups");
  await privateDirectory(directory);
  const source=resolve(getDataDirectory(),"memory.sqlite3");
  const target=join(directory,"memory-"+new Date().toISOString().replace(/[:.]/g,"-")+"-"+randomUUID()+".sqlite3");
  const report=await checkedSnapshot(source,target);
  return {backup_file:target,source_file:source,created_at:new Date().toISOString(),...report};
}
export async function stageRecovery(backupName:string,expectedSha:string){
  if(basename(backupName)!==backupName||!/^memory-[a-zA-Z0-9.-]+\.sqlite3$/.test(backupName)||!(/^[a-f0-9]{64}$/.test(expectedSha)))throw Error("MEMORY_RECOVERY_INPUT_INVALID");
  const backups=resolve(getDataDirectory(),"backups");
  const dirInfo=await lstat(backups);if(!dirInfo.isDirectory()||dirInfo.isSymbolicLink())throw Error("MEMORY_BACKUP_PATH_UNSAFE");
  const source=join(backups,backupName);
  const info=await lstat(source);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||await fileDigest(source)!==expectedSha)throw Error("MEMORY_RECOVERY_CHECKSUM_MISMATCH");
  for(const suffix of ["-wal","-journal"]){
    try{const side=await lstat(source+suffix);if(!side.isFile()||side.isSymbolicLink()||side.size!==0)throw Error("MEMORY_RECOVERY_SNAPSHOT_NOT_STANDALONE");}
    catch(error){if((error as {code?:string}).code!=="ENOENT")throw error;}
  }
  // Recovery is deliberately stage-only. Never replace the active DB, WAL or SHM.
  const directory=resolve(getDataDirectory(),"recovery");
  await privateDirectory(directory);
  const target=join(directory,"staged-"+randomUUID()+".sqlite3");
  const report=await checkedSnapshot(source,target);
  if(await fileDigest(source)!==expectedSha){await rm(target,{force:true});throw Error("MEMORY_RECOVERY_CHECKSUM_MISMATCH");}
  return {staged_file:target,source_backup:backupName,source_sha256:expectedSha,active_database_unchanged:true,...report};
}
