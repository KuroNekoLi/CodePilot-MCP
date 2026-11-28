import { mkdtemp,mkdir,rm,writeFile,realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import assert from "node:assert/strict";
import { approveProjectRegistration,requestProjectRegistration } from "../dist/workspace/registry.js";
import { proposeMemory,reviewMemory } from "../dist/memory/decisions.js";
import { percentile } from "./memory-evaluation-metrics.mjs";
const dir=await realpath(await mkdtemp(join(tmpdir(),"codepilot-mcp-eval-")));
process.env.CODEPILOT_DATA_DIR=join(dir,"data");process.env.CODEPILOT_MEMORY_LEXICAL_V2="1";process.env.CODEPILOT_MEMORY_FRESHNESS_V2="1";delete process.env.CODEPILOT_MEMORY_SEMANTIC;
let client;
try{
 const root=join(dir,"fixture");await mkdir(root);execFileSync("git",["-C",root,"init","-q","-b","main"]);await writeFile(join(root,"evidence.txt"),"fictional parcel dispatch implementation");
 execFileSync("git",["-C",root,"add","."]);execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"]);
 const project_id=(await approveProjectRegistration((await requestProjectRegistration(root)).request_id)).project_id;
 const input={project_id,category:"api_fact",title:"ParcelDispatchFixture",body:"Synthetic parcel dispatch.",source_kind:"file",source_ref:"fixture",confidence:1,sensitivity:"internal",scope:"project",evidence:[{path:"evidence.txt"}]};
 const known=await proposeMemory(input);await reviewMemory(known.memory_id,"approve");
 const hidden=await proposeMemory({...input,title:"ParcelDispatchFixture Hidden"});
 const transport=new StdioClientTransport({command:process.execPath,args:[resolve("dist/index.js")],cwd:process.cwd(),env:{...process.env,CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS:"0"},stderr:"pipe"});
 client=new Client({name:"memory-evaluation",version:"1"});
 const start=performance.now();await client.connect(transport);const connect_ms=performance.now()-start;
 const timings=[];let first_ms,passed=0,hidden_hits=0;
 for(let i=0;i<31;i++){
  const t=performance.now();
  const response=await client.callTool({name:"memory_query",arguments:{project_id,query:"ParcelDispatchFixture",mode:"auto",limit:5}});
  const elapsed=performance.now()-t;
  if(i===0)first_ms=elapsed;else timings.push(elapsed);
  assert.equal(response.isError,undefined);
  const data=response.structuredContent.data;
  hidden_hits+=data.memories.filter(m=>m.memory_id===hidden.memory_id).length;
  assert.equal(data.memories[0]?.memory_id,known.memory_id);
  assert.equal(data.memories[0]?.usable_as_current_fact,true);
  assert.equal(data.adaptive.semantic_invoked,false);
  passed++;
 }
 const forced=await client.callTool({name:"memory_query",arguments:{project_id,query:"ParcelDispatchFixture Synthetic parcel dispatch",mode:"hybrid",limit:5}});
 const d=forced.structuredContent.data;
 assert.equal(d.memories[0]?.memory_id,known.memory_id);assert.equal(d.adaptive.semantic_invoked,false);assert.equal(d.adaptive.degraded,true);
 assert.equal(hidden_hits,0);
 console.log(JSON.stringify({mode:"synthetic_mcp_stdio",transport:"local stdio only; excludes Tunnel and ChatGPT",connect_ms,first_ms,warm_samples:timings.length,warm_p50:percentile(timings,.5),warm_p95:percentile(timings,.95),warm_p99:percentile(timings,.99),passed,hidden_hits,hybrid_no_model_fallback:true,semantic_invocations:0},null,2));
}finally{await client?.close();await rm(dir,{recursive:true,force:true});}
