import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint } from "./coordinator-build-fingerprint.mjs";

const sha = /^[a-f0-9]{40}$/;
const fp = /^[a-f0-9]{64}$/;
const image = /^ghcr\.io\/kuronekoli\/codepilot-coordinator@sha256:[a-f0-9]{64}$/;
const id = /^[1-9][0-9]*$/;
const events = new Set(["push", "workflow_dispatch"]);
export const artifactName = attempt => "coordinator-deployment-receipt-" + attempt;
const validId = n => typeof n === "string" && id.test(n);

export function validReceipt(receipt, run) {
  return receipt?.version === 1 &&
    sha.test(receipt.commit ?? "") && receipt.commit === run.head_sha &&
    fp.test(receipt.fingerprint ?? "") &&
    image.test(receipt.image ?? "") && sha.test(receipt.image_revision ?? "") &&
    validId(receipt.run_id) && receipt.run_id === String(run.id) &&
    validId(receipt.run_attempt) && receipt.run_attempt === String(run.run_attempt) &&
    validId(receipt.verified_run_id) &&
    ["deployed", "unchanged"].includes(receipt.result) &&
    (receipt.result !== "deployed" || receipt.verified_run_id === receipt.run_id);
}

// Require the immediate predecessor and its latest preceding workflow run.
// Do not infer that an image was deployed merely because its registry tag exists.
export function previousRun(runs, currentId, before) {
  if (!sha.test(before ?? "") || /^0+$/.test(before)) return null;
  const i = runs.findIndex(r => String(r.id) === currentId);
  if (i < 0) return null;
  const previous = runs.slice(i + 1).find(r => events.has(r.event) && r.head_branch === "main");
  return previous?.head_sha === before && previous.status === "completed" &&
    previous.conclusion === "success" && validId(String(previous.run_attempt)) ? previous : null;
}

export function decide({event, before, currentFingerprint, previous, receipt}) {
  if (event !== "push") return {decision:"process", reason:"manual_or_pr"};
  if (!previous || previous.head_sha !== before || !validReceipt(receipt, previous))
    return {decision:"process", reason:"no_verified_predecessor"};
  if (receipt.fingerprint !== currentFingerprint)
    return {decision:"process", reason:"build_fingerprint_changed"};
  return {decision:"process", reason:"unchanged_requires_live_host_verification", receipt};
}

export function makeReceipt({commit, fingerprint, image: imageRef, revision, runId, runAttempt, verifiedRunId, result}) {
  const receipt={version:1,commit,fingerprint,image:imageRef,image_revision:revision,run_id:runId,run_attempt:runAttempt,verified_run_id:verifiedRunId,result};
  if (!validReceipt(receipt,{head_sha:commit,id:runId,run_attempt:runAttempt})) throw Error("Invalid Coordinator deployment receipt");
  return receipt;
}

const gh = (...args) => execFileSync("gh", args, {encoding:"utf8", maxBuffer:4*1024*1024, timeout:30000, stdio:["ignore","pipe","pipe"]});
export function plan(env, {query=gh, computeFingerprint=fingerprint}={}) {
  const commit=env.GITHUB_SHA;
  const currentFingerprint=computeFingerprint({ref:commit,epoch:env.COORDINATOR_BUILD_EPOCH??""});
  let result={decision:"process",reason:"manual_or_pr"};
  if(env.GITHUB_EVENT_NAME==="push"){
    result={decision:"process",reason:"no_verified_predecessor"};
    const before=JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,"utf8")).before;
    // Only trusted main-branch push or manual receipts from this same workflow/repository are considered.
    if(env.GITHUB_REF==="refs/heads/main" && sha.test(before??"") && !/^0+$/.test(before)){
      let directory;
      try {
        const runs=JSON.parse(query("api","repos/"+env.GITHUB_REPOSITORY+"/actions/workflows/coordinator-cicd.yml/runs?branch=main&per_page=50")).workflow_runs;
        const previous=previousRun(runs,env.GITHUB_RUN_ID,before);
        if(previous){
          directory=mkdtempSync(join(tmpdir(),"coordinator-receipt-"));
          query("run","download",String(previous.id),"--repo",env.GITHUB_REPOSITORY,"--name",artifactName(previous.run_attempt),"--dir",directory);
          const receipt=JSON.parse(readFileSync(join(directory,"coordinator-deployment-receipt.json"),"utf8"));
          result=decide({event:"push",before,currentFingerprint,previous,receipt});
        }
      } catch {
        // Unknown or expired receipt is not proof of deployment. Use normal verified path.
        result={decision:"process",reason:"receipt_unavailable"};
      } finally { if(directory)rmSync(directory,{recursive:true,force:true}); }
    }
  }
  if(result.decision==="skip"){
    const r=result.receipt;
    const next=makeReceipt({commit,fingerprint:currentFingerprint,image:r.image,revision:r.image_revision,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT,verifiedRunId:r.verified_run_id,result:"unchanged"});
    writeFileSync(join(env.RUNNER_TEMP,"coordinator-deployment-receipt.json"),JSON.stringify(next,null,2)+"\n");
  }
  appendFileSync(env.GITHUB_OUTPUT,"decision="+result.decision+"\nreason="+result.reason+"\nfingerprint="+currentFingerprint+"\n");
  appendFileSync(env.GITHUB_STEP_SUMMARY,"### Coordinator deployment decision\n- Decision: "+result.decision+"\n- Reason: "+result.reason+"\n- Build fingerprint: `"+currentFingerprint+"`\n");
  console.log("Coordinator deployment decision:",result.decision,result.reason);
}

export function record(env){
  const receipt=makeReceipt({commit:env.GITHUB_SHA,fingerprint:env.FINGERPRINT,image:env.IMAGE,revision:env.REVISION,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT,verifiedRunId:env.GITHUB_RUN_ID,result:"deployed"});
  writeFileSync(join(env.RUNNER_TEMP,"coordinator-deployment-receipt.json"),JSON.stringify(receipt,null,2)+"\n");
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]==="plan")plan(process.env);
  else if(process.argv[2]==="record")record(process.env);
  else throw Error("Usage: coordinator-deployment-plan.mjs plan|record");
}
