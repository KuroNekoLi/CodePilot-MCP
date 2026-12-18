import { relationReviewPreview, reviewRelation, type RelationReview } from "./memory/relationships/store.js";
import { discoverOracleProfile } from "./oracle/profile.js";
import {startTrustUi} from "./trust/local-ui.js";
import {discoverTrustAccounts} from "./trust/connected-accounts.js";
import {centralTrust} from "./trust/manager.js";
import {spawn} from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { approveProjectRegistration, denyProjectRegistration, getRegistrationRequest, listApprovedProjects } from "./workspace/registry.js";
import { approvePatch, getPatchPreview } from "./patch/proposals.js";
import { approveRun, getRunPreview } from "./runner/docker-runner.js";
import { getHealth } from "./health.js";
import { validateMemories } from "./memory/evidence/freshness.js";
import { manageEmbeddings } from "./memory/embedding/maintenance.js";
import { repairLegacyIndex, backfillLexicalIndex, importMemoryAliases, readLexicalIndexStatus } from "./memory/retrieval/maintenance.js";
import { memoryHealth, stageRecovery } from "./memory/safety.js";
import { memoryReviewDigest, backupMemoryDatabase, getMemoryCandidate, getMemoryForReview, reviewMemory } from "./memory/decisions.js";
import { closeSharedMemoryRuntime } from "./memory/shared/client-runtime.js";
import { approveChangeSet, applyApprovedChangeSet, getChangeSetPreview } from "./patch/change-sets.js";
import { applyGitCommit, applyGitStage, getGitCommitPreview, getGitStagePreview } from "./git/workflow.js";

async function main(args: string[]): Promise<void> {
  const [group, command, value] = args;
  if(group==="trust"){
   if(command==="status"){process.stdout.write(JSON.stringify(centralTrust.query(),null,2)+"\n");return;}
   if(command==="revoke"){centralTrust.revoke();process.stdout.write("Central authorization revoked.\n");return;}
   if(command==="stop"){centralTrust.emergencyStop();process.stdout.write("Emergency Stop persisted.\n");return;}
   if(command!=="ui")throw Error("Usage: npm run cli -- trust ui|status|revoke|stop");
   const ui=await startTrustUi({accounts:discoverTrustAccounts,oracleProfiles:async()=>[await discoverOracleProfile()]});
   if(process.platform==="darwin")spawn('/usr/bin/open',[ui.url],{stdio:'ignore'}).unref();
   else if(process.platform==="win32")spawn('rundll32.exe',['url.dll,FileProtocolHandler',ui.url],{stdio:'ignore',windowsHide:true}).unref();
   process.stdout.write("Local CodePilot trust UI opened. It expires after 15 minutes; Full Trust itself persists until revoked.\n");
   process.once('SIGINT',()=>{void ui.close();});process.once('SIGTERM',()=>{void ui.close();});return;
  }

  if (group === "doctor" && !command) {
    process.stdout.write(`${JSON.stringify(await getHealth(), null, 2)}\n`);
    return;
  }
  if (group === "memory" && value && (command === "validate" || command === "validate-refresh")) {
    const memoryId = args[3];
    if (!memoryId || args.length !== 4) throw new Error("Usage: npm run cli -- memory validate|validate-refresh <project_id> <memory_id>");
    if (command === "validate-refresh") {
      await validateMemories(value, [memoryId]);
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        if (await rl.question("Append evidence observations? Type REFRESH EVIDENCE: ") !== "REFRESH EVIDENCE") {
          process.exitCode = 2;
          return;
        }
      } finally { rl.close(); }
    }
    const result = await validateMemories(value, [memoryId], command === "validate-refresh" ? "refresh" : "check");
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (group === "memory" && value && ["embedding-status", "embedding-backfill", "embedding-discard"].includes(command ?? "")) {
    if (args.length !== 3) throw new Error("Usage: npm run cli -- memory embedding-status|embedding-backfill|embedding-discard <project_id>");
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    try {
      const action = command === "embedding-status" ? "status" : command === "embedding-backfill" ? "backfill" : "discard";
      process.stdout.write(`${JSON.stringify(await manageEmbeddings(value, action, stop.signal), null, 2)}\n`);
    } finally { process.removeListener("SIGINT", cancel); }
    return;
  }
  if (group === "memory" && value && ["index-status", "index-backfill", "index-reset", "aliases-import", "aliases-merge"].includes(command ?? "")) {
    const extra = args[3];
    const aliases=command==="aliases-import"||command==="aliases-merge";
    if (aliases ? !extra || args.length !== 4 : args.length !== 3) {
      throw new Error("Usage: npm run cli -- memory index-status|index-backfill|index-reset <project_id> | memory aliases-import|aliases-merge <project_id> <project_relative_glossary>");
    }
    const result = command === "index-status" ? await readLexicalIndexStatus(value)
      : aliases ? await importMemoryAliases(value, extra!,command==="aliases-merge"?"merge":"replace")
      : await backfillLexicalIndex(value, command === "index-reset");
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if(group==="memory"&&value&&["relation-approve","relation-reject","relation-deprecate"].includes(command??"")){
    const id=args[3],action=command!.slice("relation-".length) as RelationReview;
    if(!id||args.length!==4)throw Error("Usage: memory relation-approve|relation-reject|relation-deprecate <project_id> <relation_id>");
    const preview=await relationReviewPreview(value,id,action);
    stdout.write(JSON.stringify(preview,null,2)+"\n");
    const rl=createInterface({input:stdin,output:stdout});
    try{
      const phrase=action.toUpperCase()+" RELATION "+id;
      if(await rl.question("Confirm relation review? Type "+phrase+": ")!==phrase){process.exitCode=2;return;}
      stdout.write(JSON.stringify(await reviewRelation(value,id,action,"local-cli",preview.snapshot),null,2)+"\n");
    }finally{rl.close();}
    return;
  }
  if(group==="memory"&&command==="recovery-stage"&&value){
    const sha=args[3];if(!sha||args.length!==4)throw Error("Usage: memory recovery-stage <backup_filename> <sha256>");
    stdout.write(JSON.stringify(await stageRecovery(value,sha),null,2)+"\n");return;
  }
  if(group==="memory"&&command==="repair-legacy-index"&&value){
    const apply=args[3]==="--apply";
    if(args.length!==(apply?4:3))throw Error("Usage: memory repair-legacy-index <project_id> [--apply]");
    const preview=await repairLegacyIndex(value);
    stdout.write(JSON.stringify(preview,null,2)+"\n");
    if(!apply)return;
    const rl=createInterface({input:stdin,output:stdout});
    try{
      if(await rl.question("Rebuild only this project's legacy FTS index? Type REPAIR LEGACY INDEX: ")!=="REPAIR LEGACY INDEX"){process.exitCode=2;return;}
      stdout.write(JSON.stringify(await repairLegacyIndex(value,true),null,2)+"\n");
    }finally{rl.close();}
    return;
  }
  if (group === "memory" && command && value) {
    if (!["approve", "reject", "deprecate", "delete"].includes(command)) throw new Error("Usage: npm run cli -- memory approve|reject|deprecate|delete <memory_id> | memory backup");
    const memory = command === "deprecate" || command === "delete" ? await getMemoryForReview(value) : await getMemoryCandidate(value);
    const snapshot=await memoryReviewDigest(value,memory.project_id,memory);
    process.stdout.write(`${JSON.stringify({ memory_id: memory.id, category: memory.category, title: memory.title, body: memory.body, status: memory.status, source_kind: memory.source_kind, source_ref: memory.source_ref, scope: memory.scope, branch: memory.branch_scope }, null, 2)}\n`);
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const phrase = `${command.toUpperCase()} MEMORY ${value}`;
      const answer = await rl.question(`Confirm this memory action? Type ${phrase}: `);
      if (answer !== phrase) {
        process.stdout.write("Memory unchanged; the requested review was declined.\n");
        process.exitCode = 2;
        return;
      }
      process.stdout.write(`${JSON.stringify(await reviewMemory(value, command as "approve" | "reject" | "deprecate" | "delete","local-cli",{projectId:memory.project_id,snapshot}), null, 2)}\n`);
    } finally { rl.close(); closeSharedMemoryRuntime(); }
    return;
  }
  if(group==="memory"&&command==="health"&&!value){
    const report=await memoryHealth();stdout.write(JSON.stringify(report,null,2)+"\n");if(!report.ready)process.exitCode=2;return;
  }
  if (group === "memory" && command === "backup" && !value) {
    process.stdout.write(`${JSON.stringify(await backupMemoryDatabase(), null, 2)}\n`);
    return;
  }
  if (group === "changes" && command === "approve" && value) {
    const { set, diff } = await getChangeSetPreview(value);
    process.stdout.write(`${diff}\n`);
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const phrase = `APPROVE CHANGESET ${value}`;
      const answer = await rl.question(`Apply this ${set.changes.length}-file set? Type ${phrase}: `);
      if (answer !== phrase) { process.stdout.write("Change set declined; no files were changed.\n"); process.exitCode = 2; return; }
      const approval = await approveChangeSet(value);
      process.stdout.write(`${JSON.stringify({ proposal_id: value, ...approval }, null, 2)}\n`);
    } finally { rl.close(); }
    return;
  }
  if (group === "changes" && command === "apply" && value) {
    const approvalId = args[3];
    if (!approvalId) throw new Error("Usage: npm run cli -- changes apply <proposal_id> <approval_id>");
    process.stdout.write(`${JSON.stringify(await applyApprovedChangeSet(value, approvalId), null, 2)}\n`);
    return;
  }
  if (group === "git" && command === "stage" && value) {
    const proposal = await getGitStagePreview(value);
    process.stdout.write(`${proposal.diff}\n`);
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const phrase = `APPROVE GIT STAGE ${value}`;
      const answer = await rl.question(`Stage these ${proposal.files?.length ?? 0} files? Type ${phrase}: `);
      if (answer !== phrase) { process.stdout.write("Stage request declined; the index is unchanged.\n"); process.exitCode = 2; return; }
      process.stdout.write(`${JSON.stringify(await applyGitStage(value), null, 2)}\n`);
    } finally { rl.close(); }
    return;
  }
  if (group === "git" && command === "commit" && value) {
    const proposal = await getGitCommitPreview(value);
    process.stdout.write(`${proposal.diff}\n`);
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const phrase = `APPROVE GIT COMMIT ${value}`;
      const answer = await rl.question(`Create commit ${JSON.stringify(proposal.message)}? Type ${phrase}: `);
      if (answer !== phrase) { process.stdout.write("Commit declined; no commit was created.\n"); process.exitCode = 2; return; }
      process.stdout.write(`${JSON.stringify(await applyGitCommit(value), null, 2)}\n`);
    } finally { rl.close(); }
    return;
  }
  if (group !== "project" || !command) {
    if (group === "run" && command === "approve" && value) {
      const { request, project, image, args } = await getRunPreview(value);
      process.stdout.write(`${JSON.stringify({ profile: request.profile, timeout_seconds: request.timeout_seconds, image, host_root: project.canonical_root, docker_argv: args }, null, 2)}\n`);
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        const answer = await rl.question(`Approve this isolated test run for ${JSON.stringify(request.profile)}? Type APPROVE RUN ${request.run_id}: `);
        if (answer !== `APPROVE RUN ${request.run_id}`) {
          process.stdout.write("Approval declined; no process was started.\n");
          process.exitCode = 2;
          return;
        }
        const approval = await approveRun(request.run_id);
        process.stdout.write(`\n${JSON.stringify({ run_id: request.run_id, ...approval })}\n`);
      } finally {
        rl.close();
      }
      return;
    }
    if (group === "patch" && command === "approve" && value) {
      const { proposal, diff } = await getPatchPreview(value);
      process.stdout.write(`${diff}\n`);
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        const answer = await rl.question(`Approve this exact patch to ${JSON.stringify(proposal.relative_path)}? Type APPROVE PATCH ${proposal.proposal_id}: `);
        if (answer !== `APPROVE PATCH ${proposal.proposal_id}`) {
          process.stdout.write("Approval declined; file was not changed.\n");
          process.exitCode = 2;
          return;
        }
        const approval = await approvePatch(proposal.proposal_id);
        process.stdout.write(`\n${JSON.stringify({ proposal_id: proposal.proposal_id, ...approval })}\n`);
      } finally {
        rl.close();
      }
      return;
    }
    throw new Error("Usage: npm run cli -- project list | project approve <request_id> | patch approve <proposal_id> | changes approve <proposal_id> | changes apply <proposal_id> <approval_id> | git stage|commit <proposal_id> | run approve <run_id> | memory approve|reject|deprecate|delete <memory_id> | memory backup");
  }
  if (command === "list") {
    process.stdout.write(`${JSON.stringify(await listApprovedProjects(), null, 2)}\n`);
    return;
  }
  if (command === "approve" && value) {
    const request = await getRegistrationRequest(value);
    if (request.status !== "pending_approval") throw new Error("REGISTRATION_REQUEST_NOT_PENDING");
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const displayedRoot = JSON.stringify(request.canonical_root);
      const answer = await rl.question(`Approve read/write access to ${displayedRoot}? Type APPROVE ${displayedRoot}: `);
      if (answer !== `APPROVE ${displayedRoot}`) {
        await denyProjectRegistration(value);
        process.stdout.write("Approval declined; project was not registered.\n");
        process.exitCode = 2;
        return;
      }
      const chosenAccess = (await rl.question("Project access [read_only/read_write] (default read_only): ")).trim() || "read_only";
      if (chosenAccess !== "read_only" && chosenAccess !== "read_write") {
        await denyProjectRegistration(value);
        process.stdout.write("Invalid access mode; project was not registered.\n");
        process.exitCode = 2;
        return;
      }
      const project = await approveProjectRegistration(value, chosenAccess);
      stdout.write("\n");
      process.stdout.write(`${JSON.stringify(project, null, 2)}\n`);
    } finally {
      rl.close();
    }
    return;
  }
  throw new Error("Usage: npm run cli -- project list | project approve <request_id>");
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
