import assert from "node:assert/strict";
import { mkdtemp,mkdir,rm,stat,writeFile,symlink,chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,basename,resolve } from "node:path";
import { execFileSync,spawn } from "node:child_process";
import { test } from "node:test";
import Database from "better-sqlite3";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { OpenAIExtensions } from "@openai/mcp-extensions/server";
import { approveProjectRegistration,requestProjectRegistration } from "../workspace/registry.js";
import { centralTrust } from "../trust/manager.js";
import { requestChatApproval } from "../approvals.js";
import { proposeMemory,reviewMemory,memoryReviewDigest,exportMemories,getMemory,queryMemories,backupMemoryDatabase } from "./decisions.js";
import { openDatabase,getDatabasePath } from "./tasks.js";
import { memoryHealth,stageRecovery,fileDigest } from "./safety.js";
import { syncLexicalIndex } from "./retrieval/lexical-index.js";
import { repairLegacyIndex, backfillLexicalIndex } from "./retrieval/maintenance.js";
import { applyMigration } from "./migrations/runner.js";

async function fixture(run:(root:string,project:string,dir:string)=>Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),"codepilot-security-")),root=join(dir,"repo");
 const keys=["CODEPILOT_DATA_DIR","CODEPILOT_MEMORY_FRESHNESS_V2","CODEPILOT_MEMORY_LEXICAL_V2"];
 const old=keys.map(k=>process.env[k]);process.env.CODEPILOT_DATA_DIR=join(dir,"data");process.env.CODEPILOT_MEMORY_FRESHNESS_V2="0";process.env.CODEPILOT_MEMORY_LEXICAL_V2="1";
 try{
   await mkdir(root);execFileSync("git",["-C",root,"init","-q","-b","main"]);
   await writeFile(join(root,"fixture.txt"),"synthetic");
   execFileSync("git",["-C",root,"add","."]);execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"]);
   const project=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
   await run(root,project.project_id,dir);
 }finally{keys.forEach((k,i)=>{const v=old[i];if(v===undefined)delete process.env[k];else process.env[k]=v;});await rm(dir,{recursive:true,force:true});}
}
function propose(project_id:string,title:string,options:Partial<Parameters<typeof proposeMemory>[0]>={}){
 return proposeMemory({project_id,title,body:"Synthetic memory",category:"decision",source_kind:"user",source_ref:"synthetic",scope:"project",sensitivity:"internal",confidence:1,...options});
}
async function saved(...args:Parameters<typeof propose>){const r=await propose(...args);await reviewMemory(r.memory_id,"approve");return r.memory_id;}
test("Full Trust supports scoped automatic review; snapshot and read-only protections remain",async t=>fixture(async(root,p)=>{
 const mock=t.mock.method(centralTrust,"isFull",()=>true);
 const context={} as ServerContext;
 const extensions={elicitInputLegacy:async()=>({action:"decline"})} as unknown as OpenAIExtensions;
 const base={project_id:p,key:"fixture",requestState:"fixture",message:"Synthetic review"};
 assert.equal((await requestChatApproval(context,extensions,base)).kind,"approved");
 assert.notEqual((await requestChatApproval(context,extensions,{...base,require_human:true})).kind,"approved");
 mock.mock.restore();
 const entry=await propose(p,"Review candidate");
 const snapshot=await memoryReviewDigest(entry.memory_id,p);
 const db=openDatabase();try{db.prepare("UPDATE memories SET title='Changed candidate' WHERE id=?").run(entry.memory_id);}finally{db.close();}
 await assert.rejects(reviewMemory(entry.memory_id,"approve","fixture",{projectId:p,snapshot}),/MEMORY_REVIEW_CHANGED/);
 await assert.rejects(reviewMemory(entry.memory_id,"approve","fixture",{projectId:"foreign",snapshot}),/MEMORY_NOT_FOUND/);
 await approveProjectRegistration((await requestProjectRegistration(root)).request_id,"read_only");
 await assert.rejects(propose(p,"Read only"),/PROJECT_READ_ONLY/);
 await assert.rejects(reviewMemory(entry.memory_id,"approve"),/PROJECT_READ_ONLY/);
 await assert.rejects(backfillLexicalIndex(p,true),/PROJECT_READ_ONLY/);
}));
test("public export excludes internal, branch, candidates and evidence; disabled freshness never claims verified",async()=>fixture(async(root,p)=>{
 const internal=await saved(p,"Internal memory");
 const pub=await saved(p,"Public memory",{sensitivity:"public",evidence:[{path:"fixture.txt"}]});
 const branch=await saved(p,"Branch memory",{sensitivity:"public",scope:"branch"});
 await propose(p,"Public candidate",{sensitivity:"public"});
 const output=await exportMemories(p,"public");
 assert.deepEqual(output.memories.map(x=>x.memory_id),[pub]);
 assert.deepEqual(output.memories[0]?.evidence,[]);
 assert.equal(output.memories[0]?.source.ref,"[WITHHELD]");
 assert.ok((await exportMemories(p)).memories.some(x=>x.memory_id===internal));
 execFileSync("git",["-C",root,"checkout","-qb","other"]);
 assert.ok(!(await exportMemories(p)).memories.some(x=>x.memory_id===branch));
 const row=await getMemory(p,pub);
 assert.equal(row.verification_status,"unknown");assert.equal(row.usable_as_current_fact,false);
 const legacy=await queryMemories(p,"Public memory",5,{mode:"legacy"});
 assert.equal(legacy.memories[0]?.usable_as_current_fact,false);
 const sensitive=["password","fixture-value"].join("=");
 await assert.rejects(queryMemories(p,sensitive),/MEMORY_SENSITIVE_CONTENT_REJECTED/);
}));
test("health detects inconsistent derived rows; checked WAL backup and stage recovery preserve records without replacing active DB",async()=>fixture(async(_root,p)=>{
 const id=await saved(p,"Recovery baseline");
 let db=openDatabase();
 try{syncLexicalIndex(db,p);assert.deepEqual(db.pragma("foreign_key_check"),[]);assert.equal(db.pragma("journal_mode",{simple:true}),"wal");}
 finally{db.close();}
 const health=await memoryHealth();
 assert.equal(health.ready,true,JSON.stringify(health));
 const backup=await backupMemoryDatabase();
 assert.equal(backup.inspection.structural_ok,true);assert.equal(backup.inspection.counts.memories,1);
 assert.equal(await fileDigest(backup.backup_file),backup.sha256);
 if(process.platform!=="win32"){
   assert.equal((await stat(getDatabasePath())).mode&0o077,0);
   assert.equal((await stat(backup.backup_file)).mode&0o077,0);
 }
 const later=await saved(p,"Newer record after backup");
 await assert.rejects(stageRecovery(basename(backup.backup_file),"0".repeat(64)),/CHECKSUM_MISMATCH/);
 const staged=await stageRecovery(basename(backup.backup_file),backup.sha256);
 assert.equal(staged.active_database_unchanged,true);
 const restored=new Database(staged.staged_file,{readonly:true,fileMustExist:true});
 try{
   assert.equal(restored.prepare("SELECT status FROM memories WHERE id=?").pluck().get(id),"approved");
   assert.equal(restored.prepare("SELECT status FROM memories WHERE id=?").pluck().get(later),undefined);
   assert.deepEqual(restored.pragma("foreign_key_check"),[]);
 }finally{restored.close();}
 assert.equal((await getMemory(p,later)).status,"approved");
 db=openDatabase();try{
   db.prepare("DELETE FROM memories_fts WHERE memory_id=?").run(id);
 }finally{db.close();}
 const unhealthy=await memoryHealth();
 assert.equal(unhealthy.ready,false);
 assert.equal("checks" in unhealthy?unhealthy.checks?.legacy_missing:undefined,1);
 const preview=await repairLegacyIndex(p);
 assert.equal(preview.dry_run,true);assert.equal(preview.before.missing,1);
 assert.equal((await repairLegacyIndex(p)).before.missing,1);
 const repaired=await repairLegacyIndex(p,true);
 assert.equal(repaired.after?.missing,0);
 db=openDatabase();try{syncLexicalIndex(db,p);}finally{db.close();}
 assert.equal((await memoryHealth()).ready,true);
}));
test("newer schema, failed migration transaction and unsafe DB paths fail closed",async()=>fixture(async(_root,p,dir)=>{
 let db=openDatabase();
 try{
   assert.throws(()=>applyMigration(db,{version:999,apply:db=>{db.exec("CREATE TABLE crash_fixture(id INTEGER)");throw Error("synthetic crash");}}),/synthetic crash/);
   assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='crash_fixture'").get(),undefined);
   assert.equal(db.prepare("SELECT version FROM schema_migrations WHERE version=999").get(),undefined);
   db.prepare("INSERT INTO schema_migrations VALUES(999,datetime('now'))").run();
 }finally{db.close();}
 assert.throws(()=>openDatabase(),/MEMORY_DATABASE_NEWER_SCHEMA/);
 assert.equal((await memoryHealth()).ready,false);
 db=new Database(getDatabasePath());try{db.prepare("DELETE FROM schema_migrations WHERE version=999").run();}finally{db.close();}
 if(process.platform!=="win32"){
   const bad=join(dir,"linked-data");await mkdir(bad);await symlink(getDatabasePath(),join(bad,"memory.sqlite3"));
   const old=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=bad;
   try{assert.throws(()=>openDatabase(),/MEMORY_DATABASE_PATH_UNSAFE/);}
   finally{if(old===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=old;}
 }
}));
