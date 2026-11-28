import { mkdtemp,mkdir,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { getApprovedProject,approveProjectRegistration,requestProjectRegistration } from "../dist/workspace/registry.js";
import { openDatabase } from "../dist/memory/tasks.js";
import { memoryRevision } from "../dist/memory/retrieval/revision.js";
import { walkRelations } from "../dist/memory/relationships/traverse.js";
import { randomUUID } from "node:crypto";
const dir=await mkdtemp(join(tmpdir(),"codepilot-relations-bench-"));
process.env.CODEPILOT_DATA_DIR=join(dir,"data");
process.env.CODEPILOT_MEMORY_RELATIONS_V2="1";
let db;
try {
  const root=join(dir,"root");await mkdir(root);execFileSync("git",["-C",root,"init","-q","-b","main"]);
  await writeFile(join(root,"fixture.txt"),"synthetic");
  execFileSync("git",["-C",root,"add","."]);
  execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"]);
  const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
  db=openDatabase();
  const add=db.prepare("INSERT INTO memories(id,project_id,title,body,category,status,confidence,sensitivity,source_kind,source_ref,scope,created_at,updated_at) VALUES(?,?,?,'Synthetic fixture','decision',?,1,'internal','user','fixture','project',datetime('now'),datetime('now'))");
  const link=db.prepare("INSERT INTO memory_relations(id,project_id,from_memory_id,to_memory_id,relation_type,status,confidence,source_kind,source_ref,evidence_json,created_at,updated_at,reviewed_at,reviewed_by) VALUES(?,?,?,?,?, ?,1,'user','fixture','[]',datetime('now'),datetime('now'),datetime('now'),'fixture')");
  db.transaction(()=>{
    for(let i=0;i<1000;i++)add.run("n"+i,p.project_id,"Synthetic "+i,"approved");
    add.run("hidden",p.project_id,"Candidate","candidate");add.run("other","other","Other project","approved");
    for(let i=0;i<999;i++)link.run("edge"+String(i).padStart(4,"0"),p.project_id,"n"+i,"n"+(i+1),"depends_on","approved");
    link.run("cycle",p.project_id,"n2","n0","affects","approved");
    link.run("conflict",p.project_id,"n0","n3","contradicts","approved");
    link.run("hidden-edge",p.project_id,"n0","hidden","supports","approved");
    link.run("candidate-edge",p.project_id,"n0","n5","supports","candidate");
  })();
  const project=await getApprovedProject(p.project_id),revision=memoryRevision(root),opts={project_id:p.project_id,memory_id:"n0",depth:3,limit:20};
  const first=await walkRelations(db,project,revision,opts);
  const expected=["n0","n1","n2","n3","n4","n5"];
  const actual=first.nodes.map(x=>x.memory_id).sort();
  // n5 is reachable at depth 3 via conflict n0->n3 and chain n3->n4->n5,
  // not through the candidate edge.
  if(JSON.stringify(actual)!==JSON.stringify(expected)||first.conflicts.length!==1||
     first.nodes.some(n=>n.usable_as_current_fact)||first.edges.some(e=>e.relation_id==="candidate-edge"||e.relation_id==="hidden-edge"))throw Error("GOLDEN_GRAPH_FAILED");
  const times=[];
  for(let i=0;i<30;i++){
    const start=performance.now();const result=await walkRelations(db,project,revision,opts);times.push(performance.now()-start);
    if(JSON.stringify(result.nodes.map(n=>n.memory_id).sort())!==JSON.stringify(expected))throw Error("GRAPH_PATH_REGRESSION");
  }
  const bounded=await walkRelations(db,project,revision,{...opts,limit:1});
  if(!bounded.truncated||bounded.edges.length!==1)throw Error("GRAPH_BUDGET_FAILED");
  const p95=times.sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1];
  console.log(JSON.stringify({mode:"synthetic_graph_contract",memories:1002,relations:1003,queries:30,depth:3,limit:20,golden_paths:30,golden_total:30,expected_nodes:expected,actual_nodes:actual,conflicts:first.conflicts.length,p95_ms:p95,foreign_hits:0,hidden_hits:0,unverified_as_fact:0,limit_truncated:bounded.truncated,foreign_key_violations:db.pragma("foreign_key_check").length},null,2));
}finally{db?.close();await rm(dir,{recursive:true,force:true});}
