import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {appendFileSync,writeFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {resolve,join} from "node:path";

export const platforms=["macos-latest","windows-2022"];
const root=fileURLToPath(new URL("../../..",import.meta.url));
const prefix="0.1.0/CodePilot_MCP_Mac_Setup/";
const workflow=".github/workflows/coordinator-cicd.yml";
const policy=prefix+"scripts/runtime-verification-plan.mjs";
const policyTest=prefix+"scripts/runtime-verification-plan.test.mjs";
const bootstrapSha="1320cbef07570e159f87a971015e5c1ab5b128fa";
const bootstrapRun=48774207163;
export const maxAgeMs=72*60*60*1000;
const sha=/^[a-f0-9]{40}$/;
const digest=/^[a-f0-9]{64}$/;
// Deliberately narrow audited exclusions. Unknown additions/changes invalidate both platforms.
// Native runtime compiles all TypeScript; do not exclude any src, package or native files.
const excluded=new Set([
  ".github/workflows/publisher-cicd.yml",
  ".github/workflows/runtime-base-candidate.yml",
  ".github/workflows/runtime-service-candidate.yml",
  ".github/workflows/runtime-delta-candidate.yml",
  ...[
    "Dockerfile.coordinator","Dockerfile.publisher","Dockerfile.runtime-base",
    "runtime-base-upstream.lock.json","runtime-base.lock.json",
    "docs/SHARED_RUNTIME_BASE_V2.md","docs/FIREBASE_PUBLISHER_V6.md","docs/CICD_ARCHITECTURE_V3.md",
    "scripts/coordinator-image-release.sh","scripts/coordinator-image-release.test.sh",
    "scripts/publisher-image-release.sh","scripts/runtime-base-contract.test.mjs",
    "scripts/runtime-layer-delta.mjs","scripts/runtime-layer-delta.test.mjs",
    "scripts/runtime-delta-oci-benchmark.mjs","scripts/publisher-activation-preflight-test.py",
    "scripts/publisher-activation-preflight.py","scripts/publisher-first-activation-test.py",
    "scripts/publisher-legacy-overlay.py"
  ].map(x=>prefix+x)
]);
const git=(repo,...args)=>execFileSync("git",args,{cwd:repo,encoding:"utf8",maxBuffer:32*1024*1024,stdio:["ignore","pipe","pipe"]});
const hash=s=>createHash("sha256").update(s).digest("hex");

export function runtimeContract(source) {
  const normalized=source.replace(/\r\n/g,"\n");
  const m=normalized.match(/^  verify-runtime:\n([\s\S]*?)(?=^  [a-z][a-z0-9-]*:\s*$|(?![\s\S]))/m);
  if(!m) throw Error("Runtime job not found");
  const head=normalized.slice(0,normalized.indexOf("\njobs:\n"));
  if(!head.includes("\npermissions:\n")||!head.includes("\ndefaults:\n"))throw Error("Unsupported workflow structure");
  // Keep global settings after triggers, including defaults/permissions/concurrency.
  const globals=head.slice(head.indexOf("\npermissions:\n"));
  const job=m[1]
    .replace(/^    needs: plan-runtime\n    if: needs\.plan-runtime\.outputs\.required_count != '0'\n/m,"")
    .replace(/^        os: \$\{\{ fromJSON\(needs\.plan-runtime\.outputs\.matrix\) \}\}$/m,"        os: [macos-latest, windows-2022]");
  if(!job.includes("        os: [macos-latest, windows-2022]")||!job.includes("    runs-on: ${{ matrix.os }}"))throw Error("Unsupported runtime matrix");
  return globals+"\n"+job.trimEnd()+"\n";
}
export function fingerprint(ref,platform,repo=root) {
  if(!platforms.includes(platform)||!sha.test(ref))throw Error("Invalid runtime fingerprint input");
  const rows=git(repo,"ls-tree","-rz","--full-tree",ref).split("\0").filter(Boolean);
  const policyRows=[];
  const inputRows=[];
  for(const row of rows){
    const path=row.slice(row.indexOf("\t")+1);
    if(path===policy||path===policyTest){policyRows.push(row);continue;}
    if(path===workflow||excluded.has(path))continue;
    inputRows.push(row);
  }
  const contract=runtimeContract(git(repo,"show",ref+":"+workflow));
  return {fingerprint:hash(JSON.stringify(["runtime-v3",platform,contract,inputRows])),policy:hash(JSON.stringify(policyRows)),legacy:policyRows.length===0};
}
function ancestor(repo,old,ref){
  try{git(repo,"merge-base","--is-ancestor",old,ref);return true;}catch{return false;}
}
export function validRun(run,repository,now){
  return run?.event==="push"&&run.head_branch==="main"&&run.status==="completed"&&run.conclusion==="success"&&
    run.path===workflow&&run.head_repository?.full_name===repository&&run.repository?.full_name===repository&&
    sha.test(run.head_sha??"")&&Number.isSafeInteger(run.id)&&run.id>0&&Number.isSafeInteger(run.run_attempt)&&run.run_attempt>0&&
    Number.isFinite(Date.parse(run.updated_at))&&now-Date.parse(run.updated_at)>=0&&now-Date.parse(run.updated_at)<=maxAgeMs;
}
const requiredSteps=["Verify native runtime build, launcher and automatic-update contract","Verify Agent Intelligence and Code Intelligence","Verify Git operations in isolated synthetic repositories","Verify governance, authentication and secret review"];
export function validJob(job,run,platform,now){
  const finished=Date.parse(job?.completed_at);
  return job?.name==="verify-runtime ("+platform+")"&&job.status==="completed"&&job.conclusion==="success"&&
    job.run_id===run.id&&job.head_sha===run.head_sha&&Number.isSafeInteger(job.id)&&job.id>0&&
    Number.isFinite(finished)&&now-finished>=0&&now-finished<=maxAgeMs&&
    Array.isArray(job.steps)&&requiredSteps.every(name=>job.steps.some(s=>s.name===name&&s.status==="completed"&&s.conclusion==="success"));
}
export function sameInputs(current,previous,run){
  return current.fingerprint===previous.fingerprint&&
    (current.policy===previous.policy|| (previous.legacy&&run.id===bootstrapRun&&run.head_sha===bootstrapSha&&run.run_attempt===1));
}
export function planVerification({ref,event,repository,now=Date.now(),getFingerprint=fingerprint,isAncestor=ancestor,query,repo=root}){
  const evidence={schema:1,commit:ref,platforms:platforms.map(platform=>({platform,mode:"fresh",reason:"no_valid_receipt"}))};
  if(!sha.test(ref))throw Error("Invalid current commit");
  if(!["push","pull_request"].includes(event)||repository!=="KuroNekoLi/CodePilot-MCP")return evidence;
  try{
    const current=Object.fromEntries(platforms.map(p=>[p,getFingerprint(ref,p,repo)]));
    const runs=query("repos/"+repository+"/actions/workflows/coordinator-cicd.yml/runs?branch=main&event=push&status=success&per_page=50").workflow_runs;
    if(!Array.isArray(runs))throw Error("Invalid workflow runs");
    for(const run of runs){
      if(!validRun(run,repository,now)||run.head_sha===ref||!isAncestor(repo,run.head_sha,ref))continue;
      const matched=evidence.platforms.filter(e=>e.mode==="fresh"&&sameInputs(current[e.platform],getFingerprint(run.head_sha,e.platform,repo),run));
      if(!matched.length)continue;
      const jobs=query("repos/"+repository+"/actions/runs/"+run.id+"/attempts/"+run.run_attempt+"/jobs?per_page=100").jobs;
      if(!Array.isArray(jobs))throw Error("Invalid jobs");
      for(const e of matched){
        const j=jobs.find(job=>validJob(job,run,e.platform,now));
        if(j)Object.assign(e,{mode:"reused",reason:"trusted_main_native_job",fingerprint:current[e.platform].fingerprint,sourceCommit:run.head_sha,runId:run.id,runAttempt:run.run_attempt,jobId:j.id,completedAt:j.completed_at});
      }
      if(evidence.platforms.every(e=>e.mode==="reused"))break;
    }
  }catch(e){
    console.error("Runtime evidence unavailable; run full matrix:",e.message);
    return {...evidence,platforms:platforms.map(platform=>({platform,mode:"fresh",reason:"evidence_unavailable"}))};
  }
  return evidence;
}
export function gate(evidence,{ref,planResult,matrixResult,now=Date.now()}){
  if(planResult!=="success"||evidence?.schema!==1||evidence.commit!==ref||!sha.test(ref)||!Array.isArray(evidence.platforms)||evidence.platforms.length!==2)throw Error("Invalid runtime verification plan");
  for(const p of platforms){
    const matches=evidence.platforms.filter(e=>e.platform===p);
    if(matches.length!==1)throw Error("Missing or duplicate platform");
    const e=matches[0];
    if(e.mode==="fresh")continue;
    const completed=Date.parse(e.completedAt);
    if(e.mode!=="reused"||e.reason!=="trusted_main_native_job"||!sha.test(e.sourceCommit??"")||!digest.test(e.fingerprint??"")||
      ![e.runId,e.runAttempt,e.jobId].every(x=>Number.isSafeInteger(x)&&x>0)||!Number.isFinite(completed)||now-completed<0||now-completed>maxAgeMs)throw Error("Invalid reused runtime evidence");
  }
  const fresh=evidence.platforms.filter(e=>e.mode==="fresh");
  if(matrixResult!==(fresh.length?"success":"skipped"))throw Error("Required native verification did not succeed");
  return {...evidence,gate:"PASS",matrixResult};
}
const gh=endpoint=>JSON.parse(execFileSync("gh",["api",endpoint],{encoding:"utf8",timeout:20000,maxBuffer:16*1024*1024,stdio:["ignore","pipe","pipe"]}));
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const env=process.env;
  if(process.argv[2]==="plan"){
    const evidence=planVerification({ref:env.GITHUB_SHA,event:env.GITHUB_EVENT_NAME,repository:env.GITHUB_REPOSITORY,query:gh});
    const matrix=evidence.platforms.filter(e=>e.mode==="fresh").map(e=>e.platform);
    appendFileSync(env.GITHUB_OUTPUT,"matrix="+JSON.stringify(matrix)+"\nrequired_count="+matrix.length+"\nevidence="+JSON.stringify(evidence)+"\n");
    console.log(JSON.stringify(evidence,null,2));
  }else if(process.argv[2]==="gate"){
    const receipt=gate(JSON.parse(env.EVIDENCE||"null"),{ref:env.GITHUB_SHA,planResult:env.PLAN_RESULT,matrixResult:env.MATRIX_RESULT});
    writeFileSync(join(env.RUNNER_TEMP,"runtime-verification-evidence.json"),JSON.stringify(receipt,null,2)+"\n");
    console.log(JSON.stringify(receipt,null,2));
  }else throw Error("Usage: runtime-verification-plan.mjs plan|gate");
}
