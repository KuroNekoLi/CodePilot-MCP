import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { relative, resolve, sep } from "node:path";
import { getApprovedProject } from "./registry.js";

export type ProjectSourceIdentity = {
  branch: string;
  head: string;
  working_tree_sha256: string;
};

export async function getProjectSourceIdentity(projectId: string): Promise<ProjectSourceIdentity | null> {
  const project = await getApprovedProject(projectId);
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete gitEnv[key];
  const git = (args: string[], encoding: BufferEncoding | "buffer" = "utf8") => execFileSync("git", ["-C", project.canonical_root, ...args], {
    encoding,
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: gitEnv,
    stdio: ["ignore", "pipe", "ignore"],
  }) as string | Buffer;
  try {
    const branch = (git(["rev-parse", "--abbrev-ref", "HEAD"]) as string).trim();
    const head = (git(["rev-parse", "HEAD"]) as string).trim();
    if (!/^[a-f0-9]{40,64}$/i.test(head) || !branch || branch === "HEAD") return null;
    const hash = createHash("sha256");
    hash.update(git(["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--"]) as Buffer);
    const untracked = (git(["ls-files", "--others", "--exclude-standard", "-z"]) as string).split("\0").filter(Boolean).sort();
    for (const relPath of untracked) {
      const absolute = resolve(project.canonical_root, relPath);
      const relativePath = relative(project.canonical_root, absolute);
      if (relativePath === ".." || relativePath.startsWith(`..${sep}`)) return null;
      try {
        const info = lstatSync(absolute);
        const canonical = realpathSync(absolute);
        const canonicalRelative = relative(project.canonical_root, canonical);
        if (canonicalRelative === ".." || canonicalRelative.startsWith(`..${sep}`)) return null;
        hash.update(relPath);
        if (info.isSymbolicLink()) hash.update(`symlink:${readlinkSync(absolute)}`);
        else if (info.isFile()) {
          if (info.size > 8 * 1024 * 1024) {
            hash.update(`oversize:${info.size}:${info.mtimeMs}`);
          } else hash.update(readFileSync(absolute));
        } else hash.update(`other:${info.size}:${info.mtimeMs}`);
      } catch { hash.update("unreadable"); }
    }
    return { branch, head, working_tree_sha256: hash.digest("hex") };
  } catch {
    return null;
  }
}
