import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { approveProjectRegistration, denyProjectRegistration, listApprovedProjects, readProjectFile, requestProjectRegistration } from "./registry.js";

test("root registration stays pending until local CLI approval; file reads remain scoped", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-registry-"));
  const priorDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "service-data");
  const root = join(scratch, "approved-root");
  const outside = join(scratch, "outside-secret.txt");
  try {
    await mkdir(root);
    await writeFile(join(root, "src.txt"), "first line\nAuthorization: Bearer test-secret\nlast line\n");
    await writeFile(join(root, ".env"), "API_KEY=example\n");
    await writeFile(outside, "must not escape\n");
    let symlinkAvailable = true;
    try {
      await symlink(outside, join(root, "escape.txt"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      symlinkAvailable = false;
    }

    const request = await requestProjectRegistration(root);
    assert.equal(request.status, "pending_approval");
    assert.deepEqual(await listApprovedProjects(), []);
    const registryBeforeApproval = await readFile(join(scratch, "service-data", "registry.json"), "utf8");
    assert.equal(registryBeforeApproval.includes("must not escape"), false);

    await denyProjectRegistration(request.request_id);
    assert.deepEqual(await listApprovedProjects(), []);
    const retry = await requestProjectRegistration(root);
    const approved = await approveProjectRegistration(retry.request_id, "read_only");
    const [project] = await listApprovedProjects();
    assert.equal(project?.project_id, approved.project_id);

    const content = await readProjectFile(project.project_id, "src.txt", 1, 10);
    assert.deepEqual(content.lines, ["first line", "Authorization: [REDACTED]", "last line", ""]);
    await assert.rejects(readProjectFile(project.project_id, "../outside-secret.txt"), /PATH_ESCAPE_DENIED/);
    if (symlinkAvailable) await assert.rejects(readProjectFile(project.project_id, "escape.txt"), /PATH_ESCAPE_DENIED/);
    await assert.rejects(readProjectFile(project.project_id, ".env"), /SENSITIVE_FILE_DENIED/);
  } finally {
    if (priorDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = priorDataDir;
    await rm(scratch, { recursive: true, force: true });
  }
});
