
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readCodexOwner, type CodexOwnerBinding } from "./codex-owner-binding.js";
import { openCodexAccountStdio } from "./codex-account-stdio.js";
import { codexExecArgs, launchCodexExec, parseCodexExec } from "./codex-exec.js";
import type { SkillExecutionInput } from "./bbc-skill-contract.js";
import { checkCodexLiveAuthorization, codexMonitoringBudget, readCodexSubtitleInput, verifyCodexUsage, type CodexQualificationApproval } from "./codex-staging-provider.js";

const now=Date.UTC(2026,11,12,0);
const profileSha256="1".repeat(64);
const binding:CodexOwnerBinding={schema:"workspace-route-v2",profileSha256,scope:{kind:"personal"}};
const identity={requiresOpenaiAuth:true,account:{type:"chatgpt",email:"fixture@example.invalid",planType:"plus",workspaceName:null as string|null},
  workspaceRouting:{chatgptAccountId:"fixture-account",accountRoutingOverride:"NO_CONSTRAINT",backendOrigin:"https://chatgpt.com"}};
const credits={balance:"0",hasCredits:false,unlimited:false};
const weekly={windowDurationMins:10080,usedPercent:20,resetsAt:now/1000+11_000};
const primary={windowDurationMins:300,usedPercent:19,resetsAt:now/1000+1_000};
const codex={primary,secondary:weekly,credits,limitId:"codex",planType:"plus"};
const limits={accountId:"fixture-account",ordinaryUsageAllowed:true,rateLimitsByLimitId:{codex}};
const sample={account:identity,limits,profileSha256,observedAtMs:now};
const owner=readCodexOwner(sample,binding);
const grant:CodexQualificationApproval={reference:"p41-test-authority",instanceId:"p41-local-123456789abc",...owner,
  ownerBinding:binding,plan:"plus",model:"fixture-model",limitId:"codex",businessDate:"2026-12-12",
  validUntilMs:now+600_000,dailyCalls:3,tokensPerAttempt:6000,headroomPercent:0};

test("P4.1.2 official route identity preserves the separate usage account pin and both Plus windows",()=>{
  const verified=verifyCodexUsage(sample,grant,now);
  assert.equal(verified.fiveHour.remaining,81);
  assert.equal(verified.weekly.remaining,80);
  const workspace={...binding,scope:{kind:"workspace",name:"Learning"} as const};
  const named={...sample,account:{...identity,account:{...identity.account,workspaceName:"Learning"}}};
  assert.equal(verifyCodexUsage(named,{...grant,...readCodexOwner(named,workspace),ownerBinding:workspace,plan:"plus"},now).weekly.remaining,80);
  assert.throws(()=>readCodexOwner(sample,workspace),/SCOPE_UNVERIFIED/);
});

test("P4.1.2 account or workspace substitution and unsupported identity shapes fail closed",()=>{
  function rejectIdentity(override:Partial<typeof sample>,pattern=/ACCOUNT_MISMATCH/) {
    assert.throws(()=>verifyCodexUsage({...sample,...override},grant,now),pattern);
  }
  rejectIdentity({profileSha256:"2".repeat(64)});
  rejectIdentity({limits:{...limits,accountId:"other"}});
  rejectIdentity({account:{...identity,workspaceRouting:{...identity.workspaceRouting,backendOrigin:"https://example.invalid"}}});
  rejectIdentity({account:{...identity,workspaceRouting:{...identity.workspaceRouting,chatgptAccountId:"other"}},limits:{...limits,accountId:"other"}});
  rejectIdentity({account:{...identity,account:{...identity.account,email:"other@example.invalid"}}});
  rejectIdentity({account:{...identity,account:{...identity.account,workspaceName:"Other"}}},/SCOPE_UNVERIFIED/);
  assert.throws(()=>verifyCodexUsage({...sample,account:{...identity,userId:"legacy-user"}},grant,now),/ACCOUNT_MISMATCH/);
  assert.throws(()=>verifyCodexUsage({...sample,account:{...identity,workspaceRouting:undefined}},grant,now),/ACCOUNT_MISMATCH/);
});

test("P4.1.2 invalid Plus windows or paid capacity cannot qualify an official execution",()=>{
  const replace=(replacement:Partial<typeof codex>)=>({...sample,limits:{...limits,rateLimitsByLimitId:{codex:{...codex,...replacement}}}});
  assert.throws(()=>verifyCodexUsage(replace({primary:{...primary,windowDurationMins:10080}}),grant,now),/USAGE_UNVERIFIED/);
  assert.throws(()=>verifyCodexUsage(replace({credits:{...credits,hasCredits:true,balance:"15"}}),grant,now),/PAID_ROUTE_UNVERIFIED/);
  assert.throws(()=>checkCodexLiveAuthorization(grant,now),/INCLUDED_ONLY_UNPROVEN/);
  const approval:CodexQualificationApproval={...grant,liveAuthorization:{
    ownerApprovedSingleVideo:true,accountSha256:grant.accountSha256,usageAccountSha256:grant.usageAccountSha256,
    approvalReference:grant.reference,zeroCredits:true,autoReloadDisabled:true,paidResetDisabled:true,settingsFixedUntilMs:grant.validUntilMs,
  }};
  checkCodexLiveAuthorization(approval,now);
  assert.throws(()=>checkCodexLiveAuthorization({...approval,reference:"different"},now),/INCLUDED_ONLY_UNPROVEN/);
  assert.throws(()=>checkCodexLiveAuthorization(approval,grant.validUntilMs),/INCLUDED_ONLY_UNPROVEN/);
});

const completed=[
  {type:"thread.started",thread_id:"synthetic-thread"},{type:"turn.started"},
  {type:"item.completed",item:{type:"agent_message",id:"answer",text:"fixture draft"}},
  {type:"turn.completed",usage:{input_tokens:73,cached_input_tokens:10,output_tokens:5}},
];
const jsonl=(rows:unknown[])=>rows.map(row=>JSON.stringify(row)).join("\n");

test("P4.1.2 non-interactive JSONL rejects tool activity, malformed usage, incomplete or repeated turns",()=>{
  const parse=(rows:unknown[])=>parseCodexExec(jsonl(rows),grant.model);
  assert.deepEqual(parse(completed),{model:grant.model,inputTokens:73,outputTokens:5,cachedInputTokens:10,text:"fixture draft"});
  const historical=parse([...completed.slice(0,-1),{type:"turn.completed",usage:{input_tokens:16868,cached_input_tokens:13952,output_tokens:14}}]);
  assert.equal(historical.inputTokens+historical.outputTokens,16882);
  assert.equal(historical.inputTokens+historical.outputTokens-historical.cachedInputTokens!,2930);
  assert.deepEqual(codexMonitoringBudget(grant),{perAttempt:6000,perVideo:18000});
  assert.throws(()=>codexMonitoringBudget({...grant,tokensPerAttempt:16882}),/APPROVAL_INVALID/);
  assert.throws(()=>parse([...completed.slice(0,-1),{type:"turn.completed",usage:{input_tokens:2,cached_input_tokens:3,output_tokens:1}}]),/RESULT_UNKNOWN/);
  assert.throws(()=>parse(completed.slice(0,-1)),/RESULT_UNKNOWN/);
  assert.throws(()=>parse([...completed,{type:"turn.started"}]),/RESULT_UNKNOWN/);
  assert.throws(()=>parse([...completed.slice(0,2),{type:"item.completed",item:{type:"mcp_tool_call"}},...completed.slice(2)]),/RESULT_UNKNOWN/);
  assert.throws(()=>parse([...completed.slice(0,-1),{type:"turn.completed",usage:{input_tokens:4}}]),/RESULT_UNKNOWN/);
});

test("P4.1.2 launches the official CLI contract through a disposable Node stand-in and validates the dispatch gate",async()=>{
  const cwd=await mkdtemp(join(tmpdir(),"codepilot-codex-exec-fixture-"));
  try{
    const source=[
      'const fs=require("node:fs"); const assert=require("node:assert/strict");',
      'assert.deepEqual(process.argv.slice(2),'+JSON.stringify(codexExecArgs(grant.model).slice(1))+');',
      'assert.equal(fs.readFileSync(0,"utf8"),"fixture prompt");',
      'assert.equal(process.env.OPENAI_API_KEY,undefined);',
      'process.stdout.write('+JSON.stringify(jsonl(completed))+');',
    ].join("\n");
    await writeFile(join(cwd,"exec"),source,{flag:"wx"});
    let gateCalls=0;
    const input={intentId:"3".repeat(64),model:grant.model,prompt:"fixture prompt",tokenTarget:6000,
      initial:true,deadlineMs:Date.now()+5000,signal:new AbortController().signal};
    assert.throws(()=>launchCodexExec(process.execPath,cwd,{},input),/INTENT_REFUSED/);
    assert.throws(()=>launchCodexExec(process.execPath,cwd,{},{...input,beforeDispatch(){throw Error("STALE_FENCE");}}),/STALE_FENCE/);
    const result=await launchCodexExec(process.execPath,cwd,{},{...input,beforeDispatch(){gateCalls++;}});
    assert.equal(gateCalls,1);
    assert.equal(result.text,"fixture draft");
  }finally{await rm(cwd,{recursive:true,force:true});}
});

test("P4.1.2 permits bootstrap account notification and rejects changes after the first identity read",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"codepilot-app-server-fixture-"));
  const instanceId="p41-local-123456789abc",home=join(dir,instanceId,"codex-home");
  try{
    await mkdir(home,{recursive:true});
    const writeMock=async(withChange:boolean)=>{
      const source=[
        'const rl=require("node:readline").createInterface({input:process.stdin});',
        'const send=value=>console.log(JSON.stringify(value));',
        'rl.on("line",line=>{const msg=JSON.parse(line);',
        'if(msg.id===1)send({id:1,result:{}});',
        'if(msg.id===2)send({method:"account/updated",params:{authMode:"chatgpt",planType:"plus"}});',
        'if(msg.id===3&&'+withChange+')send({method:"account/updated",params:{authMode:"chatgpt",planType:"plus"}});',
        'if(msg.id===2||msg.id===4)send({id:msg.id,result:{account:{type:"chatgpt",planType:"plus"}}});',
        'if(msg.id===3)send({id:3,result:{ordinaryUsageAllowed:true}});',
        '});',
      ].join("\n");
      await writeFile(join(home,"app-server"),source);
    };
    const executable=process.execPath,executableSha256=createHash("sha256").update(await readFile(executable)).digest("hex");
    await writeMock(false);
    const transport=await openCodexAccountStdio({instanceId,home,executable,executableSha256});
    const snapshot=await transport.readUsage();
    assert.deepEqual(snapshot.account,{account:{type:"chatgpt",planType:"plus"}});
    await assert.rejects(transport.run({intentId:"3".repeat(64),model:"fixture",prompt:"fixture",tokenTarget:6000,
      initial:true,deadlineMs:Date.now()+3000,signal:new AbortController().signal}),/INCLUDED_ONLY_UNPROVEN/);
    await writeMock(true);
    await assert.rejects(transport.readUsage(),/ACCOUNT_MISMATCH/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("P4.1.4 official subtitles use the lease-bound transcript and the review draft",async()=>{
  const media="a".repeat(64),transcript="b".repeat(64),subtitle="c".repeat(64);
  const rows=[{start_ms:0,end_ms:2000,text:"Students can borrow books."}];
  const input:SkillExecutionInput={
    intent:{id:"d".repeat(64),jobId:"fixture-job",runId:"fixture-run",stage:"SUBTITLE_REVIEW",fence:2,
      inputDigest:"e".repeat(64),skillDigest:"f".repeat(64),deadlineMs:now+60000,providerId:"codex-chatgpt-staging"},
    source:{videoId:"Fixture0001",channelId:"fixture-source",title:"fixture",evidenceSha256:"e".repeat(64),
      publishedAtMs:now,precision:"ACTUAL",playback:"VOD",provenanceVerified:true},
    checkpoint:{hashes:{media,subtitle},v3_transcript_path:"ASR",v3_full_asr:{sha256:transcript}},
    async readArtifact(sha){if(sha===subtitle)return Buffer.from("fixture draft");assert.equal(sha,transcript);
      return Buffer.from(JSON.stringify({media_sha256:media,segments:rows}));},
  };
  assert.deepEqual(await readCodexSubtitleInput(input),{transcript:"ASR",segments:rows,draft:"fixture draft"});
  await assert.rejects(readCodexSubtitleInput({...input,checkpoint:{...input.checkpoint,hashes:{media:"0".repeat(64),subtitle}}}),
    /INPUT_MISSING/);
});
