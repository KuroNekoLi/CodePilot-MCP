// Isolated rehearsal only: no production endpoints or credentials, no live grants.
import assert from "node:assert/strict";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
const out=resolve(process.argv[2]);
const {resolveRepositoryIdentity}=await import(pathToFileURL(join(out,"memory/shared/repository-identity.js")).href);
const {prepareLegacyEntry,createMigrationManifest,digest}=await import(pathToFileURL(join(out,"memory/shared/migration.js")).href);
const {CentralMemoryStore}=await import(pathToFileURL(join(out,"memory/shared/central-store.js")).href);
const input=JSON.parse(readFileSync(0,"utf8"));
const repository=resolveRepositoryIdentity("rehearsal_only",{host:"github.com",full_name:input.full_name},{id:input.repository_id,full_name:input.full_name,can_read:true});
const entries=[],held=[];
for(const record of input.records){
  try{entries.push(prepareLegacyEntry("windows",input.project_id,record));}
  catch(e){held.push({memory_id:record.memory_id,reason:e.message});}
}
const dir=mkdtempSync(join(tmpdir(),"migration-rehearsal-"));
let store;
try{
  store=new CentralMemoryStore(join(dir,"central.db"),()=>1000);
  const principal={tenant_id:"rehearsal_only",device_id:"rehearsal",account_id:"1",enrollment_id:"rehearsal_grant",generation:1,repository,access:"write",reviewer:true,expires_at:10000};
  store.installGrant(principal);
  const manifest=createMigrationManifest(repository,entries);
  const rows=store.stageMigration(principal,repository,manifest);
  const replay=store.stageMigration(principal,repository,manifest);
  const receipt=[];
  for(const row of rows){
    const entry=entries.find(e=>e.origin.memory_id===row.legacy_memory_id);
    const read=store.migrationReadback(principal,repository.repository_key,row.memory_id);
    assert.deepEqual(read.record.claim,entry.claim);
    assert.ok(read.origins.some(o=>JSON.stringify(o.origin)===JSON.stringify(entry.origin)));
    assert.equal(read.record.status,"candidate");
    assert.equal(read.record.usable_as_current_fact,false);
    receipt.push({legacy_memory_id:row.legacy_memory_id,source_digest:entry.origin.source_digest,claim_digest:digest(entry.claim),commit_sha:entry.origin.commit_sha??null});
  }
  assert.ok(replay.every(r=>r.duplicate));
  assert.equal(store.changes(principal,repository.repository_key).high_water,0);
  console.log(JSON.stringify({mode:"isolated_rehearsal",repository_id:input.repository_id,repository:input.full_name,source_count:input.records.length,prepared:entries.length,held,staged:rows.length,unique_candidates:new Set(rows.map(r=>r.memory_id)).size,replay_duplicates:replay.filter(r=>r.duplicate).length,readback_verified:receipt.length,git_evidence:receipt.filter(r=>r.commit_sha).length,visible_events:0,manifest_sha256:manifest.manifest_sha256,receipts:receipt}));
}finally{store?.close();rmSync(dir,{recursive:true,force:true});}
