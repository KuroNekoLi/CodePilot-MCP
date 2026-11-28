import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,mkdir,writeFile,rm,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {execFileSync} from "node:child_process";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {approveProjectRegistration,requestProjectRegistration} from "../workspace/registry.js";
import {proposeMemory,reviewMemory,getMemory} from "./decisions.js";
import {codeIntelligencePlan,memoryCodeLinks} from "./code-intelligence.js";
import {proposeRelation,relationReviewPreview,reviewRelation} from "./relationships/store.js";
import {buildMemoryContext} from "./context/builder.js";
async function fixture(run:(dir:string,root:string,id:string,head:string)=>Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),"wp10-code-test-")),prior=process.env.CODEPILOT_DATA_DIR,oldFreshness=process.env.CODEPILOT_MEMORY_FRESHNESS_V2;
 process.env.CODEPILOT_DATA_DIR=join(dir,"data");process.env.CODEPILOT_MEMORY_FRESHNESS_V2="1";
 try{const root=join(dir,"repo");await mkdir(root);const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8"}).trim();git("init","-q","-b","main");await writeFile(join(root,"source.ts"),"function approve() { return true; }\n");await writeFile(join(root,".gitignore"),".gitnexus/\n");git("add",".");git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
 const p=(await approveProjectRegistration((await requestProjectRegistration(root)).request_id));await run(dir,p.canonical_root,p.project_id,git("rev-parse","HEAD"));
 }finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;if(oldFreshness===undefined)delete process.env.CODEPILOT_MEMORY_FRESHNESS_V2;else process.env.CODEPILOT_MEMORY_FRESHNESS_V2=oldFreshness;await rm(dir,{recursive:true,force:true});}
}
test("WP10 code locators preserve source evidence, bidirectional navigation and conservative impact",()=>fixture(async(dir,root,id,head)=>{
 const input={project_id:id,title:"Approval rule",body:"Synthetic approval rule",category:"api_fact" as const,source_kind:"file" as const,source_ref:"fixture",confidence:1,sensitivity:"internal" as const,scope:"project" as const};
 const locator={provider:"gitnexus" as const,symbol:"Controller/approve",kind:"call_edge" as const,target_symbol:"Service/approve",indexed_commit:head};
 const evidence={path:"source.ts",line_start:1,line_end:1,code_locator:locator};
 const m=await proposeMemory({...input,evidence:[evidence]});await reviewMemory(m.memory_id,"approve");
 const pending=await proposeMemory({...input,title:"Candidate rule",evidence:[evidence]});
 await assert.rejects(proposeMemory({...input,evidence:[{code_locator:locator}]}),/CODE_LOCATOR_SOURCE_ANCHOR_REQUIRED/);
 await assert.rejects(proposeMemory({...input,evidence:[{...evidence,path:"../source.ts"}]}),/PATH_DENIED/);
 const foreignRoot=join(dir,"other");await mkdir(foreignRoot);await writeFile(join(foreignRoot,"source.ts"),"other\n");
 const foreign=(await approveProjectRegistration((await requestProjectRegistration(foreignRoot)).request_id)).project_id;
 const f=await proposeMemory({...input,project_id:foreign,evidence:[{...evidence,code_locator:{provider:locator.provider,symbol:locator.symbol,kind:locator.kind,target_symbol:locator.target_symbol}}]});await reviewMemory(f.memory_id,"approve");
 const byMemory=await memoryCodeLinks({project_id:id,memory_id:m.memory_id});assert.equal(byMemory.links.length,1);assert.deepEqual(byMemory.links[0]?.code_locator,locator);assert.equal(byMemory.links[0]?.source_anchor.result,"unchanged");assert.equal(byMemory.links[0]?.code_locator_verified,false);assert.equal(byMemory.links[0]?.usable_as_current_fact,false);
 for(const q of [{paths:["source.ts"]},{symbol:"Service/approve"},{paths:["source.ts"],symbol:"Controller/approve"}]){const r=await memoryCodeLinks({project_id:id,...q});assert.deepEqual(r.links.map(x=>x.memory_id),[m.memory_id]);}
 for(const memory_id of [pending.memory_id,f.memory_id,"unknown"])await assert.rejects(memoryCodeLinks({project_id:id,memory_id}),/MEMORY_NOT_FOUND/);
 await assert.rejects(memoryCodeLinks({project_id:id,paths:["../source.ts"]}),/PATH_DENIED/);
 const full=await getMemory(id,m.memory_id);assert.deepEqual(full.evidence[0]?.locator && (full.evidence[0].locator as {code_locator:unknown}).code_locator,locator);
 const ctx=await buildMemoryContext({project_id:id,task_goal:"Approval rule",selected_memory_ids:[m.memory_id]});
 assert.equal(ctx.sections.evidence[0]?.locator?.code_locator_verified,false);
 await writeFile(join(root,"dependent.ts"),"dependent\n");
 const dependent=await proposeMemory({...input,title:"Dependent rule",evidence:[{path:"dependent.ts"}]});await reviewMemory(dependent.memory_id,"approve");
 const relation=await proposeRelation({project_id:id,from_memory_id:dependent.memory_id,to_memory_id:m.memory_id,relation_type:"depends_on",source_kind:"user",source_ref:"fixture relation"});
 const preview=await relationReviewPreview(id,relation.relation_id,"approve");await reviewRelation(id,relation.relation_id,"approve","fixture",preview.snapshot);
 await writeFile(join(root,"source.ts"),"function approve() { return false; }\n");const changed=await memoryCodeLinks({project_id:id,paths:["source.ts"]});assert.equal(changed.links[0]?.source_anchor.result,"changed");
 const impact=await memoryCodeLinks({project_id:id,paths:["source.ts"],include_related:true});
 assert.deepEqual(impact.related_impact?.map(x=>x.memory_id),[dependent.memory_id]);assert.equal(impact.related_impact?.[0]?.usable_as_current_fact,false);
 assert.equal((await getMemory(id,dependent.memory_id)).status,"approved");
 await rm(join(root,"source.ts"));const deleted=await memoryCodeLinks({project_id:id,paths:["source.ts"]});assert.equal(deleted.links[0]?.source_anchor.result,"missing");
 assert.equal((await memoryCodeLinks({project_id:id,paths:["source.ts"],symbol:"NoMatch"})).links.length,0);
}));
test("WP10 GitNexus metadata is never provider attestation; stale, dirty, missing and unsafe are conservative",()=>fixture(async(dir,root,id,head)=>{
 const plan=()=>codeIntelligencePlan(id,"call_chain","Trace approval");
 assert.equal((await plan()).gitnexus_index.state,"unknown");
 await mkdir(join(root,".gitnexus"));const meta=join(root,".gitnexus","meta.json");
 const save=async(commit:string,repoPath=root)=>writeFile(meta,JSON.stringify({repoPath,lastCommit:commit,branch:"main",indexedAt:"2026-01-01T00:00:00Z"}));
 await save("a".repeat(40));const stale=await plan();assert.equal(stale.gitnexus_index.state,"stale");assert.equal(stale.standalone_provider_availability,"not_probed");
 assert.ok(stale.steps[0]?.startsWith("gitnexus"));assert.ok(stale.steps[1]?.startsWith("serena"));
 await writeFile(meta,JSON.stringify({repoPath:root,lastCommit:"a".repeat(40),branch:"main",fileHashes:{large:"x".repeat(3*1024*1024)}}));
 const large=await plan();assert.equal(large.gitnexus_index.state,"stale");assert.equal(large.gitnexus_index.provider_attested,false);
 await writeFile(meta,"x".repeat(16*1024*1024+1));assert.equal((await plan()).gitnexus_index.reason,"INDEX_METADATA_TOO_LARGE");
 await save(head);const clean=await plan();assert.equal(clean.gitnexus_index.state,"revision_match_unverified");assert.equal(clean.gitnexus_index.provider_attested,false);
 await writeFile(join(root,"source.ts"),"dirty\n");assert.equal((await plan()).gitnexus_index.state,"unknown");
 await save(head,dir);assert.equal((await plan()).gitnexus_index.state,"unknown");
 await rm(meta);await writeFile(join(dir,"meta.json"),"{}");await symlink(join(dir,"meta.json"),meta);assert.equal((await plan()).gitnexus_index.reason,"INDEX_PATH_UNSAFE");
}));
test("WP10 local MCP advertises routing and scoped link tools",()=>fixture(async(_dir,_root,id)=>{
 const client=new Client({name:"wp10-test",version:"1"});
 try{await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve("dist/index.js")],cwd:process.cwd(),env:{...process.env} as Record<string,string>,stderr:"pipe"}));
 const tools=(await client.listTools()).tools.map(x=>x.name);assert.ok(tools.includes("code_intelligence_plan")&&tools.includes("memory_code_links"));
 const plan=await client.callTool({name:"code_intelligence_plan",arguments:{project_id:id,intent:"symbol",goal:"Locate approve"}});assert.equal(plan.isError,undefined);
 const links=await client.callTool({name:"memory_code_links",arguments:{project_id:id,paths:["source.ts"]}});assert.equal(links.isError,undefined);
 const denied=await client.callTool({name:"memory_code_links",arguments:{project_id:id,paths:["../source.ts"]}});assert.equal(denied.isError,true);
 }finally{await client.close();}
}));
