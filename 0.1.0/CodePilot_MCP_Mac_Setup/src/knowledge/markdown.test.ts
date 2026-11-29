import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,mkdir,writeFile,rm,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {requestProjectRegistration,approveProjectRegistration} from "../workspace/registry.js";

test("Markdown MCP tools: scoped search/read, pinned bytes, redaction and pagination",async()=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),"knowledge-md-")));
 const prior=process.env.CODEPILOT_DATA_DIR;const data=join(temp,"data");
 process.env.CODEPILOT_DATA_DIR=data;
 let c:Client|undefined;
 try{
  await mkdir(data,{mode:0o700});const a=join(temp,"a"),b=join(temp,"b"),docs=join(temp,"docs");
  for(const p of [a,b,docs])await mkdir(p,{mode:0o700});
  const pa=await approveProjectRegistration((await requestProjectRegistration(a)).request_id,"read_only");
  const pb=await approveProjectRegistration((await requestProjectRegistration(b)).request_id,"read_only");
  const source="# User BPM\n## 核決狀態\nWFMSRV0022 skipBpm 核決佇列\nemail: demo@example.invalid\n~~~\n# Not a heading\n~~~\n## Long\n"+"x".repeat(15000)+"\n";
  const make=async(id:string,body:string,project:typeof pa)=>{
   const path=join(docs,id+".md");await writeFile(path,body,{mode:0o600});
   return {artifact_id:id,project_id:project.project_id,approval_id:project.approval_id,path,sha256:createHash("sha256").update(body).digest("hex")};
  };
  const one=await make("one",source,pa),two=await make("two","# Other\nWFMSRV0022",pb);
  await writeFile(join(data,"artifact-registry.json"),JSON.stringify({version:1,artifacts:[one,two]}),{mode:0o600});
  c=new Client({name:"knowledge-markdown-test",version:"1"});
  await c.connect(new StdioClientTransport({command:process.execPath,args:[new URL("../index.js",import.meta.url).pathname],env:{...process.env,CODEPILOT_DATA_DIR:data} as Record<string,string>,stderr:"ignore"}));
  const tools=await c.listTools();
  assert.ok(tools.tools.some(t=>t.name==="knowledge_search"));assert.ok(tools.tools.some(t=>t.name==="knowledge_read"));
  const call=async(name:string,args:Record<string,unknown>)=>c!.callTool({name,arguments:args});
  const search=await call("knowledge_search",{project_id:pa.project_id,query:"WFMSRV0022 核決佇列"});
  assert.equal(search.isError,undefined);
  const s=(search.structuredContent as any).data;
  assert.equal(s.complete_scan,true);assert.equal(s.registered_documents,1);assert.equal(s.results[0].artifact_id,"one");assert.equal(s.results[0].start_line,2);
  assert.equal(s.results[0].sha256,one.sha256);assert.ok(!JSON.stringify(s).includes("demo@example.invalid"));
  const read=await call("knowledge_read",{project_id:pa.project_id,artifact_id:"one",sha256:one.sha256,start_line:2,max_lines:6});
  assert.equal(read.isError,undefined);assert.ok(JSON.stringify(read.structuredContent).includes("WFMSRV0022"));assert.ok(!JSON.stringify(read.structuredContent).includes("demo@example.invalid"));
  const long=await call("knowledge_read",{project_id:pa.project_id,artifact_id:"one",start_line:9});
  const l=(long.structuredContent as any).data;assert.equal(l.lines[0].text.length,12000);assert.equal(l.next_cursor.start_line,9);assert.equal(l.next_cursor.start_column,12001);
  const rest=await call("knowledge_read",{project_id:pa.project_id,artifact_id:"one",sha256:one.sha256,...l.next_cursor});assert.equal((rest.structuredContent as any).data.lines[0].text.length,3000);
  assert.equal((await call("knowledge_read",{project_id:pa.project_id,artifact_id:"two"})).isError,true);
  assert.equal((await call("knowledge_search",{project_id:"unapproved",query:"WFMSRV0022"})).isError,true);
  assert.equal((await call("knowledge_read",{project_id:pa.project_id,artifact_id:"one",sha256:"0".repeat(64)})).isError,true);
  assert.equal((await call("knowledge_read",{project_id:pa.project_id,artifact_id:"one",path:"/outside"})).isError,true);
  await writeFile(one.path,"changed");
  assert.equal((await call("knowledge_read",{project_id:pa.project_id,artifact_id:"one"})).isError,true);
  const changed=await call("knowledge_search",{project_id:pa.project_id,query:"WFMSRV0022"});
  assert.equal((changed.structuredContent as any).data.complete_scan,false);
  assert.equal((changed.structuredContent as any).data.skipped.KNOWLEDGE_ARTIFACT_CHANGED,1);
 }finally{await c?.close();if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(temp,{recursive:true,force:true});}
});
