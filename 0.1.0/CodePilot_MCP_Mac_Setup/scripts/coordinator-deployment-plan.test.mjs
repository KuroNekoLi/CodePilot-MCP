import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {decide,previousRun,makeReceipt,validReceipt,artifactName,plan,record} from "./coordinator-deployment-plan.mjs";
const before="a".repeat(40), current="b".repeat(40), hash="c".repeat(64);
const previous={id:100,run_attempt:1,head_sha:before,head_branch:"main",event:"push",status:"completed",conclusion:"success"};
const run={id:101,head_sha:current,head_branch:"main",event:"push",status:"in_progress"};
const receipt=makeReceipt({commit:before,fingerprint:hash,image:"ghcr.io/kuronekoli/codepilot-coordinator@sha256:"+"d".repeat(64),revision:before,runId:"100",runAttempt:"1",verifiedRunId:"100",result:"deployed"});
const input={event:"push",before,currentFingerprint:hash,previous,receipt};
test("unrelated changes skip only with verified predecessor image",()=>{
  assert.equal(decide(input).decision,"skip");
  assert.equal(decide({...input,currentFingerprint:"e".repeat(64)}).reason,"build_fingerprint_changed");
  assert.equal(decide({...input,event:"workflow_dispatch"}).decision,"process");
  assert.equal(decide({...input,event:"pull_request"}).decision,"process");
  assert.equal(decide({...input,receipt:null}).decision,"process");
  assert.equal(decide({...input,previous:null}).decision,"process");
  assert.equal(decide({...input,before:current}).decision,"process");
});
test("unverified, malformed, wrong attempt or wrong repository image fails closed",()=>{
  for(const patch of [{commit:current},{fingerprint:"bad"},{image:"attacker/image@sha256:"+"d".repeat(64)},{run_id:"99"},{run_attempt:"2"},{verified_run_id:"99"},{result:"published"}]){
    assert.equal(decide({...input,receipt:{...receipt,...patch}}).decision,"process");
  }
  assert.throws(()=>makeReceipt({}),/Invalid/);
});
test("missing, stale, failed, cancelled or superseded previous deployment does not skip",()=>{
  assert.equal(previousRun([run,previous],"101",before),previous);
  for(const patch of [{status:"in_progress"},{conclusion:"failure"},{conclusion:"cancelled"},{head_sha:current}]){
    assert.equal(previousRun([run,{...previous,...patch}],"101",before),null);
  }
  assert.equal(previousRun([run,{...previous,id:99,head_sha:"f".repeat(40)},previous],"101",before),null);
  assert.equal(previousRun([previous],"101",before),null);
  assert.equal(previousRun([run,previous],"101","0".repeat(40)),null);
  assert.equal(previousRun([run,{...previous,id:99,event:"pull_request"},previous],"101",before),previous);
});
test("receipt can propagate verified origin across unrelated commits and reruns are isolated",()=>{
  const propagated=makeReceipt({commit:current,fingerprint:hash,image:receipt.image,revision:before,runId:"101",runAttempt:"2",verifiedRunId:"100",result:"unchanged"});
  assert.ok(validReceipt(propagated,{head_sha:current,id:101,run_attempt:2}));
  assert.equal(validReceipt(propagated,{head_sha:current,id:101,run_attempt:1}),false);
  assert.equal(artifactName(2),"coordinator-deployment-receipt-2");
});

test("plan emits valid chained receipt and GitHub outputs; unavailable artifact falls back safely",()=>{
  const dir=mkdtempSync(join(tmpdir(),"coordinator-plan-test-"));
  try{
    const env={GITHUB_SHA:current,GITHUB_EVENT_NAME:"push",GITHUB_REF:"refs/heads/main",GITHUB_RUN_ID:"101",GITHUB_RUN_ATTEMPT:"1",GITHUB_REPOSITORY:"owner/repo",GITHUB_EVENT_PATH:join(dir,"event.json"),GITHUB_OUTPUT:join(dir,"output"),GITHUB_STEP_SUMMARY:join(dir,"summary"),RUNNER_TEMP:dir,COORDINATOR_BUILD_EPOCH:"test-epoch"};
    writeFileSync(env.GITHUB_EVENT_PATH,JSON.stringify({before}));
    const calls=[];
    const query=(...args)=>{
      calls.push(args);
      if(args[0]==="api")return JSON.stringify({workflow_runs:[run,previous]});
      assert.deepEqual(args.slice(0,6),["run","download","100","--repo","owner/repo","--name"]);
      assert.equal(args[6],"coordinator-deployment-receipt-1");
      writeFileSync(join(args[8],"coordinator-deployment-receipt.json"),JSON.stringify(receipt));
      return "";
    };
    const computeFingerprint=opts=>{assert.deepEqual(opts,{ref:current,epoch:"test-epoch"});return hash;};
    plan(env,{query,computeFingerprint});
    assert.equal(calls.length,2);
    assert.match(readFileSync(env.GITHUB_OUTPUT,"utf8"),/decision=skip\nreason=verified_image_unchanged/);
    const propagated=JSON.parse(readFileSync(join(dir,"coordinator-deployment-receipt.json"),"utf8"));
    assert.equal(propagated.commit,current);
    assert.equal(propagated.verified_run_id,"100");
    assert.equal(propagated.result,"unchanged");
    writeFileSync(env.GITHUB_OUTPUT,"");
    rmSync(join(dir,"coordinator-deployment-receipt.json"));
    plan(env,{query:()=>{throw Error("receipt expired");},computeFingerprint});
    assert.match(readFileSync(env.GITHUB_OUTPUT,"utf8"),/decision=process\nreason=receipt_unavailable/);
    assert.throws(()=>readFileSync(join(dir,"coordinator-deployment-receipt.json")),/ENOENT/);
    record({...env,IMAGE:receipt.image,REVISION:before,FINGERPRINT:hash});
    const deployed=JSON.parse(readFileSync(join(dir,"coordinator-deployment-receipt.json"),"utf8"));
    assert.equal(deployed.result,"deployed");
    assert.equal(deployed.verified_run_id,"101");
  }finally{rmSync(dir,{recursive:true,force:true});}
});
