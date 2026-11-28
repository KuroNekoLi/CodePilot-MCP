import { execFileSync } from "node:child_process";
import type { Revision } from "./policy.js";

export function memoryRevision(root: string): Revision {
  try {
    const run = (args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" } }).trim();
    const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255) || null;
    const rawHead = run(["rev-parse", "HEAD"]);
    return { branch: branch === "HEAD" ? null : branch, head: /^[a-f0-9]{40,64}$/i.test(rawHead) ? rawHead : null };
  } catch { return { branch: null, head: null }; }
}
