import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
import {approveProjectRegistration,requestProjectRegistration} from "../dist/workspace/registry.js";
import {openDatabase,getDatabasePath} from "../dist/memory/tasks.js";
import {captureEvidence} from "../dist/memory/evidence/validators.js";
import {memoryCodeLinks} from "../dist/memory/code-intelligence.js";
import {percentile} from "./memory-evaluation-metrics.mjs";
const dir=await mkdtemp(join(tmpdir(),"wp10-code-benchmark-"));
process.env.CODEPILOT_DATA_DIR=join(dir,"data");
let db;
try{
 const root=join(dir,"repo");await mkdir(root);await writeFile(join(root,"target.ts"),"function approve() {}\n");await writeFile(join(root,"other.ts"),"function other() {}\n");
 execFileSync("git",["-C",root,"init","-q","-b","main"]);execFileSync("git",["-C",root,"add","."]);execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"]);
 const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
 const target=await captureEvidence({path:"target.ts",line_start:1,line_end:1,code_locator:{provider:"manual",symbol:"Approval/approve",kind:"symbol"}},p.project_id,p.canonical_root);
 const noise=await captureEvidence({path:"other.ts"},p.project_id,p.canonical_root);
 assert.ok(getDatabasePath().startsWith(dir+"/"));
 db=openDatabase();
 const add=db.prepare("INSERT INTO memories(id,project_id,title,body,category,status,confidence,sensitivity,source_kind,source_ref,scope,branch_scope,created_at,updated_at) VALUES(?,?,?,'Synthetic body','api_fact',?,1,'internal','file','fixture',?,?,datetime('now'),datetime('now'))");
 const ev=db.prepare("INSERT INTO memory_evidence(id,memory_id,path,line_start,line_end,commit_sha,file_hash,evidence_json,evidence_type,locator_json,fingerprint_algorithm,fingerprint,observed_at,expires_at,verification_method,schema_version) VALUES(@id,@memory_id,@path,@line_start,@line_end,@commit_sha,@file_hash,@evidence_json,@evidence_type,@locator_json,@fingerprint_algorithm,@fingerprint,@observed_at,@expires_at,@verification_method,@schema_version)");
 const out=[];
 for(const size of [1000,10000]){
  const count=Number(db.prepare("SELECT count(*) FROM memories").pluck().get());
  db.transaction(()=>{for(let i=count;i<size;i++){
   const id="m-"+String(i).padStart(5,"0"),matching=i<10,foreign=i===10,pending=i===11,branch=i===12;
   add.run(id,foreign?"foreign":p.project_id,"Fixture "+i,pending?"candidate":"approved",branch?"branch":"project",branch?"other":null);
   ev.run({id:"e-"+id,memory_id:id,...(matching||foreign||pending||branch?target:noise)});
  }})();
  const before=Number(db.prepare("SELECT count(*) FROM memory_evidence").pluck().get());
  const timings=[],symbolTimings=[];
  for(let i=0;i<15;i++)for(const [query,arr] of [[{paths:["target.ts"]},timings],[{symbol:"Approval/approve"},symbolTimings]]){
   const start=performance.now();const r=await memoryCodeLinks({project_id:p.project_id,...query});arr.push(performance.now()-start);
   assert.deepEqual(r.links.map(x=>x.memory_id),Array.from({length:10},(_,i)=>"m-"+String(i).padStart(5,"0")));
   assert.ok(r.links.every(x=>x.source_anchor.result==="unchanged"&&!x.usable_as_current_fact&&!x.code_locator_verified));
  }
  assert.equal(Number(db.prepare("SELECT count(*) FROM memory_evidence").pluck().get()),before);
  out.push({memories:size,queries:30,expected_links_per_query:10,recall:1,precision:1,visibility_violations:0,unverified_graph_as_fact:0,path_p95_ms:percentile(timings,.95),symbol_p95_ms:percentile(symbolTimings,.95),source_evidence_rows:before});
 }
 console.log(JSON.stringify({mode:"synthetic_direct_source_anchor_benchmark",scales:out,includes:"local project validation, sqlite lookup, file hash recheck, snapshot recheck",excludes:"standalone provider, remote Tunnel, transitive graph latency"},null,2));
}finally{db?.close();await rm(dir,{recursive:true,force:true});}
