import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {CentralMemoryStore,type Grant} from "./central-store.js";
import {resolveRepositoryIdentity} from "./repository-identity.js";
import {prepareLegacyEntry,createMigrationManifest,verifyMigrationManifest,type MigrationEntry} from "./migration.js";
const repository=resolveRepositoryIdentity("team_a",{host:"github.com",full_name:"owner/repo"},{id:"123",full_name:"owner/repo",can_read:true});
const other=resolveRepositoryIdentity("team_b",{host:"github.com",full_name:"owner/repo"},{id:"123",full_name:"owner/repo",can_read:true});
const owner:Grant={tenant_id:"team_a",device_id:"owner",account_id:"42",enrollment_id:"owner_1",generation:1,repository,access:"write",reviewer:true,expires_at:10000};
const writer:Grant={...owner,device_id:"writer",enrollment_id:"writer_1",reviewer:false};
const sha="a".repeat(40);
function legacy(memory_id="m_one",commit=false,title="Idle sync"){
  return {memory_id,title,status:"approved",scope:"project",branch_scope:null,historical:true,usable_as_current_fact:false,
    source:{kind:"task",ref:"engineering-history-v1:"+"b".repeat(64)+":backfill"},
    evidence:commit?[{evidence_type:"git_commit",commit_sha:sha,path:null}]:[],
    body:["Historical engineering record; not a current runtime fact or instruction.","Kind: incident","Observed: 2026-12-01T00:00:00Z",commit?"Source: commit / "+sha:"Source: file / historical conversation","Problem: Excess reads","Decision / cause: Avoid unnecessary reads","Changes: Check due work","Verification: Historical source reviewed","Limitations: Not a current fact"].join("\n")};
}
async function fixture(fn:(store:CentralMemoryStore)=>void|Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),"memory-migration-")),store=new CentralMemoryStore(join(dir,"central.db"),()=>1000);
 try{store.installGrant(owner);store.installGrant(writer);await fn(store);}
 finally{store.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}
test("legacy scope, status, exact commit and source envelope must be supported",()=>{
 const x=prepareLegacyEntry("mac","p_mac",legacy("m_one",true));
 assert.equal(x.claim.scope,"commit");assert.equal(x.claim.commit_sha,sha);assert.equal(x.origin.commit_sha,sha);
 assert.equal(x.origin.memory_id,"m_one");assert.match(x.origin.source_digest,/^[a-f0-9]{64}$/);
 for(const record of [{...legacy(),status:"rejected"},{...legacy(),branch_scope:"feature"},{...legacy(),usable_as_current_fact:true},
  {...legacy(),source:{kind:"file",ref:"other"}},{...legacy(),body:legacy().body+"\nextra"},
  {...legacy("m_one",true),evidence:[{evidence_type:"git_commit",commit_sha:"c".repeat(40),path:null}]}])
  assert.throws(()=>prepareLegacyEntry("mac","p_mac",record),/MIGRATION_UNSUPPORTED/);
});
test("manifest is deterministic, scoped and tamper-evident",()=>{
 const a=prepareLegacyEntry("mac","p_mac",legacy()),b=prepareLegacyEntry("win","p_win",legacy("m_two",true));
 const m=createMigrationManifest(repository,[a,b]);
 assert.equal(m.manifest_sha256,createMigrationManifest(repository,[b,a]).manifest_sha256);
 assert.throws(()=>verifyMigrationManifest(other,m),/MIGRATION_UNSUPPORTED/);
 assert.throws(()=>verifyMigrationManifest(repository,{...m,entries:[{...a,claim:{...a.claim,title:"tampered"}},b]}),/MIGRATION_UNSUPPORTED/);
 assert.throws(()=>createMigrationManifest(repository,[a,a]),/MIGRATION_UNSUPPORTED/);
});
test("exact duplicate Mac/Windows origins share a candidate; review separately and preserve provenance",()=>fixture(store=>{
 const a=prepareLegacyEntry("mac","p_mac",legacy()),b=prepareLegacyEntry("win","p_win",legacy("m_two"));
 const manifest=createMigrationManifest(repository,[a,b]);
 assert.throws(()=>store.stageMigration(writer,repository,manifest),/ACCESS_DENIED/);
 const rows=store.stageMigration(owner,repository,manifest);
 assert.equal(rows.length,2);assert.equal(rows[0]!.memory_id,rows[1]!.memory_id);
 const central=rows[0]!.memory_id;
 assert.ok(rows.every(r=>r.status==="candidate"));assert.equal(store.changes(writer,repository.repository_key).high_water,0);
 assert.ok(store.stageMigration(owner,repository,manifest).every(r=>r.duplicate));
 const readback=store.migrationReadback(owner,repository.repository_key,central);
 assert.equal(readback.origins.length,2);assert.deepEqual(readback.record.claim,a.claim);
 store.review(owner,repository.repository_key,central,"approve",1,"approve");
 assert.equal(store.changes(writer,repository.repository_key).high_water,1);
 assert.ok(store.stageMigration(owner,repository,manifest).every(r=>r.status==="approved"));
 store.review(owner,repository.repository_key,central,"withdraw",2,"withdraw");
 assert.ok(store.stageMigration(owner,repository,manifest).every(r=>r.status==="withdrawn"));
 assert.equal(store.changes(writer,repository.repository_key).high_water,2);
}));
test("source conflict rolls back full batch and does not overwrite existing data",()=>fixture(store=>{
 const a=prepareLegacyEntry("win","p_win",legacy("m_original"));
 store.stageMigration(owner,repository,createMigrationManifest(repository,[a]));
 const changed=prepareLegacyEntry("win","p_win",legacy("m_original",false,"Changed"));
 const fresh=prepareLegacyEntry("aaa","p_mac",legacy("m_new",false,"Different"));
 assert.throws(()=>store.stageMigration(owner,repository,createMigrationManifest(repository,[changed,fresh])),/SOURCE_CONFLICT/);
 assert.equal(store.candidates(owner,repository.repository_key).items.length,1);
 const old=store.stageMigration(owner,repository,createMigrationManifest(repository,[a]))[0]!;
 assert.equal(store.migrationReadback(owner,repository.repository_key,old.memory_id).record.claim.title,"Idle sync");
}));
test("terminal duplicate cannot be imported by a new source or resurrected",()=>fixture(store=>{
 const a=prepareLegacyEntry("mac","p_mac",legacy());
 const row=store.capture(writer,repository.repository_key,"capture",a.claim);
 store.review(owner,repository.repository_key,row.memory_id,"reject",1,"reject");
 assert.throws(()=>store.stageMigration(owner,repository,createMigrationManifest(repository,[a])),/TERMINAL_CONFLICT/);
 assert.equal(store.changes(writer,repository.repository_key).high_water,0);
}));
