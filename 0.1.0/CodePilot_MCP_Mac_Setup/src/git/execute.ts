import { runOwnedProcess } from "../trust/process.js";
import { currentTrustSignal } from "../trust/manager.js";
import { getDataDirectory } from "../storage.js";
import { fileURLToPath } from "node:url";
import { projectRoot } from "./workflow.js";
export async function executeGitMutation(
  project: string | null,
  kind: "stage" | "commit" | "operation",
  id: string,
  repositoryPath = ".",
) {
  const result = await runOwnedProcess(
    process.execPath,
    [fileURLToPath(new URL("./worker.js", import.meta.url)), kind, project ?? "", id],
    {
      cwd: await projectRoot(project, repositoryPath),
      timeout: 120000,
      ...(currentTrustSignal() ? { signal: currentTrustSignal()! } : {}),
      env: {
        CODEPILOT_DATA_DIR: getDataDirectory(),
        ...(process.env.SSH_AUTH_SOCK
          ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }
          : {}),
      },
    },
  );
  let data: any;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    throw Error("GIT_WRITE_FAILED_REVIEW_STATE");
  }
  if (result.exit_code !== 0 || data.ok === false)
    throw Error(
      typeof data.error?.code === "string" &&
        /^(GIT|TRUST|PROJECT)_[A-Z_]+$/.test(data.error.code)
        ? data.error.code
        : "GIT_WRITE_FAILED_REVIEW_STATE",
    );
  return data.data;
}
