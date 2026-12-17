import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { approveProjectRegistration, requestProjectRegistration } from "../workspace/registry.js";
import { agentCommand, pollOnce, startAgentMonitor } from "./agent.js";
import { observe, checkout, extractLogErrors, type Watch } from "./agent-ci.js";
import { createTaskPlan, claimTaskPacket, finishTaskPacket, reviewTaskPacket } from "./task-plans.js";
import { openDatabase, updateTask } from "./tasks.js";

async function fixture(t: import("node:test").TestContext) {
  const dir=await mkdtemp(join(tmpdir(),"cp-agent-"));
  const old=process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR=join(dir,"data");
  t.after(async()=>{
    if (old===undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR=old;
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const root=join(dir,"work");
  await mkdir(root);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,windowsHide:true,stdio:"ignore"});
  git("init","-b","main");
  git("remote","add","origin","https://github.com/example/repo.git");
  await writeFile(join(root,"a.txt"),"test");
  git("add",".");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","fixture");
  const project_id=(await approveProjectRegistration((await requestProjectRegistration(root)).request_id)).project_id;
  const plan=await createTaskPlan({projectId:project_id,mode:"inspect",goal:"Verify test",constraints:[],
    packets:[{key:"test",title:"Verify",acceptance:["result"],write_paths:["a.txt"]}]});
  const ids={project_id,task_id:plan.task_id};
  const packet=plan.packets[0]!.packet_id!;
  const start=await agentCommand({...ids,action:"start"});
  const claim=async()=>{
    await reviewTaskPacket(project_id,packet,"reuse_review");
    await reviewTaskPacket(project_id,packet,"ready","fixture");
    return claimTaskPacket(project_id,packet,"chat",30);
  };
  const finish=(fence:number)=>finishTaskPacket(project_id,packet,"chat","DONE","pass",["test:1"],"passed",fence);
  return {root,ids,packet,start,claim,finish};
}

test("stdio restart restores scoped decision, submission and evidence without duplicate reasoning",async t=>{
  const {ids,claim,finish}=await fixture(t);
  async function connect(){
    const client=new Client({name:"candidate",version:"1"});
    await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve("dist/index.js")],
      env:{...process.env,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!} as Record<string,string>,stderr:"pipe"}));
    return client;
  }
  const call=async(client:Client,fields:Record<string,unknown>)=>{
    const response=await client.callTool({name:"agent_continue",arguments:{...ids,...fields}});
    assert.equal(response.isError,undefined,JSON.stringify(response.content));
    return (response.structuredContent as {data:Awaited<ReturnType<typeof agentCommand>>}).data;
  };
  const first=await connect();
  let pending;
  try {
    const state=await call(first,{action:"start"});
    const saved=await call(first,{action:"checkpoint",revision:state.revision,text:"step one"});
    pending=await call(first,{action:"request",revision:saved.revision,text:"Choose an approach"});
  } finally {await first.close();}
  const second=await connect();
  try {
    const resumed=await call(second,{action:"resume"});
    assert.equal(resumed.checkpoint,"step one");
    assert.deepEqual(resumed.reasoning_request,pending.reasoning_request);
    const fields={action:"submit" as const,revision:resumed.revision,request_id:resumed.reasoning_request!.request_id,text:"inspect first"};
    const done=await call(second,fields);
    assert.equal((await call(second,fields)).revision,done.revision);
    await assert.rejects(agentCommand({...ids,...fields,text:"replace"}),/CONFLICT/);
    await assert.rejects(agentCommand({...ids,action:"cancel",revision:1}),/STALE/);
    const {fence}=await claim();
    await finish(fence);
    const result=await call(second,{action:"result"});
    assert.equal(result.next,"report_and_stop");
    assert.equal(result.plan_state,"COMPLETED");
    assert.equal(result.last_decision?.decision,"inspect first");
    assert.ok("evidence_refs" in result && result.evidence_refs.length===1);
  } finally {await second.close();}
});

test("bounded wait, invalid correlation, completion gate, cancel and write locks",async t=>{
  const {ids,claim,finish}=await fixture(t);
  const {fence}=await claim();
  const state=await agentCommand({...ids,action:"status"});
  const wait=agentCommand({...ids,action:"wait",revision:state.revision,wait_ms:1800});
  const pending=await agentCommand({...ids,action:"request",revision:state.revision,text:"token=private"});
  assert.equal((await wait).reasoning_request?.question,"token=[REDACTED]");
  await assert.rejects(agentCommand({...ids,action:"submit",text:"bad",revision:pending.revision,request_id:"00000000-0000-4000-a000-000000000000"}),/MISMATCH/);
  await assert.rejects(finish(fence),/ACCEPTANCE_PENDING/);
  await assert.rejects(updateTask(ids.project_id,ids.task_id,"COMPLETED","skip"),/AGENT_USE_PLAN/);
  const result=await agentCommand({...ids,action:"cancel",revision:pending.revision});
  assert.equal(result.plan_state,"CANCELLED");
  await assert.rejects(finish(fence),/LEASE_INVALID/);
  const db=openDatabase();
  try {assert.equal(db.prepare("SELECT * FROM task_packet_locks").get(),undefined);} finally {db.close();}
});

test("expired in-progress lease cannot finish after same actor reclaims",async t=>{
  const {ids,claim,packet,finish}=await fixture(t);
  const old=await claim();
  await finishTaskPacket(ids.project_id,packet,"chat","IN_PROGRESS","started",[],"not_run",old.fence);
  const db=openDatabase();
  try {db.prepare("UPDATE task_packets SET lease_expires_at='2000' WHERE packet_id=?").run(packet);} finally {db.close();}
  await agentCommand({...ids,action:"resume"});
  const next=await claimTaskPacket(ids.project_id,packet,"chat",30);
  await assert.rejects(finish(old.fence),/FENCE_INVALID/);
  await finish(next.fence);
});

const sample:Watch={repository:"example/repo",sha:"1".repeat(40),branch:"main",state:"pending",
  event:"push",required:["ci.yml"],started:Date.now(),deadline:Date.now()+3600000,failures:0,repairs:0,runs:[]};
const run={id:123,path:".github/workflows/ci.yml",head_sha:sample.sha,head_branch:"main",event:"push",
  status:"completed",conclusion:"success",run_attempt:1};

test("workflow identity, missing runs, ambiguity, failures, job and step",async()=>{
  const signal=new AbortController().signal;
  const inspect=(change:Partial<typeof run>)=>observe(sample,signal,async(_repo,path)=>{
    if (path.includes("/jobs?")) return {jobs:[{id:93,name:"build",conclusion:"failure",steps:[{name:"compile",conclusion:"failure"}]}]};
    if (path.includes("/annotations")) return [{message:"error token=secretvalue"}];
    return {total_count:1,workflow_runs:[{...run,...change}]};
  },async()=>({log_status:"available",log_errors:["not ok - fixture"]}));
  for (const change of [{head_sha:"wrong"},{head_branch:"other"},{event:"pull_request"},{path:"other"},{status:"queued"},{status:"in_progress"}])
    assert.equal((await inspect(change)).state,"pending");
  for (const conclusion of ["failure","cancelled","timed_out","skipped","neutral"])
    assert.equal((await inspect({conclusion})).state,"attention");
  const fail=await inspect({conclusion:"failure"});
  assert.equal(fail.runs[0]?.step,"compile");
  assert.equal(fail.runs[0]?.job,"build");
  assert.deepEqual(fail.runs[0]?.annotations,["error token=[REDACTED]"]);
  assert.equal((await inspect({})).state,"success");
  await assert.rejects(observe(sample,signal,async()=>({total_count:2,workflow_runs:[run]})),/INCOMPLETE/);
});

test("durable CI failure, scoped correction, success and completion gate",async t=>{
  const {ids,root,claim,finish}=await fixture(t);
  const {fence}=await claim();
  const db=openDatabase();
  try {
    const seed={...sample,...checkout(root)};
    db.prepare("UPDATE agent_continuations SET watch=?,due=0 WHERE task_id=?").run(JSON.stringify(seed),ids.task_id);
    await assert.rejects(finish(fence),/ACCEPTANCE_PENDING/);
    await pollOnce(db,async w=>({...w,state:"attention",runs:[{workflow:"ci.yml",status:"failure"}]}));
    const failed=await agentCommand({...ids,action:"status"});
    assert.equal(failed.reasoning_request?.kind,"ci_failure");
    assert.equal(failed.ci?.runs[0]?.status,"failure");
    const decided=await agentCommand({...ids,action:"submit",revision:failed.revision,
      request_id:failed.reasoning_request!.request_id,text:"repair compile step"});
    await assert.rejects(finish(fence),/ACCEPTANCE_PENDING/);
    await assert.rejects(agentCommand({...ids,action:"watch",workflows:["other.yml"],revision:decided.revision}),/WATCH_SCOPE/);
    await agentCommand({...ids,action:"watch",workflows:["ci.yml"],revision:decided.revision});
    await pollOnce(db,async w=>({...w,state:"success",runs:[{workflow:"ci.yml",status:"success"}]}));
    await finish(fence);
    assert.equal((await agentCommand({...ids,action:"result"})).plan_state,"COMPLETED");
    assert.equal(db.prepare("SELECT 1 FROM agent_continuations WHERE due IS NOT NULL").get(),undefined);
  } finally {db.close();}
});

test("cancellation fences in-flight CI results and no further read is queued",async t=>{
  const {ids,root,start}=await fixture(t);
  const db=openDatabase();
  try {
    db.prepare("UPDATE agent_continuations SET watch=?,due=0 WHERE task_id=?").run(JSON.stringify({...sample,...checkout(root)}),ids.task_id);
    let called=false;
    await pollOnce(db,async w=>{
      called=true;
      await agentCommand({...ids,action:"cancel",revision:start.revision});
      return {...w,state:"success"};
    });
    assert.ok(called);
    const result=await agentCommand({...ids,action:"result"});
    assert.equal(result.plan_state,"CANCELLED");
    assert.notEqual(result.ci?.state,"success");
    assert.equal(db.prepare("SELECT 1 FROM agent_continuations WHERE due IS NOT NULL").get(),undefined);
  } finally {db.close();}
});

test("a PR receipt cannot replace the required push gate on a new revision",async t=>{
  const {ids,root,claim,finish}=await fixture(t);
  const {fence}=await claim();
  const db=openDatabase();
  try {
    const previous={...sample,...checkout(root),state:"success",sha:"c".repeat(40)};
    const active={...sample,...checkout(root),event:"pull_request",pr:8,state:"success",previous:[previous]};
    db.prepare("UPDATE agent_continuations SET watch=? WHERE task_id=?").run(JSON.stringify(active),ids.task_id);
    const state=await agentCommand({...ids,action:"status"});
    assert.equal(state.next,"verify_prior_gates");
    assert.equal(state.remaining[0]?.event,"push");
    await assert.rejects(finish(fence),/ACCEPTANCE_PENDING/);
    await agentCommand({...ids,action:"watch",revision:state.revision,event:"push",workflows:["ci.yml"]});
    await pollOnce(db,async w=>({...w,state:"success",runs:[{workflow:"ci.yml",status:"success"}]}));
    await finish(fence);
    const result=await agentCommand({...ids,action:"result"});
    assert.ok("previous_ci" in result && result.previous_ci.length===2);
  } finally {db.close();}
});

test("only an applied matching push enables provider reads and duplicate pushes are refused",async t=>{
  const {root,ids,start}=await fixture(t);
  const db=openDatabase();
  const {sha,branch}=checkout(root);
  const id="gitop_"+"1".repeat(32);
  const dir=join(process.env.CODEPILOT_DATA_DIR!,"git-operations");
  await mkdir(dir,{recursive:true});
  const operation={id,project_id:ids.project_id,created:Date.now(),input:{operation:"push",remote:"origin",name:branch},summary:{local_sha:sha}};
  const receipt=async(state:string)=>writeFile(join(dir,id+".json"),JSON.stringify({...operation,state}));
  const cmd={...ids,action:"watch" as const,revision:start.revision,workflows:["ci.yml"]};
  try {
    await receipt("executing");
    await assert.rejects(agentCommand(cmd,{id,sha:"bad",branch}),/MONITOR_REVISION/);
    const armed=await agentCommand(cmd,{id,sha,branch});
    await assert.rejects(agentCommand({...cmd,revision:armed.revision},{id,sha,branch}),/RECONCILE/);
    let reads=0;
    const provider=async(w:Watch)=>{reads++;return {...w,state:"success" as const};};
    await pollOnce(db,provider);
    assert.equal(reads,0);
    await receipt("applied");
    db.prepare("UPDATE agent_continuations SET due=0,lease=0 WHERE task_id=?").run(ids.task_id);
    await pollOnce(db,provider);
    assert.equal(reads,1);
    assert.equal((await agentCommand({...ids,action:"status"})).ci?.state,"success");
  } finally {db.close();}
});

test("stale checkout cannot inherit successful acceptance and idle waits are bounded",async t=>{
  const {ids,root,start,claim,finish}=await fixture(t);
  const before=Date.now();
  const wait=await agentCommand({...ids,action:"wait",revision:start.revision,wait_ms:75});
  assert.ok(Date.now()-before<2000);
  assert.ok("unchanged" in wait && wait.unchanged);
  await assert.rejects(agentCommand({...ids,action:"wait",revision:start.revision,wait_ms:20001}));
  const {fence}=await claim();
  const db=openDatabase();
  try {
    db.prepare("UPDATE agent_continuations SET watch=? WHERE task_id=?").run(JSON.stringify({...sample,...checkout(root),sha:"a".repeat(40),state:"success"}),ids.task_id);
    await assert.rejects(finish(fence),/REVISION_CHANGED/);
  } finally {db.close();}
});

test("auto workflow detection, settle window, no-run timeout and single-run refresh",async()=>{
  const signal=new AbortController().signal;
  const started=1_000_000;
  const autoWatch:Watch={repository:"example/repo",sha:"2".repeat(40),branch:"main",state:"pending",
    event:"push",required:[],auto:true,started,deadline:started+3600000,failures:0,repairs:0,runs:[]};
  const makeRun=(id:number,wf:string,status:string,conclusion:string|null,attempt=1)=>({
    id,path:".github/workflows/"+wf,head_sha:autoWatch.sha,head_branch:"main",event:"push",status,conclusion,run_attempt:attempt
  });

  // 1. Detects 2 workflows; pending inside settle window, success after settle window
  const twoRuns=[makeRun(101,"build.yml","completed","success"),makeRun(102,"lint.yml","completed","success")];
  const insideSettle=await observe(autoWatch,signal,async()=>({total_count:2,workflow_runs:twoRuns}),async()=>({log_status:"unavailable"}),started+60000);
  assert.deepEqual(insideSettle.required,["build.yml","lint.yml"]);
  assert.equal(insideSettle.state,"pending");
  const afterSettle=await observe(autoWatch,signal,async()=>({total_count:2,workflow_runs:twoRuns}),async()=>({log_status:"unavailable"}),started+120000);
  assert.deepEqual(afterSettle.required,["build.yml","lint.yml"]);
  assert.equal(afterSettle.state,"success");

  // 2. Auto mode failure -> attention
  const failedAuto=await observe(autoWatch,signal,async(_r,p)=>{
    if (p.includes("/jobs?")) return {jobs:[{id:501,name:"unit",conclusion:"failure",steps:[{name:"test",conclusion:"failure"}]}]};
    if (p.includes("/annotations")) return [];
    if (p.startsWith("/actions/runs/102")) return makeRun(102,"lint.yml","completed","failure");
    return {total_count:2,workflow_runs:[makeRun(101,"build.yml","completed","success"),makeRun(102,"lint.yml","completed","failure")]};
  },async()=>({log_status:"available",log_errors:["AssertionError [ERR_ASSERTION]: 5 == -1"]}),started+30000);
  assert.equal(failedAuto.state,"attention");
  assert.equal(failedAuto.runs.find(r=>r.workflow==="lint.yml")?.status,"failure");

  // 3. Auto mode 0 runs > 10 minutes -> attention with AGENT_CI_NO_RUN
  const autoNoRun=await observe(autoWatch,signal,async()=>({total_count:0,workflow_runs:[]}),async()=>({log_status:"unavailable"}),started+600000);
  assert.equal(autoNoRun.state,"attention");
  assert.equal(autoNoRun.error,"AGENT_CI_NO_RUN");

  // 4. Explicit mode awaiting_run > 10 minutes -> attention with AGENT_CI_NO_RUN
  const explicitWatch:Watch={...sample,started,deadline:started+3600000};
  const explicitNoRun=await observe(explicitWatch,signal,async()=>({total_count:0,workflow_runs:[]}),async()=>({log_status:"unavailable"}),started+600000);
  assert.equal(explicitNoRun.state,"attention");
  assert.equal(explicitNoRun.error,"AGENT_CI_NO_RUN");

  // 5. Single-run refresh overrides stale list entry (attempt 1 in_progress -> attempt 2 completed success)
  const staleListRun={...makeRun(200,"ci.yml","in_progress",null,1),head_sha:explicitWatch.sha};
  const freshSingleRun={...makeRun(200,"ci.yml","completed","success",2),head_sha:explicitWatch.sha};
  const refreshed=await observe(explicitWatch,signal,async(_r,p)=>{
    if (p==="/actions/runs/200") return freshSingleRun;
    return {total_count:1,workflow_runs:[staleListRun]};
  },async()=>({log_status:"unavailable"}),started+30000);
  assert.equal(refreshed.state,"success");
  assert.equal(refreshed.runs[0]?.attempt,2);
  assert.equal(refreshed.runs[0]?.status,"success");
});

test("auto watch persistence, scope enforcement, log error extraction and view instructions",async t=>{
  const {ids,start,claim,finish}=await fixture(t);
  assert.equal(start.next,"continue_plan");
  assert.ok("instruction" in start && start.instruction.includes("task_packet_review"));

  const req=await agentCommand({...ids,action:"request",revision:start.revision,text:"Confirm plan"});
  assert.equal(req.next,"reason_and_submit");
  assert.ok(req.instruction.includes("agent_continue submit"));

  const submitted=await agentCommand({...ids,action:"submit",revision:req.revision,request_id:req.reasoning_request!.request_id,text:"Proceed"});
  const watched=await agentCommand({...ids,action:"watch",revision:submitted.revision});
  assert.equal(watched.ci?.auto,true);
  assert.equal(typeof watched.ci?.started,"number");
  assert.equal(watched.next,"monitor");
  assert.ok(watched.instruction.includes("agent_continue wait"));

  const db=openDatabase();
  try {
    db.prepare("UPDATE agent_continuations SET due=NULL WHERE task_id=?").run(ids.task_id);
    await pollOnce(db,async w=>({...w,state:"attention",error:"AGENT_CI_NO_RUN",runs:[]}));
  } finally {
    // ensure attention state via direct due=0 poll
    const d=openDatabase();
    try {
      d.prepare("UPDATE agent_continuations SET due=0,lease=0 WHERE task_id=?").run(ids.task_id);
      await pollOnce(d,async w=>({...w,state:"attention",error:"AGENT_CI_NO_RUN",runs:[]}));
    } finally {d.close();}
    db.close();
  }
  const attn=await agentCommand({...ids,action:"status"});
  assert.equal(attn.next,"reason_and_submit");
  assert.ok(attn.reasoning_request?.question.includes("AGENT_CI_NO_RUN"));
  const resolved=await agentCommand({...ids,action:"submit",revision:attn.revision,request_id:attn.reasoning_request!.request_id,text:"Fix"});
  assert.equal(resolved.next,"repair_and_rewatch");
  assert.ok(resolved.instruction.includes("git_manage operation_apply"));

  await assert.rejects(agentCommand({...ids,action:"watch",revision:resolved.revision,workflows:["ci.yml"]}),/WATCH_SCOPE/);

  const logs=extractLogErrors([
    "normal line",
    "Error: secret token=abc123 failed at https://example.com/a/b",
    "AssertionError [ERR_ASSERTION]: expected 5",
    "not ok 1 - bad",
    "error TS2322: bad type",
    "##[error]Process completed with exit code 1",
    "Error: line 6",
    "Error: line 7"
  ].join("\n"));
  assert.equal(logs.length,6);
  assert.ok(logs.some(l=>l.includes("AssertionError")));
  assert.ok(!logs.some(l=>l.includes("secret token=abc123")));

  const ansiLogs=extractLogErrors("\x1b[31mAssertionError [ERR_ASSERTION]: -1 !== 5\x1b[0m\n");
  assert.equal(ansiLogs.length,1);
  assert.ok(ansiLogs[0]?.includes("AssertionError [ERR_ASSERTION]: -1 !== 5"));
  assert.ok(!ansiLogs[0]?.includes("\x1b"));

  const {fence}=await claim();
  const afterClaim=await agentCommand({...ids,action:"status"});
  await agentCommand({...ids,action:"watch",revision:afterClaim.revision});
  const d2=openDatabase();
  try {
    d2.prepare("UPDATE agent_continuations SET due=0,lease=0 WHERE task_id=?").run(ids.task_id);
    await pollOnce(d2,async w=>({...w,required:["ci.yml"],state:"success",runs:[{workflow:"ci.yml",status:"success"}]}));
  } finally {d2.close();}
  await finish(fence);
  const done=await agentCommand({...ids,action:"status"});
  assert.equal(done.next,"report_and_stop");
  assert.ok(done.instruction.includes("agent_continue result"));
  startAgentMonitor();
  startAgentMonitor();
});
