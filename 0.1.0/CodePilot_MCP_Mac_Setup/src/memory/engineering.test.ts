import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp,mkdir,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { test } from "node:test";
import { approveProjectRegistration,requestProjectRegistration } from "../workspace/registry.js";
import { captureEngineeringMemory,searchEngineeringMemory,proposeEngineeringLink,relatedEngineeringMemory } from "./engineering.js";
import { proposeMemory,reviewMemory,getMemory,queryMemories } from "./decisions.js";
import { beginTask,updateTask } from "./tasks.js";
import { captureTaskCloseout } from "./engineering-tools.js";

function git(root:string,...args:string[]){return execFileSync("git",["-C",root,...args],{encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();}
async function fixture(run:(a:string,b:string,root:string,head:string)=>Promise<void>){
  const dir=await mkdtemp(join(tmpdir(),"codepilot-engineering-test-"));
  const keys=["CODEPILOT_DATA_DIR","CODEPILOT_MEMORY_LEXICAL_V2","CODEPILOT_MEMORY_FRESHNESS_V2"];
  const prev=keys.map(k=>process.env[k]);
  process.env.CODEPILOT_DATA_DIR=join(dir,"data");
  process.env.CODEPILOT_MEMORY_LEXICAL_V2="1";process.env.CODEPILOT_MEMORY_FRESHNESS_V2="1";
  async function project(name:string){
    const root=join(dir,name);await mkdir(root);git(root,"init","-q","-b","main");
    await writeFile(join(root,"a.txt"),"synthetic evidence");
    git(root,"add",".");git(root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
    const id=(await approveProjectRegistration((await requestProjectRegistration(root)).request_id)).project_id;
    return {root,id,head:git(root,"rev-parse","HEAD")};
  }
  try{const a=await project("a"),b=await project("b");await run(a.id,b.id,a.root,a.head);}
  finally{keys.forEach((k,i)=>{const v=prev[i];if(v===undefined)delete process.env[k];else process.env[k]=v;});await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}
function input(project_id:string,head:string){
  return {project_id,kind:"incident" as const,title:"CATALOG_SYNC historical failure",source_kind:"commit" as const,source_ref:"fixture commit "+head,observed_at:"2026-01-01T00:00:00Z",problem:"Synthetic CATALOG_SYNC outage",decision:"Fixture decision",changes:"Fixture correction",verification:"Synthetic static evidence only",limitations:"No live trace",evidence:[{path:"a.txt",evidence_type:"source_code" as const}]};
}
async function approved(project_id:string,title:string){
  const row=await proposeMemory({project_id,title,body:"CATALOG_SYNC synthetic current source",category:"api_fact",source_kind:"file",source_ref:"a.txt",confidence:1,sensitivity:"internal",scope:"project",evidence:[{path:"a.txt"}]});
  await reviewMemory(row.memory_id,"approve");return row.memory_id;
}
test("historical capture is review-gated, deduplicated, and never a current fact even with unchanged source",async()=>fixture(async(a,b,root,head)=>{
  const payload=input(a,head);
  const [x,y]=await Promise.all([captureEngineeringMemory(payload),captureEngineeringMemory(payload)]);
  assert.equal(x.memory_id,y.memory_id);assert.equal(x.approval_required,true);
  assert.equal((await searchEngineeringMemory([a,b],"CATALOG_SYNC")).groups[0]?.memories.length,0);
  await reviewMemory(x.memory_id,"approve");
  const row=await getMemory(a,x.memory_id,true);
  assert.equal(row.usable_as_current_fact,false);
  assert.equal(row.historical,true);
  await assert.rejects(getMemory(a,x.memory_id),/MEMORY_NOT_FOUND/);
  assert.ok(!(await queryMemories(a,"CATALOG_SYNC",5,{include_historical:false})).memories.some(m=>m.memory_id===x.memory_id));
  assert.equal((await captureEngineeringMemory(payload)).approval_required,false);
  const result=await searchEngineeringMemory([a,b],"CATALOG_SYNC");
  assert.ok(result.groups[0]?.memories.some(m=>m.memory_id===x.memory_id&&m.usable_as_current_fact===false));
  assert.equal(result.groups[1]?.memories.length,0);
  await assert.rejects(searchEngineeringMemory([a,"unregistered"],"CATALOG_SYNC"));
  await assert.rejects(searchEngineeringMemory([a,a],"CATALOG_SYNC"));
  await assert.rejects(captureEngineeringMemory({...payload,kind:"task_closeout"}),/ENGINEERING_TASK_ID_REQUIRED/);
  const task=await beginTask(a,"Synthetic closeout","implement");
  await assert.rejects(captureEngineeringMemory({...payload,kind:"task_closeout",task_id:task.task_id}),/ENGINEERING_CAPTURE_REQUIRES_CLOSEOUT/);
  await updateTask(a,task.task_id,"COMPLETED","Fixture verified");
  const closeout=await captureEngineeringMemory({...payload,kind:"task_closeout",task_id:task.task_id});
  assert.equal(closeout.approval_required,true);
  const {project_id,kind,...fields}=payload;
  const closeoutReplay=await captureTaskCloseout(a,task.task_id,fields);
  assert.equal(closeoutReplay.memory_id,closeout.memory_id);
  assert.equal(closeoutReplay.approval.required,true);
  await assert.rejects(captureEngineeringMemory({...payload,project_id:b,kind:"task_closeout",task_id:task.task_id}));
}));
test("cross-project link uses existing human review, explicit endpoint scope, and never copies a foreign body",async()=>fixture(async(a,b)=>{
  const x=await approved(a,"CATALOG_SYNC publisher"),y=await approved(b,"CATALOG_SYNC client");
  const args={from:{project_id:a,memory_id:x},to:{project_id:b,memory_id:y},relation_type:"affects" as const,rationale:"Synthetic navigation between two reviewed incidents"};
  const link=await proposeEngineeringLink(args);
  assert.equal(link.approval_required,true);
  assert.equal((await relatedEngineeringMemory([a,b],args.from)).edges.length,0);
  await reviewMemory(link.memory_id,"approve");
  const visible=await relatedEngineeringMemory([a,b],args.from);
  assert.equal(visible.edges.length,1);
  assert.equal(visible.edges[0]?.to.memory_id,y);
  assert.equal(visible.edges[0]?.usable_as_current_fact,false);
  assert.equal((await relatedEngineeringMemory([b,a],args.to)).edges.length,1);
  assert.equal((await relatedEngineeringMemory([a],args.from)).edges.length,0);
  assert.equal((await proposeEngineeringLink(args)).memory_id,link.memory_id);
  await assert.rejects(proposeEngineeringLink({...args,to:{project_id:a,memory_id:y}}));
  await assert.rejects(proposeEngineeringLink({...args,to:{project_id:b,memory_id:x}}));
  assert.ok(!(await getMemory(a,link.memory_id,true)).body.includes("CATALOG_SYNC synthetic current source"));
  assert.equal((await getMemory(a,link.memory_id,true)).usable_as_current_fact,false);
  await reviewMemory(y,"deprecate");
  assert.equal((await relatedEngineeringMemory([a,b],args.from)).edges.length,0);
}));

test("MCP task closeout captures a review-gated historical memory and federated lookup",async()=>fixture(async(a,b,root,head)=>{
  const client=new Client({name:"engineering-fixture",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[resolve("dist/index.js")],cwd:process.cwd(),env:{...process.env,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!,CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS:"0"} as Record<string,string>,stderr:"pipe"});
  try {
    await client.connect(transport);
    const task=await beginTask(a,"MCP fixture closeout","implement");
    const {project_id,kind,...fields}=input(a,head);
    const premature=await client.callTool({name:"task_update",arguments:{project_id:a,task_id:task.task_id,state:"IN_PROGRESS",summary:"fixture",knowledge_capture:fields}});
    assert.equal(premature.isError,true);
    const done=await client.callTool({name:"task_update",arguments:{project_id:a,task_id:task.task_id,state:"COMPLETED",summary:"fixture",knowledge_capture:fields}});
    assert.equal(done.isError,undefined);
    const record=(done.structuredContent as {knowledge_consolidation:{memory_id:string;status:string;approval_required:boolean}}).knowledge_consolidation;
    assert.equal(record.status,"candidate");assert.equal(record.approval_required,true);
    await reviewMemory(record.memory_id,"approve");
    const found=await client.callTool({name:"engineering_memory_search",arguments:{project_ids:[a,b],query:"CATALOG_SYNC"}});
    assert.equal(found.isError,undefined);
    const groups=(found.structuredContent as {data:{groups:{project_id:string;memories:{memory_id:string;usable_as_current_fact:boolean}[]}[]}}).data.groups;
    assert.ok(groups[0]?.memories.some(x=>x.memory_id===record.memory_id&&x.usable_as_current_fact===false));
    assert.equal(groups[1]?.memories.length,0);
    const forbidden=await client.callTool({name:"engineering_memory_search",arguments:{project_ids:[a,"unregistered"],query:"CATALOG_SYNC"}});
    assert.equal(forbidden.isError,true);
  }finally{await client.close();}
}));
