import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp,mkdir,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { approveProjectRegistration,requestProjectRegistration } from "../workspace/registry.js";
import { proposeMemory,reviewMemory } from "./decisions.js";
import { openDatabase } from "./tasks.js";
import { proposeRelation,relationReviewPreview,reviewRelation,type RelationType } from "./relationships/store.js";
import { memoryRelated,suggestRelations } from "./relationships/traverse.js";
import { syncSupersession } from "./migrations/relations.js";
import { syncLexicalIndex } from "./retrieval/lexical-index.js";
import { buildMemoryContext } from "./context/builder.js";
function git(root:string,...args:string[]){execFileSync("git",["-C",root,...args],{stdio:"ignore"});}
async function register(root:string){
  await mkdir(root);git(root,"init","-q","-b","main");
  await writeFile(join(root,"a.txt"),"original A");await writeFile(join(root,"b.txt"),"original B");
  git(root,"add",".");git(root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
  return (await approveProjectRegistration((await requestProjectRegistration(root)).request_id)).project_id;
}
async function fixture(run:(p:string,foreign:string,root:string)=>Promise<void>){
  const dir=await mkdtemp(join(tmpdir(),"codepilot-relations-test-"));
  const keys=["CODEPILOT_DATA_DIR","CODEPILOT_MEMORY_RELATIONS_V2","CODEPILOT_MEMORY_LEXICAL_V2","CODEPILOT_MEMORY_FRESHNESS_V2"];
  const prev=keys.map(k=>process.env[k]);
  process.env.CODEPILOT_DATA_DIR=join(dir,"data");process.env.CODEPILOT_MEMORY_RELATIONS_V2="1";
  process.env.CODEPILOT_MEMORY_LEXICAL_V2="1";process.env.CODEPILOT_MEMORY_FRESHNESS_V2="1";
  try{const root=join(dir,"root");await run(await register(root),await register(join(dir,"foreign")),root);}
  finally{keys.forEach((k,i)=>{const v=prev[i];if(v===undefined)delete process.env[k];else process.env[k]=v;});await rm(dir,{recursive:true,force:true});}
}
async function memory(p:string,title:string,options:Partial<Parameters<typeof proposeMemory>[0]>={}){
  const row=await proposeMemory({project_id:p,title,body:"Synthetic technical fact.",category:"api_fact",source_kind:"file",source_ref:"fixture source",confidence:1,sensitivity:"internal",scope:"project",evidence:[{path:"a.txt"}],...options});
  await reviewMemory(row.memory_id,"approve");return row.memory_id;
}
async function propose(p:string,a:string,b:string,type:RelationType,evidence_ids:string[]=[]){
  return proposeRelation({project_id:p,from_memory_id:a,to_memory_id:b,relation_type:type,source_kind:"user",source_ref:"fixture relation",evidence_ids});
}
async function approve(p:string,id:string){const preview=await relationReviewPreview(p,id,"approve");return reviewRelation(p,id,"approve","fixture-human",preview.snapshot);}
test("relation lifecycle, FK isolation, symmetric uniqueness, concurrent review and supersession backfill",async()=>fixture(async(p,foreign,root)=>{
  const a=await memory(p,"LEDGER_A"),b=await memory(p,"LEDGER_B"),f=await memory(foreign,"Foreign"),branch=await memory(p,"Branch",{scope:"branch"});
  await assert.rejects(propose(p,a,f,"supports"),/NOT_FOUND/);
  await assert.rejects(propose(p,a,a,"supports"),/INVALID/);
  await assert.rejects(propose(p,a,b,"supersedes"),/INVALID/);
  await assert.rejects(propose(p,a,b,"supports",["unrecognized-evidence"]),/EVIDENCE_INVALID/);
  const r=await propose(p,a,b,"contradicts");
  assert.equal((await memoryRelated({project_id:p,memory_id:a})).edges.length,0);
  await assert.rejects(propose(p,b,a,"contradicts"),/DUPLICATE/);
  await assert.rejects(relationReviewPreview(foreign,r.relation_id,"approve"),/NOT_FOUND/);
  const pre=await relationReviewPreview(p,r.relation_id,"approve");
  const results=await Promise.allSettled([reviewRelation(p,r.relation_id,"approve","fixture",pre.snapshot),reviewRelation(p,r.relation_id,"approve","fixture",pre.snapshot)]);
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  const graph=await memoryRelated({project_id:p,memory_id:a,direction:"incoming"});
  assert.equal(graph.edges.length,1);assert.equal(graph.conflicts.length,1);assert.equal(graph.edges[0]?.usable_as_current_fact,false);
  const br=await propose(p,a,branch,"supports");await approve(p,br.relation_id);
  git(root,"checkout","-qb","other");
  assert.ok(!(await memoryRelated({project_id:p,memory_id:a,include_historical:true})).nodes.some(n=>n.memory_id===branch));
  const old=await memory(p,"OLD_KB"),next=await memory(p,"NEW_KB",{supersedes_id:old});
  const current=await memoryRelated({project_id:p,memory_id:next});
  assert.equal(current.edges.length,0);
  const historical=await memoryRelated({project_id:p,memory_id:next,include_historical:true});
  assert.equal(historical.edges[0]?.relation_type,"supersedes");assert.equal(historical.edges[0]?.historical,true);
  const db=openDatabase();
  try{
    syncSupersession(db,p);syncSupersession(db,p);
    assert.equal(db.prepare("SELECT count(*) FROM memory_relations WHERE relation_type='supersedes'").pluck().get(),1);
    assert.throws(()=>db.prepare("UPDATE memory_relations SET to_memory_id=? WHERE id=?").run(f,r.relation_id),/FOREIGN KEY|CHECK/);
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
  }finally{db.close();}
  const dep=await relationReviewPreview(p,r.relation_id,"deprecate");await reviewRelation(p,r.relation_id,"deprecate","fixture",dep.snapshot);
  assert.equal((await memoryRelated({project_id:p,memory_id:a})).edges.length,0);
  assert.ok((await memoryRelated({project_id:p,memory_id:a,include_historical:true})).edges.some(e=>e.relation_id===r.relation_id));
}));
test("bounded graph paths, change impact, conflict and context never turn relation into a fact",async()=>fixture(async(p,foreign,root)=>{
  const a=await memory(p,"KB_601 Source"),b=await memory(p,"KB_602 Dependent",{evidence:[{path:"b.txt"}]}),c=await memory(p,"KB_603 Downstream",{evidence:[{path:"b.txt"}]});
  const other=await memory(foreign,"KB_601 Source");
  let db=openDatabase();let evidence:string;
  try{evidence=db.prepare("SELECT id FROM memory_evidence WHERE memory_id=?").pluck().get(a) as string;}finally{db.close();}
  const r1=await propose(p,b,a,"depends_on",[evidence]);await approve(p,r1.relation_id);
  const r2=await propose(p,b,c,"affects");await approve(p,r2.relation_id);
  const cycle=await propose(p,c,a,"affects");await approve(p,cycle.relation_id);
  const rejected=await propose(p,a,c,"related_to");const preview=await relationReviewPreview(p,rejected.relation_id,"reject");await reviewRelation(p,rejected.relation_id,"reject","fixture",preview.snapshot);
  const graph=await memoryRelated({project_id:p,memory_id:a,depth:3});
  assert.equal(graph.nodes.length,3);assert.equal(graph.edges.length,3);
  assert.equal(graph.edges.find(e=>e.relation_id===r1.relation_id)?.verification_status,"reviewed_evidence_unchanged");
  assert.ok(graph.nodes.every(n=>n.memory_id!==other));assert.ok(graph.edges.every(e=>!e.usable_as_current_fact));
  const bounded=await memoryRelated({project_id:p,memory_id:a,depth:3,limit:1});
  assert.ok(bounded.truncated);assert.equal(bounded.edges.length,1);
  await assert.rejects(memoryRelated({project_id:p,memory_id:a,depth:4}),/INVALID/);
  const capsule=await buildMemoryContext({project_id:p,task_goal:"KB_601",include_related:true});
  assert.ok(capsule.sections.related.length>0);assert.ok(capsule.estimated_tokens<=4000);
  await writeFile(join(root,"a.txt"),"changed source");
  const impact=await memoryRelated({project_id:p,memory_id:a,depth:3},true);
  assert.equal(impact.impact_root_verification,"needs_review");
  assert.deepEqual(impact.suggestions.map(s=>s.memory_id).sort(),[b,c].sort());
  assert.ok(impact.suggestions.every(s=>!s.automatic_mutation));
  const changed=await memoryRelated({project_id:p,memory_id:a});
  assert.ok(changed.edges.every(e=>e.verification_status==="needs_review"));
  db=openDatabase();try{
    assert.equal(db.prepare("SELECT status FROM memories WHERE id=?").pluck().get(a),"approved");
    syncLexicalIndex(db,p);
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
  }finally{db.close();}
  assert.equal((await suggestRelations(p,b)).dry_run,true);
  await reviewMemory(c,"delete");
  assert.ok(!(await memoryRelated({project_id:p,memory_id:b})).nodes.some(n=>n.memory_id===c));
  process.env.CODEPILOT_MEMORY_RELATIONS_V2="0";await assert.rejects(memoryRelated({project_id:p,memory_id:b}),/DISABLED/);
}));
test("MCP graph query and proposal remain scoped and unapproved candidates are invisible",async()=>fixture(async(p,foreign)=>{
  const a=await memory(p,"Ledger Source"),b=await memory(p,"Ledger Target"),f=await memory(foreign,"Ledger Foreign");
  const client=new Client({name:"relation-fixture",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[resolve("dist/index.js")],cwd:process.cwd(),env:{...process.env,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!,CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS:"0"} as Record<string,string>,stderr:"pipe"});
  try{
    await client.connect(transport);
    const request={project_id:p,action:"propose",from_memory_id:a,to_memory_id:b,relation_type:"supports",source_kind:"user",source_ref:"fixture"};
    const accepted=await client.callTool({name:"memory_relation_manage",arguments:request});
    assert.equal(accepted.isError,undefined);
    const hidden=await client.callTool({name:"memory_related",arguments:{project_id:p,memory_id:a}});
    assert.deepEqual((hidden.structuredContent as {data:{edges:unknown[]}}).data.edges,[]);
    const forbidden=await client.callTool({name:"memory_relation_manage",arguments:{...request,to_memory_id:f}});
    assert.equal(forbidden.isError,true);
    const wrong=await client.callTool({name:"memory_related",arguments:{project_id:p,memory_id:f}});
    const unknown=await client.callTool({name:"memory_related",arguments:{project_id:p,memory_id:"missing"}});
    assert.deepEqual(wrong.structuredContent,unknown.structuredContent);
  }finally{await client.close();}
}));

test("v11 snapshot migration derives existing supersession history without inventing review events",async()=>fixture(async(p,_foreign)=>{
  const old=await memory(p,"Legacy old"),next=await memory(p,"Legacy replacement",{supersedes_id:old});
  let db=openDatabase();
  try{
    db.exec("DROP TABLE memory_relation_events; DROP TABLE memory_relations; DROP INDEX memories_project_id_unique; DELETE FROM schema_migrations WHERE version=12");
    assert.equal(db.prepare("SELECT count(*) FROM memories").pluck().get(),2);
  }finally{db.close();}
  db=openDatabase();
  try{
    assert.equal(db.prepare("SELECT count(*) FROM memory_relations WHERE relation_type='supersedes'").pluck().get(),1);
    const row=db.prepare("SELECT from_memory_id,to_memory_id,source_ref FROM memory_relations").get() as {from_memory_id:string;to_memory_id:string;source_ref:string};
    assert.equal(row.from_memory_id,next);assert.equal(row.to_memory_id,old);
    assert.equal(db.prepare("SELECT action FROM memory_events WHERE id=?").pluck().get(row.source_ref),"approve");
    assert.equal(db.prepare("SELECT count(*) FROM memory_relation_events").pluck().get(),1);
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
  }finally{db.close();}
  db=openDatabase();
  try{assert.equal(db.prepare("SELECT count(*) FROM memory_relations").pluck().get(),1);}finally{db.close();}
}));
