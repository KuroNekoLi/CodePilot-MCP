import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
if (process.platform === "darwin") {
  const source = fileURLToPath(
      new URL("../native/local-owner-auth.swift", import.meta.url),
    ),
    binary = fileURLToPath(
      new URL("../dist/local-owner-auth", import.meta.url),
    );
  await mkdir(new URL("../dist/", import.meta.url), { recursive: true });
  const hash = createHash("sha256")
    .update(await readFile(source))
    .digest("hex");
  const stamp = binary + ".source-sha256";
  let current = "";
  try {
    current = await readFile(stamp, "utf8");
    await readFile(binary);
  } catch {}
  if (current.trim() !== hash) {
    execFileSync(
      "/usr/bin/swiftc",
      ["-parse-as-library", source, "-o", binary],
      { stdio: "inherit" },
    );
    await writeFile(stamp, hash + "\n");
  }
}

await mkdir(new URL("../dist/trust/", import.meta.url), { recursive: true });
await copyFile(
  new URL("../src/trust/local-ui.html", import.meta.url),
  new URL("../dist/trust/local-ui.html", import.meta.url),
);
