import { applyGitStage, applyGitCommit } from "./workflow.js";
import { applyGitOperation } from "./operations.js";
import { centralTrust } from "../trust/manager.js";
const [kind, project, id] = process.argv.slice(2);
try {
  if (!project || !id || !["stage", "commit", "operation"].includes(kind ?? ""))
    throw Error("GIT_WORKER_ARGUMENTS_INVALID");
  centralTrust.assertRunning();
  const data =
    kind === "stage"
      ? await applyGitStage(id)
      : kind === "commit"
        ? await applyGitCommit(id)
        : await applyGitOperation(id, project);
  console.log(JSON.stringify({ ok: true, data }));
} catch (e) {
  const code =
    e instanceof Error && /^(GIT|TRUST|PROJECT)_[A-Z_]+$/.test(e.message)
      ? e.message
      : "GIT_OPERATION_FAILED";
  console.log(JSON.stringify({ ok: false, error: { code } }));
  process.exitCode = 1;
}
