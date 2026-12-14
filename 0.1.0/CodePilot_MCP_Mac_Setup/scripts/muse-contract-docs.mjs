import {readFileSync,writeFileSync} from "node:fs";
import {BBC_AGENT_CONTRACT_VERSION,BBC_QUALITY_POLICY_V2,subtitleCoverageFields,subtitleRecoveryPlan,SUBTITLE_DECISION_GUIDANCE} from "../dist/workflows/bbc-quality.js";
import {SEMANTIC_REVIEW_SCHEMA,SEMANTIC_REVIEW_DISPOSITION} from "../dist/muse/completion.js";
import {executionRecovery} from "../dist/muse/execution.js";
const start="<!-- BEGIN GENERATED AGENT CONTRACT -->",end="<!-- END GENERATED AGENT CONTRACT -->";
const plan=subtitleRecoveryPlan(["DECISION_DEPENDENCY_MISMATCH"]),transient=executionRecovery("BBC_COORDINATOR_UNAVAILABLE");
const quote=x=>String.fromCharCode(96)+x+String.fromCharCode(96);
const fields=publisher=>subtitleCoverageFields(publisher).map(quote).join(", ");
const block=[start,"## Generated Agent Contract","",
  "Contract: "+quote(BBC_AGENT_CONTRACT_VERSION)+"; quality policy: "+quote(BBC_QUALITY_POLICY_V2)+".",
  "- ASR coverage: "+fields(false)+".",
  "- Publisher coverage: "+fields(true)+".",
  "- "+SUBTITLE_DECISION_GUIDANCE,
  "- For ASR, translation and learning, obtain yt_semantic_review_template for the exact current registered candidate. Combine all review_draft pages with matching hashes. Schema: "+quote(SEMANTIC_REVIEW_SCHEMA)+". Fill context_review, row disposition ("+quote(SEMANTIC_REVIEW_DISPOSITION)+" only after actual review) and rationale. Never use decision as a row field; never submit unreviewed drafts.",
  "- Decision repair budget: "+plan.contract_repair_attempt_budget+"; targeted ASR budget: "+plan.targeted_asr_attempt_budget+"; transient retry budget: "+transient.retry_budget+". These are agent instructions except existing server-enforced targeted limits. "+plan.guidance,
  "- "+transient.guidance,
  "- Before each run, read yt_worker_status and yt_skill_manifest. Compare contract_version and skill_manifest_sha256 with cached values, download and verify every changed file before using it. Do not assume latest main is the running revision. Null revisions are unknown; publisher_revision is reported by the publication receipt, not guessed from the Coordinator. Compatibility is scoped to the worker claim contract; it does not attest all publication tools.",
  "- A correction is allowed once per job; complete the reviewed correction set before registering it. Classification completion requires reason. Publisher translation review uses the publisher gate review SHA as transcript hash. Hold unresolved major or accumulated material errors; minor residual errors need evidence and no material learning impact.",
  end].join("\n");
const check=process.argv[2]==="--check";
if(process.argv.length!==3||!["--check","--write"].includes(process.argv[2]))throw Error("MUSE_CONTRACT_DOCS_USAGE");
for(const file of ["MUSE.md","SKILL.md"]){
  const url=new URL("../skills/bbc-news-pipeline/"+file,import.meta.url);
  const old=readFileSync(url,"utf8").replace(/\r\n/g,"\n");
  const i=old.indexOf(start),j=old.indexOf(end);
  if((i<0)!==(j<0)||i>=0&&(j<i||old.indexOf(start,i+1)>=0||old.indexOf(end,j+1)>=0))throw Error("MUSE_CONTRACT_MARKERS_INVALID:"+file);
  const legacy=old.indexOf("## Contract-driven review drafts (P0.4.1)");
  const next=i>=0?old.slice(0,i)+block+old.slice(j+end.length):old.slice(0,legacy>=0?legacy:old.length).trimEnd()+"\n\n"+block+"\n";
  if(check&&old!==next)throw Error("MUSE_CONTRACT_DOCS_DRIFT:"+file);
  if(!check)writeFileSync(url,next);
}
console.log("MUSE_CONTRACT_DOCS_"+(check?"PASS":"GENERATED"));
