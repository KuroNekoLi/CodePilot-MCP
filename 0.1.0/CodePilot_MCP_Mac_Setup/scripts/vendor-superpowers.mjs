import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED_COMMIT = "522986dabe61efd8bee711a6ffe30df679cf6195";
const PINNED_RELEASE = "v7.1.0";
const REPOSITORY_URL = "https://github.com/obra/superpowers";

const SKILLS = [
  "systematic-debugging",
  "test-driven-development",
  "verification-before-completion",
  "writing-plans",
  "requesting-code-review",
  "receiving-code-review",
];

const DEFERRED = [
  { id: "brainstorming", reason: "Heavy human confirmation gates and local visual server; conflicts with fast-path engineering workflow." },
  { id: "executing-plans", reason: "Assumes native subagent/parallel task runner unavailable in standard ChatGPT/Muse clients." },
  { id: "subagent-driven-development", reason: "Requires native subagent orchestration unavailable in standard ChatGPT/Muse clients." },
  { id: "dispatching-parallel-agents", reason: "Requires native parallel subagent dispatch unavailable in standard ChatGPT/Muse clients." },
  { id: "using-git-worktrees", reason: "Deferred; CodePilot uses explicit workspace registration and git governance." },
  { id: "finishing-a-development-branch", reason: "Deferred; CodePilot manages git governance and PR workflows explicitly." },
  { id: "writing-skills", reason: "Meta-skill for authoring Superpowers skills; not required in end-user MCP runtime." },
  { id: "diagnosing-superpowers", reason: "Upstream harness diagnostic skill; not applicable to CodePilot MCP." },
];

const REPLACED = [
  { id: "using-superpowers", reason: "Replaced by CodePilot agent_prepare_task router and server instructions; its 1% rule contradicts the fast path and zero false-activation goals." },
];

function parseArgs(argv) {
  const args = { check: false, upstream: "", commit: PINNED_COMMIT };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--check") {
      args.check = true;
    } else if (token === "--upstream" && i + 1 < argv.length) {
      args.upstream = argv[++i];
    } else if (token === "--commit" && i + 1 < argv.length) {
      args.commit = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${token}`);
    }
  }
  return args;
}

function normalizeLfBuffer(buffer) {
  const text = buffer.toString("utf8").replace(/\r\n/g, "\n");
  return Buffer.from(text, "utf8");
}

function sha256Lf(buffer) {
  const normalized = normalizeLfBuffer(buffer);
  return {
    sha256: createHash("sha256").update(normalized).digest("hex"),
    bytes: normalized.length,
    normalized,
  };
}

function gitBuffer(repo, gitArgs) {
  return execFileSync("git", ["-C", repo, ...gitArgs], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

function gitText(repo, gitArgs) {
  return gitBuffer(repo, gitArgs).toString("utf8");
}

function listFilesRecursive(dir, base = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink is not allowed in vendored skills: ${rel}`);
    }
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function vendorFromUpstream(targetRoot, upstreamPath, commit) {
  if (!upstreamPath) {
    throw new Error("--upstream <path> is required when not running --check");
  }
  const resolvedUpstream = resolve(upstreamPath);
  gitText(resolvedUpstream, ["cat-file", "-e", `${commit}^{commit}`]);

  const skillsDir = join(targetRoot, "skills");
  rmSync(skillsDir, { recursive: true, force: true });
  mkdirSync(skillsDir, { recursive: true });

  const licenseBuffer = gitBuffer(resolvedUpstream, ["show", `${commit}:LICENSE`]);
  writeFileSync(join(targetRoot, "LICENSE"), normalizeLfBuffer(licenseBuffer));

  const skillEntries = [];
  for (const id of SKILLS) {
    const upstreamPrefix = `skills/${id}`;
    const treeOut = gitText(resolvedUpstream, ["ls-tree", "-r", "--name-only", commit, upstreamPrefix]);
    const upstreamFiles = treeOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));

    if (upstreamFiles.length === 0) {
      throw new Error(`No upstream files found for skill ${id} at ${commit}`);
    }

    const fileEntries = [];
    for (const upstreamFile of upstreamFiles) {
      const rel = posix.relative(upstreamPrefix, upstreamFile);
      if (!rel || rel.startsWith("..") || posix.isAbsolute(rel)) {
        throw new Error(`Unexpected upstream path: ${upstreamFile}`);
      }
      const blob = gitBuffer(resolvedUpstream, ["show", `${commit}:${upstreamFile}`]);
      const { sha256, bytes, normalized } = sha256Lf(blob);
      const dest = join(skillsDir, id, ...rel.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, normalized);
      fileEntries.push({ path: rel, sha256, bytes });
    }

    skillEntries.push({
      id,
      upstream_path: upstreamPrefix,
      files: fileEntries,
    });
  }

  const provenance = {
    schema: "codepilot-skill-provenance-v1",
    source: {
      project: "obra/superpowers",
      repository: REPOSITORY_URL,
      commit,
      release: PINNED_RELEASE,
      license: "MIT",
      license_file: "LICENSE",
    },
    hash_algorithm: "sha256-lf-normalized-utf8",
    skills: skillEntries,
    deferred: DEFERRED,
    replaced: REPLACED,
  };

  writeFileSync(join(targetRoot, "PROVENANCE.json"), `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  return provenance;
}

function checkVendored(targetRoot) {
  const provenancePath = join(targetRoot, "PROVENANCE.json");
  const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  if (provenance.schema !== "codepilot-skill-provenance-v1") {
    throw new Error(`Unexpected provenance schema: ${provenance.schema}`);
  }
  const licensePath = join(targetRoot, provenance.source?.license_file || "LICENSE");
  const licenseStat = lstatSync(licensePath);
  if (!licenseStat.isFile() || licenseStat.isSymbolicLink() || licenseStat.size === 0) {
    throw new Error("Vendored LICENSE is missing or invalid");
  }

  const skillsDir = join(targetRoot, "skills");
  const expectedFiles = new Set();
  let checkedCount = 0;

  for (const skill of provenance.skills ?? []) {
    for (const fileEntry of skill.files ?? []) {
      const rel = `${skill.id}/${fileEntry.path}`;
      expectedFiles.add(rel);
      const full = join(skillsDir, skill.id, ...fileEntry.path.split("/"));
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Invalid vendored file: ${rel}`);
      }
      const raw = readFileSync(full);
      const { sha256, bytes } = sha256Lf(raw);
      if (sha256 !== fileEntry.sha256 || bytes !== fileEntry.bytes) {
        throw new Error(`Integrity mismatch for ${rel}: expected ${fileEntry.sha256} (${fileEntry.bytes}B), got ${sha256} (${bytes}B)`);
      }
      checkedCount += 1;
    }
  }

  const actualFiles = listFilesRecursive(skillsDir);
  for (const actual of actualFiles) {
    if (!expectedFiles.has(actual)) {
      throw new Error(`Unexpected extra file in vendored skills: ${actual}`);
    }
  }

  return { skills: (provenance.skills ?? []).length, files: checkedCount, commit: provenance.source?.commit };
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targetRoot = join(packageRoot, "skills", "superpowers");

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    const summary = checkVendored(targetRoot);
    process.stdout.write(`Superpowers provenance verified: ${summary.skills} skills, ${summary.files} files @ ${summary.commit}\n`);
  } else {
    const provenance = vendorFromUpstream(targetRoot, args.upstream, args.commit);
    const summary = checkVendored(targetRoot);
    process.stdout.write(`Vendored ${summary.skills} skills (${summary.files} files) from ${provenance.source.commit} and verified.\n`);
  }
} catch (error) {
  process.stderr.write(`vendor-superpowers failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
