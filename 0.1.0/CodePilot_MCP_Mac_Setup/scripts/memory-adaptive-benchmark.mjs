import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeAdaptive, semanticAttempt } from "../dist/memory/retrieval/adaptive.js";
import { memoryVisibility } from "../dist/memory/retrieval/policy.js";
import { syncLexicalIndex } from "../dist/memory/retrieval/lexical-index.js";
import { backfillEmbeddings } from "../dist/memory/embedding/store.js";
import { openDatabase } from "../dist/memory/tasks.js";
const dir=await mkdtemp(join(tmpdir(),"codepilot-adaptive-bench-"));
process.env.CODEPILOT_DATA_DIR=join(dir,"data");
process.env.CODEPILOT_MEMORY_SEMANTIC="active";
process.env.CODEPILOT_MEMORY_FRESHNESS_V2="1";
const scope=memoryVisibility("fixture",{branch:"main",head:null},false,true);
const other=memoryVisibility("foreign",{branch:"main",head:null},false,true);
const provider={id:"test/adaptive-fixture",modelRevision:"1",dimension:3,normalizeVersion:1,
  health:async()=>({ready:true}),embedDocuments:async texts=>texts.map(t=>t.startsWith("Host")?[1,0,0]:t.startsWith("Authorization")?[0,1,0]:[0,0,1]),
  embedQuery:async()=>[1,0,0]};
let db;
try {
  db=openDatabase();
  const add=db.prepare("INSERT INTO memories(id,project_id,title,body,category,status,confidence,sensitivity,source_kind,source_ref,scope,created_at,updated_at) VALUES(?,?,?,?,'decision','approved',1,'internal','user','fixture','project',datetime('now'),datetime('now'))");
  add.run("m1","fixture","Host Execution Idempotency","Deduplicate settlement retries.");
  add.run("m2","fixture","Authorization Matrix","Approval rules.");
  add.run("m3","fixture","LEDGER_API_002","Synthetic endpoint.");
  add.run("foreign","foreign","Host Execution Idempotency","Foreign record.");
  syncLexicalIndex(db,scope.projectId);
  await backfillEmbeddings(db,scope,provider);
  await backfillEmbeddings(db,other,provider);
  const cases=[{q:"LEDGER_API_002",expected:"m3",semantic:false},{q:"Authorization Matrix",expected:"m2",semantic:false},{q:"如何避免交易重複執行？",expected:"m1",semantic:true}];
  const samples=[], outcomes=[];
  for(let round=0;round<30;round++) for(const c of cases){
    const t=performance.now();
    const result=await routeAdaptive(db,scope,c.q,5,"auto",[],(db,scope,q,hits,limit)=>semanticAttempt(db,scope,q,hits,limit,async()=>provider));
    samples.push({ms:performance.now()-t,semantic:result.diagnostics.semantic_invoked});
    if((c.semantic?result.candidates?.[0]?.id:result.hits[0]?.id)!==c.expected||result.diagnostics.semantic_invoked!==c.semantic||[...result.hits,...(result.candidates??[])].some(h=>h.id==="foreign")||(c.semantic&&(!result.diagnostics.relevance_review_required||result.hits.length!==0)))throw Error("ADAPTIVE_FIXTURE_FAILED");
    if(round===0)outcomes.push({query:c.q,expected:c.expected,result:result.hits.map(h=>h.id),candidates:result.candidates??[],diagnostics:result.diagnostics});
  }
  delete process.env.CODEPILOT_MEMORY_SEMANTIC;
  const expanded=await routeAdaptive(db,scope,"如何避免交易重複執行？",5,"auto",["Host Execution Idempotency"]);
  if(expanded.hits[0]?.id!=="m1"||expanded.diagnostics.semantic_invoked)throw Error("ADAPTIVE_EXPANSION_FAILED");
  const p95=arr=>arr.sort((a,b)=>a-b)[Math.ceil(arr.length*.95)-1];
  console.log(JSON.stringify({mode:"synthetic_router_contract_not_real_model",samples:samples.length,semantic_pipeline_calls:samples.filter(s=>s.semantic).length,fast_path_calls:samples.filter(s=>!s.semantic).length,fast_path_p95_ms:p95(samples.filter(s=>!s.semantic).map(s=>s.ms)),semantic_fixture_p95_ms:p95(samples.filter(s=>s.semantic).map(s=>s.ms)),foreign_hits:0,outcomes,expanded_without_model:expanded,quality_metrics:null},null,2));
} finally { db?.close(); await rm(dir,{recursive:true,force:true}); }
