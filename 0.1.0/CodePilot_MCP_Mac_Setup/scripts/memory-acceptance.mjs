#!/usr/bin/env node
import { spawnSync,execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp,readFile,readdir,realpath,rm,writeFile,lstat } from "node:fs/promises";
import { join,resolve,dirname,relative,isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir,homedir,cpus,arch,platform } from "node:os";
const root=fileURLToPath(new URL("../",import.meta.url));
const argv=process.argv.slice(2);
const get=(flag,defaultValue)=>{const i=argv.indexOf(flag);return i<0?defaultValue:argv[i+1];};
const seed=Number(get("--seed","73425")),prefix=get("--output",null),realModel=argv.includes("--real-model"),testsOnly=argv.includes("--tests-only"),testReport=get("--test-report",null);
if(!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff)throw Error("INVALID_SEED");
for(let i=0;i<argv.length;i++){if(["--seed","--output","--test-report"].includes(argv[i])){if(!argv[++i])throw Error("MISSING_ARGUMENT");}else if(!["--real-model","--tests-only"].includes(argv[i]))throw Error("UNKNOWN_ARGUMENT");}
const scratch=await realpath(await mkdtemp(join(tmpdir(),"codepilot-acceptance-")));
const env={...process.env,CODEPILOT_DATA_DIR:join(scratch,"data"),CODEPILOT_MEMORY_LEXICAL_V2:"1",CODEPILOT_MEMORY_FRESHNESS_V2:"1",CODEPILOT_MEMORY_CONTEXT_V2:"1",CODEPILOT_MEMORY_RELATIONS_V2:"1"};
delete env.CODEPILOT_MEMORY_SEMANTIC;
if(testsOnly&&testReport)throw Error("INCOMPATIBLE_PHASES");
const stages={},gates=[];
const gitSha=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
let compiledHash=null;
const gate=(id,ok,detail,track="core")=>gates.push({id,track,status:ok===null?"blocked":ok?"pass":"fail",detail});
function run(id,args,json=true,timeout=180000){
 const started=performance.now();
 const childEnv={...env};
 if(id==="tests")for(const k of Object.keys(childEnv))if(k.startsWith("CODEPILOT_MEMORY_"))delete childEnv[k];
 const p=spawnSync(process.execPath,args,{cwd:root,env:childEnv,encoding:"utf8",timeout,maxBuffer:32*1024*1024,windowsHide:true});
 let result=null;
 if(json)try{result=JSON.parse(p.stdout);}catch{}
 const stage={command:["node",...args],exit_code:p.status,elapsed_ms:performance.now()-started,reason:p.error?.code??(p.signal?"PROCESS_"+p.signal:null),report:result};
 if(!json){const counts=Object.fromEntries([...p.stdout.matchAll(/(?:^|\n)(?:ℹ|#)\s+(tests|pass|fail|skipped|cancelled)\s+(\d+)/g)].map(m=>[m[1],Number(m[2])]));stage.tests=counts;stage.summary=p.stdout.split("\n").filter(x=>/^(?:ℹ|#) (tests|pass|fail|skipped|cancelled)/.test(x)).slice(-5);}
 if(p.status!==0||json&&!result){stage.error_excerpt=(p.stderr??"").slice(-1500);if(!json)stage.failure_excerpt=(p.stdout??"").slice(-8000);}
 stages[id]=stage;return stage;
}
const hash=createHash("sha256");
async function hashDir(path){for(const entry of (await readdir(path,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){const p=join(path,entry.name);if(entry.isDirectory())await hashDir(p);else if(entry.isFile()&&entry.name.endsWith(".js")){hash.update(relative(root,p));hash.update(await readFile(p));}}}
const finite=(v)=>typeof v==="number"&&Number.isFinite(v);
const le=(v,max)=>finite(v)&&v<=max,ge=(v,min)=>finite(v)&&v>=min;
const okStage=s=>s.exit_code===0&&s.report!==null;
try{
 // The existing npm test script includes build; execute it through the local
 // npm CLI, not the launcher or a live Gateway. No existing data directory.
 const npm=process.env.npm_execpath;
 if(!npm)throw Error("RUN_VIA_NPM_SCRIPT");
 let tests;
 if(testReport){
   const previous=JSON.parse(await readFile(resolve(testReport),"utf8"));
   if(previous.phase!=="tests_only"||previous.git_sha!==gitSha||previous.test_phase_status!=="pass")throw Error("TEST_REPORT_NOT_ACCEPTED");
   await hashDir(join(root,"dist","memory"));hash.update(await readFile(join(root,"dist","index.js")));hash.update(await readFile(join(root,"dist","cli.js")));
   compiledHash=hash.digest("hex");
   if(previous.build_identity.compiled_memory_index_cli_sha256!==compiledHash)throw Error("TEST_REPORT_BUILD_MISMATCH");
   tests=previous.stages.tests;stages.tests={...tests,reused_from:previous.run_id};
 }else tests=run("tests",[npm,"test"],false,240000);
 gate("full_regression",tests.exit_code===0&&tests.tests?.tests>0&&tests.tests.pass===tests.tests.tests&&tests.tests.fail===0&&tests.tests.skipped===0&&tests.tests.cancelled===0,tests.tests??{});
 if(tests.exit_code!==0)throw Error("BUILD_OR_TEST_FAILED");
 if(!compiledHash){await hashDir(join(root,"dist","memory"));hash.update(await readFile(join(root,"dist","index.js")));hash.update(await readFile(join(root,"dist","cli.js")));compiledHash=hash.digest("hex");}
 if(!testsOnly){
 for(const size of [100,1000,10000]){
  const s=run("retrieval_"+size,["scripts/memory-evaluation-retrieval.mjs",String(size),String(seed)]);
  if(!okStage(s)){gate("retrieval_"+size,false,{exit:s.exit_code});continue;}
  const r=s.report,m=r.modes,a=m.adaptive.metrics.overall,h=m.adaptive.metrics.split.held_out,c=m.lexical.metrics.category,old=m.legacy.metrics.category;
  gate("scope_and_index_"+size,r.integrity===true&&r.fk===0&&Object.values(m).every(x=>x.violations===0),{fk:r.fk,index_consistent:r.integrity,violations:Object.fromEntries(Object.entries(m).map(([k,v])=>[k,v.violations]))});
  gate("lexical_quality_"+size,ge(c.chinese.recall_at_5,.85)&&ge(m.lexical.metrics.overall.exact_top1,.95)&&["english_keyword","english_natural"].every(k=>ge(c[k].recall_at_5,old[k].recall_at_5))&&le(m.lexical.latency.warm_p95,200),{chinese_recall:c.chinese.recall_at_5,exact_top1:m.lexical.metrics.overall.exact_top1,p95:m.lexical.latency.warm_p95});
  gate("adaptive_core_"+size,ge(a.recall_at_5,.9)&&ge(h.recall_at_5,.9)&&ge(a.mrr,.8)&&ge(a.returned_precision,.75)&&le(a.no_answer_fp,.1)&&m.adaptive.semantic_invocations===0,{recall:a.recall_at_5,held_out:h.recall_at_5,mrr:a.mrr,returned_precision:a.returned_precision,no_answer_fp:a.no_answer_fp,semantic_invocations:m.adaptive.semantic_invocations});
 }
 const adaptive=run("adaptive_contract",["scripts/memory-adaptive-benchmark.mjs"]);
 gate("router_mechanics",okStage(adaptive)&&adaptive.report.samples===90&&adaptive.report.foreign_hits===0&&adaptive.report.expanded_without_model.diagnostics.semantic_invoked===false,adaptive.report?{samples:adaptive.report.samples,foreign:adaptive.report.foreign_hits}:null);
 const evidence=run("evidence",["scripts/memory-evidence-benchmark.mjs"]);
 const e=evidence.report?.results;
 gate("evidence_freshness",okStage(evidence)&&e.total_expected_verified>0&&e.initial_verified===e.total_expected_verified&&e.known_dirty_change_detected===e.total_expected_verified&&e.dirty_false_verified===0&&e.unrelated_commit_false_stale===0&&e.missing_evidence_status==="unknown"&&e.foreign_key_violations===0,e??null);
 const context=run("context",["scripts/memory-context-benchmark.mjs"]);const c=context.report?.metrics;
 gate("context_budget_fidelity",okStage(context)&&ge(c.task_aware_recall_at_5,.9)&&c.constraint_preservation===1&&c.citation_correctness===1&&c.next_action_fidelity===1&&c.stale_or_unknown_as_fact===0&&le(c.max_estimated_tokens,4000)&&c.serialized_measurement===1,c??null);
 const graph=run("graph",["scripts/memory-relationship-benchmark.mjs"]);const g=graph.report;
 gate("graph_paths",okStage(graph)&&g.golden_total>0&&g.golden_paths===g.golden_total&&g.foreign_hits===0&&g.hidden_hits===0&&g.unverified_as_fact===0&&g.foreign_key_violations===0&&g.limit_truncated===true,g??null);
 const code=run("code_intelligence",["scripts/memory-code-intelligence-benchmark.mjs"]);const scales=code.report?.scales;
 gate("code_intelligence_source_links",okStage(code)&&Array.isArray(scales)&&scales.length===2&&[1000,10000].every(n=>scales.some(x=>x.memories===n&&x.queries===30&&x.recall===1&&x.precision===1&&x.visibility_violations===0&&x.unverified_graph_as_fact===0&&le(x.path_p95_ms,500)&&le(x.symbol_p95_ms,500))),scales??null);
 const recovery=run("recovery",["scripts/memory-evaluation-recovery.mjs"]);const r=recovery.report;
 gate("crash_recovery",okStage(recovery)&&r.concurrent_open_success===r.concurrent_open_count&&r.busy_status==="SQLITE_BUSY"&&r.interrupted_ddl_rolled_back===true&&r.restart_pass===true&&r.quick_check==="ok"&&r.foreign_key_violations===0,r??null);
 const mcp=run("mcp_stdio",["scripts/memory-evaluation-mcp.mjs"]);const mp=mcp.report;
 gate("mcp_stdio_no_model",okStage(mcp)&&mp.passed===31&&mp.warm_samples===30&&mp.hidden_hits===0&&mp.hybrid_no_model_fallback===true&&mp.semantic_invocations===0,mp??null);
 const mechanical=run("semantic_mechanical",["scripts/memory-semantic-benchmark.mjs"]);
 gate("optional_semantic_mechanics",okStage(mechanical)&&mechanical.report.mechanical.joined_model_coverage===1&&mechanical.report.mechanical.foreign_hit_count===0,{mechanical:mechanical.report?.mechanical??null,quality_metrics:null},"semantic");
 if(realModel){
  // The former fixed-cutoff diagnostic remains an historical benchmark, not
  // a release gate for the agent-centric candidate generator.
  const candidate=run("semantic_candidates",["scripts/memory-strategy-benchmark.mjs"]);
  const r=candidate.report,metrics=r?.candidate_metrics_at_5;
  const pass=okStage(candidate)&&r.mode==="real_e5_candidate_generation"&&ge(metrics?.recall_at_5,.9)&&ge(metrics?.mrr,.8)&&le(r.p95_ms,1500)&&r.unreviewed_semantic_as_fact===0;
  gate("real_semantic_candidate_recall",pass,{metrics:metrics??null,p95_ms:r?.p95_ms??null,unreviewed_semantic_as_fact:r?.unreviewed_semantic_as_fact??null,note:"Authored diagnostic only; candidate precision and negative candidate-list rate are descriptive, not final answer quality."},"semantic");
  const contract=run("semantic_agent_contract",["scripts/memory-strategy-mcp.mjs"]);
  const m=contract.report;
  gate("agent_retrieval_contract",okStage(contract)&&m.unreviewed_fact_leaks===0&&["candidate_recall_fixture","cross_project_rejected","noncandidate_rejected","receipt_replay_rejected","snapshot_change_rejected","agent_selected_evidence_verified","agent_abstention_empty","exact_missing_no_model","agent_selected_context","abstained_context_empty"].every(k=>m[k]===true),m??null,"semantic");
  gate("real_semantic_model",null,{reason:"INDEPENDENT_AGENT_SELECTION_AND_HELD_OUT_REQUIRED",note:"Final relevance/abstention quality is not measured by scripted selection."},"semantic");
 }else gate("real_semantic_model",null,{reason:"OPTIONAL_REAL_MODEL_NOT_REQUESTED"},"semantic");
 }
}catch(e){gate("runner_completion",false,{reason:e.message});}
finally{
 const core=gates.filter(x=>x.track==="core"),semantic=gates.filter(x=>x.track==="semantic");
 const report={schema_version:1,phase:testsOnly?"tests_only":"integrated",run_id:"memory-acceptance-"+new Date().toISOString(),date:new Date().toISOString(),git_sha:gitSha,dirty_worktree:execFileSync("git",["status","--porcelain"],{cwd:root,encoding:"utf8"}).trim().length>0,build_identity:{node:process.version,platform:platform(),arch:arch(),cpu:cpus()[0]?.model,compiled_memory_index_cli_sha256:compiledHash},dataset:"synthetic_only",seed,flags:{lexical:true,freshness:true,context:true,relations:true,semantic:"disabled for core"},gates,stages,test_phase_status:gates.some(g=>g.id==="full_regression"&&g.status==="pass")?"pass":"fail",core_synthetic_status:testsOnly?"not_evaluated":core.length&&core.every(g=>g.status==="pass")?"pass":"fail",semantic_extension_status:semantic.some(g=>g.status==="fail")?"fail":"blocked",production_release_status:"blocked",production_blockers:["Independent owner-labeled private GBP relevance and corpus coverage not authorized","Live Gateway identity, production migration/backup and deployment not verified","Windows ACL/launcher and Node 22 not verified","Standalone Serena/GitNexus host connectivity, actual symbol/graph results and current index not verified","Actual Chat/Work approval host and remote Tunnel transport not measured; local MCP stdio measured"],limitations:["Authored relevance, not independent labels; held-out split by topic before run, no ranking tuning in this run","Cold means connection reopen, not OS cache eviction","Router mechanics use synthetic vectors; optional real E5 candidate recall is measured separately; independent agent final selection is not measured","Repeated fixture timings are not production traffic","Recovery stress covers concurrent open and one killed transaction, not exhaustive crash injection"]};
 const fmt=v=>typeof v==="number"?v.toFixed(4):String(v??"—");
 const md=["# 07 — Integrated Benchmark & Acceptance", "", "Run: "+report.run_id,"Git: "+report.git_sha+" (dirty="+report.dirty_worktree+")","Core synthetic: "+report.core_synthetic_status+"; Semantic Extension: "+report.semantic_extension_status+"; production: blocked","","| Gate | Track | Result |","|---|---|---|",...gates.map(g=>"| "+g.id+" | "+g.track+" | "+g.status+" |"),"","| Size | Mode | Recall@5 | MRR | nDCG@5 | Returned precision | No-answer FP | Warm P95 ms |","|---:|---|---:|---:|---:|---:|---:|---:|"];
 for(const size of [100,1000,10000])for(const [mode,v] of Object.entries(stages["retrieval_"+size]?.report?.modes??{})){const a=v.metrics.overall;md.push("| "+[size,mode,a.recall_at_5,a.mrr,a.ndcg_at_5,a.returned_precision,a.no_answer_fp,v.latency.warm_p95].map(fmt).join(" | ")+" |");}
 md.push("","## Remaining release gates",...report.production_blockers.map(x=>"- "+x),"","## Limitations",...report.limitations.map(x=>"- "+x),"","Full per-case labels, metrics, gate details and timings are in the JSON report.");
 if(prefix){
  const target=resolve(prefix);const parent=await realpath(dirname(target));
  const protectedPaths=[resolve(homedir(),".codepilot-mcp"),...(process.env.CODEPILOT_DATA_DIR?[resolve(process.env.CODEPILOT_DATA_DIR)]:[])];
  for(const p of protectedPaths){const real=await realpath(p).catch(()=>p);const d=relative(real,parent);if(!d||!d.startsWith("..")&&!isAbsolute(d))throw Error("UNSAFE_REPORT_PATH");}
  await writeFile(target+".json",JSON.stringify(report,null,2)+"\n",{flag:"wx",mode:0o600});await writeFile(target+".md",md.join("\n")+"\n",{flag:"wx",mode:0o600});
 }
 console.log(JSON.stringify({run_id:report.run_id,core:report.core_synthetic_status,semantic:report.semantic_extension_status,production:report.production_release_status,gates:gates.map(g=>({id:g.id,status:g.status})),output:prefix},null,2));
 if(testsOnly?report.test_phase_status!=="pass":report.core_synthetic_status!=="pass")process.exitCode=1;
 else if(report.semantic_extension_status==="fail"||realModel&&report.semantic_extension_status==="blocked")process.exitCode=2;
 await rm(scratch,{recursive:true,force:true});
}
