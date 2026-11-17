import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
const dir = fileURLToPath(
  new URL("../../../tools/oracle-knowledge-mcp/", import.meta.url),
);
const python = process.argv.includes("--python")
  ? process.argv[process.argv.indexOf("--python") + 1]
  : process.platform === "darwin" && existsSync("/opt/homebrew/bin/python3.14")
    ? "/opt/homebrew/bin/python3.14"
    : "python3";
const runtime = resolve(
  dir,
  process.platform === "win32"
    ? ".venv/Scripts/python.exe"
    : ".venv/bin/python",
);
for (const [command, args] of [
  [python, ["-m", "venv", resolve(dir, ".venv")]],
  [
    runtime,
    [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "-r",
      resolve(dir, "requirements-lock.txt"),
    ],
  ],
]) {
  const r = spawnSync(command, args, { stdio: "inherit", env: process.env });
  if (r.error || r.status !== 0)
    throw Error(
      "Oracle runtime setup failed; native SQLcl credentials were not changed.",
    );
}
console.log(
  "Oracle Python runtime installed. Existing SQLcl named credentials and catalog remain in their native locations. Run npm run trust:ui to review the Oracle profile scope.",
);
