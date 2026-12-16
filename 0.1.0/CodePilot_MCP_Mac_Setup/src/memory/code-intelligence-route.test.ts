import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,mkdir,writeFile,rm,realpath,chmod} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {getApprovedProject,approveProjectRegistration,requestProjectRegistration} from "../workspace/registry.js";
import {codeIntelligencePlan} from "./code-intelligence.js";
import {codeIntelligenceRoute} from "./code-intelligence-route.js";
import {readGraphRoutingConfig} from "./graph-routing-config.js";
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
test("cross-repository router selects associated projects, validates runtime and scope, and independently falls back",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"graph-route-test-")),old=process.env.CODEPILOT_DATA_DIR;
 const data=join(await realpath(dir),"data");process.env.CODEPILOT_DATA_DIR=data;
 try{
  const members=[];
  for(const name of ["primary","related"]){
   const root=join(await realpath(dir),name);await mkdir(root);
   const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8"}).trim();
   git("init","-q","-b","main");await writeFile(join(root,"Example.ts"),"function approve() {return true;}\n");await writeFile(join(root,"Example.dart"),"bool approveDart() => true;\n");await writeFile(join(root,".gitignore"),".gitnexus/\n");
   if(name==="related"){await writeFile(join(root,"QueueCreationTasklet.java"),"class QueueCreationTasklet { void insertIntoAuthQueue() {} }\n");await writeFile(join(root,"MatrixCheckPrepare.java"),"class MatrixCheckPrepare {}\n");}
   git("add",".");git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
   const project=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
   const head=git("rev-parse","HEAD");await mkdir(join(root,".gitnexus"));
   await writeFile(join(root,".gitnexus","meta.json"),JSON.stringify({repoPath:root,lastCommit:head,branch:"main",indexedAt:"2026-01-01T00:00:00Z",stats:{embeddings:0}}));
   members.push({project_id:project.project_id,root,branch:"main",head});
  }
  const [a,b]=members;if(!a||!b)throw Error("fixture");
  const path=join(await realpath(dir),"provider.cjs");
  // Fake CLI only for disposable test roots. The live acceptance uses actual GitNexus.
  const body='const fs=require("fs");const root=process.cwd();const m=JSON.parse(fs.readFileSync(".gitnexus/meta.json","utf8"));const args=process.argv.slice(2);if(args[0]==="status")console.log(JSON.stringify({repository:root,status:"up-to-date",current:{commit:m.lastCommit},index:{commit:m.lastCommit,runnerIdentityStatus:"current"}}));else if(args[0]==="query")console.log(JSON.stringify({definitions:[{name:"approve",filePath:"Example.ts",startLine:0,endLine:0},{name:"evil",filePath:"../outside.ts"}],process_symbols:[]}));else if(args[0]==="context")console.log(JSON.stringify({status:"found",symbol:{name:args[1],filePath:args[3],startLine:0,endLine:0},incoming:{calls:[{name:"evil",filePath:"../outside.ts"}]},outgoing:{}}));else process.exit(1);';
  await writeFile(path,body,{mode:0o600});
  const parent=join(await realpath(dir),"parent.jar");await writeFile(parent,"fixture jar");
  const conf={version:1,runtime:{node:await realpath(process.execPath),cli:path,cli_sha256:digest(body)},groups:[{name:"enterprise",members:[{project_id:a.project_id,root:a.root,branch:a.branch},{project_id:b.project_id,root:b.root,branch:b.branch,parent_jar:{path:parent,sha256:digest("fixture jar"),snapshot_head:b.head}}]}]};
  const config=join(data,"graph-routing.json");await writeFile(config,JSON.stringify(conf),{mode:0o600});
  const plan=await codeIntelligencePlan(a.project_id,"enterprise_trace","Trace approve");
  assert.equal(plan.managed_route?.association,"enterprise");assert.deepEqual(plan.managed_route?.project_ids,[a.project_id,b.project_id]);
  assert.equal(plan.associated_projects?.[0]?.project_id,b.project_id);
  const run=()=>codeIntelligenceRoute({project_id:a.project_id,intent:"enterprise_trace",query:"approve"});
  const first=await run();assert.deepEqual(first.results.map(x=>x.state),["graph_leads","graph_leads"]);
  assert.equal(first.cross_repository_edges_verified,false);
  assert.ok(!JSON.stringify(first).includes("../outside.ts"));
  const explicit=await codeIntelligenceRoute({project_id:a.project_id,intent:"impact",query:"approve",anchors:[{project_id:a.project_id,symbol:"approve",path:"Example.ts"}]});
  assert.equal(explicit.results[0]?.state,"graph_leads");assert.ok(JSON.stringify(explicit).includes("source_sha256"));
  await assert.rejects(codeIntelligenceRoute({project_id:a.project_id,intent:"impact",query:"approve",anchors:[{project_id:"unknown",symbol:"approve",path:"Example.ts"}]}),/GRAPH_ANCHOR_SCOPE_DENIED/);
  // A standalone repository is a one-member owner-configured group. No cross-project discovery is implicit.
  const single={...conf,groups:[{name:"personal",members:[conf.groups[0]!.members[0]!]}]};
  await writeFile(config,JSON.stringify(single));
  const singletonPlan=await codeIntelligencePlan(a.project_id,"impact","Trace approveDart");
  assert.deepEqual(singletonPlan.managed_route?.project_ids,[a.project_id]);
  assert.equal(singletonPlan.associated_projects?.length,0);
  const dart=await codeIntelligenceRoute({project_id:a.project_id,intent:"impact",query:"approveDart",anchors:[{project_id:a.project_id,symbol:"approveDart",path:"Example.dart"}]});
  assert.deepEqual(dart.results.map(x=>x.state),["graph_leads"]);assert.match(JSON.stringify(dart),/Example.dart/);
  await assert.rejects(codeIntelligenceRoute({project_id:a.project_id,intent:"impact",query:"approve",anchors:[{project_id:b.project_id,symbol:"approve",path:"Example.ts"}]}),/GRAPH_ANCHOR_SCOPE_DENIED/);
  await writeFile(config,JSON.stringify({...conf,groups:[{name:"empty",members:[]}]}));assert.equal((await readGraphRoutingConfig()).state,"invalid");
  await writeFile(config,JSON.stringify(conf));
  // A registered research document, not the fake provider's loose term match,
  // must guide the exact enterprise identifier lookup.
  const doc=join(await realpath(dir),"research.md");
  const bodyText="# BOA_AUTH_002 Queue\nBOA_AUTH_002 uses QueueCreationTasklet.insertIntoAuthQueue.\nConsult service_business_arch.xml.\n# BOA_AUTH_001 Check\nBOA_AUTH_001 uses MatrixCheckPrepare.\n# Full flow\nBOA_AUTH_001 then BOA_AUTH_002 uses QueueCreationTasklet.insertIntoAuthQueue.\n";
  await writeFile(doc,bodyText,{mode:0o600});
  const project=await getApprovedProject(a.project_id);
  await writeFile(join(data,"artifact-registry.json"),JSON.stringify({version:1,artifacts:[{artifact_id:"queue-research",project_id:a.project_id,approval_id:project.approval_id,path:doc,sha256:digest(bodyText)}]}),{mode:0o600});
  const guidedPlan=await codeIntelligencePlan(a.project_id,"enterprise_trace","Trace BOA_AUTH_002");
  if(process.platform==="win32"){
   assert.equal(guidedPlan.knowledge_guidance?.knowledge_state,"unavailable");
   assert.equal(guidedPlan.knowledge_guidance?.anchors.length,0);
   assert.ok(guidedPlan.knowledge_guidance?.warnings.includes("ARTIFACT_REGISTRY_UNAVAILABLE"));
  }else{
  assert.equal(guidedPlan.knowledge_guidance?.knowledge_state,"matched");
  assert.equal(guidedPlan.knowledge_guidance?.anchors[0]?.symbol,"QueueCreationTasklet");
  assert.equal(guidedPlan.knowledge_guidance?.anchors[0]?.project_id,b.project_id);
  assert.ok(guidedPlan.effective_steps[0]?.startsWith("memory_query"));
  const guided=await codeIntelligenceRoute({project_id:a.project_id,intent:"enterprise_trace",query:"BOA_AUTH_002"});
  assert.equal(guided.knowledge_guidance?.memory_state,"no_exact_match");
  assert.deepEqual(guided.results.map(x=>x.state),["source_fallback","graph_leads"]);
  assert.match(JSON.stringify(guided),/"anchor_origin":"prior_research"/);
  assert.match(JSON.stringify(guided),/KNOWLEDGE_GUIDANCE_NO_UNIQUE_ANCHOR/);
  const checkPlan=await codeIntelligencePlan(a.project_id,"enterprise_trace","BOA_AUTH_001");
  assert.equal(checkPlan.knowledge_guidance?.anchors[0]?.symbol,"MatrixCheckPrepare");
  assert.ok(!checkPlan.knowledge_guidance?.anchors.some(x=>x.symbol==="QueueCreationTasklet"));
  await writeFile(doc,"changed");
  const staleDoc=await codeIntelligenceRoute({project_id:a.project_id,intent:"enterprise_trace",query:"BOA_AUTH_002"});
  assert.deepEqual(staleDoc.results.map(x=>x.state),["source_fallback","source_fallback"]);
  assert.equal(staleDoc.knowledge_guidance?.anchors.length,0);
  }
  const meta=join(a.root,".gitnexus","meta.json");
  const base=JSON.parse(await (await import("node:fs/promises")).readFile(meta,"utf8"));
  await writeFile(meta,JSON.stringify({...base,stats:{embeddings:1}}));
  assert.match(JSON.stringify(await run()),/GRAPH_EMBEDDING_INDEX_NOT_ALLOWED/);
  await writeFile(meta,JSON.stringify(base));
  await writeFile(join(a.root,"notes.md"),"untracked notes");
  const untracked=await run();assert.equal(untracked.results[0]?.state,"graph_leads");assert.ok(JSON.stringify(untracked).includes('"untracked_present":true'));
  await writeFile(join(a.root,"Example.ts"),"function approve() {return false;}\n");
  const dirty=await run();assert.deepEqual(dirty.results.map(x=>x.state),["source_fallback","graph_leads"]);assert.match(JSON.stringify(dirty),/GRAPH_TRACKED_SOURCE_DIRTY/);
  await writeFile(parent,"changed jar");
  const jar=await run();assert.deepEqual(jar.results.map(x=>x.state),["source_fallback","source_fallback"]);assert.match(JSON.stringify(jar),/GRAPH_PARENT_JAR_CHANGED/);
  if(process.platform!=="win32"){await chmod(config,0o644);assert.equal((await readGraphRoutingConfig()).state,"invalid");assert.equal((await run()).results.length,1);}
  assert.equal((await getApprovedProject(b.project_id)).project_id,b.project_id);
 }finally{if(old===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=old;await rm(dir,{recursive:true,force:true});}
});
