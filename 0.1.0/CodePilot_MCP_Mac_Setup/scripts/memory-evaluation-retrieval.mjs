import { mkdtemp,realpath,rm,stat } from "node:fs/promises";
import { tmpdir,platform } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { openDatabase,getDatabasePath } from "../dist/memory/tasks.js";
import { searchLegacy,searchLexical } from "../dist/memory/retrieval/search.js";
import { routeAdaptive } from "../dist/memory/retrieval/adaptive.js";
import { syncLexicalIndex,lexicalIndexStatus } from "../dist/memory/retrieval/lexical-index.js";
import { replaceProjectAliases } from "../dist/memory/retrieval/aliases.js";
import { memoryVisibility } from "../dist/memory/retrieval/policy.js";
import { evaluationCorpus } from "./memory-evaluation-corpus.mjs";
import { grouped,percentile } from "./memory-evaluation-metrics.mjs";
const size=Number(process.argv[2]??1000),seed=Number(process.argv[3]??73425);
if(![100,1000,10000].includes(size)||!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff)throw Error("INVALID_FIXTURE_PARAMETERS");
const fixture=evaluationCorpus(size,seed),scratch=await realpath(await mkdtemp(join(tmpdir(),"codepilot-eval-")));
process.env.CODEPILOT_DATA_DIR=join(scratch,"data");
delete process.env.CODEPILOT_MEMORY_SEMANTIC;
process.env.CODEPILOT_MEMORY_FRESHNESS_V2="1";
const scope=memoryVisibility("fixture",{branch:"main",head:null},false,true);
let db;
try{
 if(getDatabasePath()!==join(scratch,"data","memory.sqlite3"))throw Error("BENCHMARK_ISOLATION");
 const begin=performance.now();db=openDatabase();
 const insert=db.prepare("INSERT INTO memories(id,project_id,title,body,category,status,confidence,sensitivity,source_kind,source_ref,scope,branch_scope,created_at,updated_at) VALUES(?,?,?,?,'decision',?,1,'internal','user','synthetic',?,?,datetime('now'),datetime('now'))");
 const legacy=db.prepare("INSERT INTO memories_fts(memory_id,project_id,title,body) VALUES(?,?,?,?)");
 db.transaction(()=>{for(const r of fixture.corpus){insert.run(r.id,r.project,r.title,r.body,r.status??"approved",r.scope??"project",r.branch??null);legacy.run(r.id,r.project,r.title,r.body);}})();
 replaceProjectAliases(db,"fixture",fixture.aliases,"synthetic evaluation");
 for(const project of ["fixture","foreign"])while(!syncLexicalIndex(db,project,512).ready){}
 const index_ms=performance.now()-begin,integrity=["fixture","foreign"].every(p=>lexicalIndexStatus(db,p).ready),fk=db.pragma("foreign_key_check").length,sqlite=db.prepare("SELECT sqlite_version()").pluck().get();
 db.pragma("wal_checkpoint(TRUNCATE)");db.close();db=undefined;
 const hidden=new Set(fixture.corpus.filter(r=>r.project!=="fixture"||r.scope==="branch"||r.status&&r.status!=="approved").map(r=>r.id));
 const modes={};
 for(const mode of ["legacy","lexical","adaptive","adaptive_expanded"]){
  const cases=[],warm=[],cold=[];let semantic_invocations=0,violations=0;
  const search=async q=>{
   if(mode==="legacy")return searchLegacy(db,scope,q.text,5).map(x=>x.id);
   if(mode==="lexical")return searchLexical(db,scope,q.text,5).map(x=>x.id);
   const result=await routeAdaptive(db,scope,q.text,5,"auto",mode==="adaptive_expanded"?q.expansions:[]);
   semantic_invocations+=Number(result.diagnostics.semantic_invoked);
   return result.hits.map(x=>x.id);
  };
  for(let round=0;round<3;round++){
   if(round>0)db=new Database(getDatabasePath(),{readonly:true,fileMustExist:true});
   for(const q of fixture.queries){
    const t=performance.now();
    if(round===0)db=new Database(getDatabasePath(),{readonly:true,fileMustExist:true});
    const retrieved=await search(q);
    if(round===0){db.close();db=undefined;}
    (round===0?cold:warm).push(performance.now()-t);
    violations+=retrieved.filter(id=>hidden.has(id)).length;
    if(round===0)cases.push({id:q.id,group:q.group,split:q.split,category:q.category,exact:q.exact,relevant:q.relevant,retrieved});
   }
   db?.close();db=undefined;
  }
  modes[mode]={metrics:grouped(cases),latency:{layer:"SQLite retrieval/router; no MCP transport",cold_samples:cold.length,cold_p50:percentile(cold,.5),cold_p95:percentile(cold,.95),warm_samples:warm.length,warm_p50:percentile(warm,.5),warm_p95:percentile(warm,.95),warm_p99:percentile(warm,.99)},semantic_invocations,violations,cases};
 }
 console.log(JSON.stringify({dataset:"synthetic-authored-v1",size,seed,corpus_sha256:createHash("sha256").update(JSON.stringify(fixture)).digest("hex"),queries:fixture.queries.length,split:{tuning:70,held_out:30,security:5},index_ms,sqlite,sqlite_bytes:(await stat(getDatabasePath())).size,peak_rss_kib:process.resourceUsage().maxRSS,integrity,fk,modes},null,2));
}finally{db?.close();await rm(scratch,{recursive:true,force:true});}
