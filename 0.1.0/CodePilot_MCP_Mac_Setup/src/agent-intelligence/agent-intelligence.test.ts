import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SkillCatalog, SkillCatalogError, type SkillProvenance } from "./catalog.js";
import { prepareTask, type ApprovedProjectSummary } from "./prepare.js";
import type { codeIntelligencePlan } from "../memory/code-intelligence.js";

const PKG_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const GOLDEN_PATH = join(PKG_ROOT, "benchmarks", "agent-intelligence", "golden-prompts.json");
const VENDOR_SCRIPT = join(PKG_ROOT, "scripts", "vendor-superpowers.mjs");
const SKILLS_ROOT = join(PKG_ROOT, "skills", "superpowers");

type GoldenEntry = {
  id: string;
  category: string;
  split: "dev" | "holdout";
  prompt: string;
  project_id?: string;
  simulate?: {
    plan?: "ok" | "stale" | "error";
    plan_error_code?: string;
    tamper_skill?: string;
    other_project_name?: string;
  };
  expected: {
    profile: string;
    type?: string;
    specialized_workflow?: string;
    skills_required: string[];
    skills_forbidden: string[];
    must_recommend?: string[];
    must_not_recommend?: string[];
    degradations_include?: string[];
    first_recommended_tool?: string;
    expect_mismatch_hint?: boolean;
  };
};

function makeFakePlan(
  mode: "ok" | "stale" | "error",
  errorCode = "CODE_INTELLIGENCE_UNAVAILABLE",
): typeof codeIntelligencePlan {
  return async (_projectId, intent) => {
    if (mode === "error") {
      throw new Error(errorCode);
    }
    const stale = mode === "stale";
    return {
      intent,
      revision: { head: "a".repeat(40), branch: "main", dirty: false },
      steps: [],
      effective_steps: stale ? ["code_source_search (graph unavailable or stale)"] : ["gitnexus.query/context"],
      managed_route: null,
      graph_route: stale ? "skip_graph_use_current_source" : "probe_standalone_before_use",
      gitnexus_index: {
        state: stale ? "stale" : "revision_match_unverified",
        reason: stale ? "INDEX_REVISION_MISMATCH" : "METADATA_ONLY_NOT_RUNTIME_ATTESTATION",
        provider: "gitnexus",
        usable_as_current_fact: false,
        provider_attested: false,
      },
      execution: "agent_orchestrated",
      standalone_provider_availability: "not_probed",
      fallback: "inspect scoped source",
      usable_as_current_fact: false,
    } as unknown as Awaited<ReturnType<typeof codeIntelligencePlan>>;
  };
}

test("vendor-superpowers.mjs --check exits 0 and all manifest files verify cleanly", async () => {
  const output = execFileSync(process.execPath, [VENDOR_SCRIPT, "--check"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.match(output, /Superpowers provenance verified: 6 skills, 13 files/);

  const catalog = new SkillCatalog(SKILLS_ROOT);
  const listing = catalog.list();
  assert.equal(listing.catalog_available, true);
  assert.equal(listing.skills.length, 6);
  for (const skill of listing.skills) {
    assert.equal(skill.available, true, `${skill.id} should be available`);
    assert.ok(skill.files.includes("SKILL.md"));
    for (const rel of skill.files) {
      const loaded = catalog.read(skill.id, rel);
      assert.equal(loaded.verified, true);
      assert.ok(loaded.content.length > 0);
      assert.match(loaded.untrusted_content_notice, /not permission/i);
    }
  }
});

test("SkillCatalog detects tampering in read() and degrades gracefully in prepareTask()", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-skill-tamper-"));
  try {
    const copyRoot = join(scratch, "superpowers");
    await cp(SKILLS_ROOT, copyRoot, { recursive: true });
    const target = join(copyRoot, "skills", "systematic-debugging", "SKILL.md");
    const original = await readFile(target, "utf8");
    await writeFile(target, `${original}\n<!-- tampered -->\n`, "utf8");

    const tamperedCatalog = new SkillCatalog(copyRoot);
    assert.throws(
      () => tamperedCatalog.read("systematic-debugging"),
      (err: unknown) => err instanceof SkillCatalogError && err.code === "SKILL_INTEGRITY_MISMATCH",
    );

    const prepared = await prepareTask(
      { goal: "Fix the parser crash on malformed UTF-8 input.", project_id: "p_demo" },
      {
        catalog: tamperedCatalog,
        codeIntelligencePlan: makeFakePlan("ok"),
        listProjects: async () => [{ project_id: "p_demo", name: "demo-app" }],
      },
    );
    const dbg = prepared.skills.find((s) => s.id === "systematic-debugging");
    assert.ok(dbg);
    assert.equal(dbg.available, false);
    assert.ok(
      prepared.degradations.includes("SKILL_UNAVAILABLE:systematic-debugging:SKILL_INTEGRITY_MISMATCH"),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("SkillCatalog rejects traversal, non-manifest files, replaced and deferred skills, and missing provenance", async () => {
  const catalog = new SkillCatalog(SKILLS_ROOT);

  for (const badFile of ["../LICENSE", "/etc/passwd", "C:\\Windows\\win.ini", "NONEXISTENT.md"]) {
    assert.throws(
      () => catalog.read("systematic-debugging", badFile),
      (err: unknown) => err instanceof SkillCatalogError && err.code === "SKILL_FILE_NOT_ALLOWED",
    );
  }

  assert.throws(
    () => catalog.read("using-superpowers"),
    (err: unknown) =>
      err instanceof SkillCatalogError &&
      err.code === "SKILL_NOT_INSTALLED" &&
      err.details?.disposition === "replaced",
  );

  assert.throws(
    () => catalog.read("brainstorming"),
    (err: unknown) =>
      err instanceof SkillCatalogError &&
      err.code === "SKILL_NOT_INSTALLED" &&
      err.details?.disposition === "deferred",
  );

  const missingDir = await mkdtemp(join(tmpdir(), "codepilot-skill-missing-"));
  try {
    await mkdir(join(missingDir, "empty"), { recursive: true });
    const emptyCatalog = new SkillCatalog(join(missingDir, "empty"));
    const listed = emptyCatalog.list();
    assert.equal(listed.catalog_available, false);
    assert.equal(listed.reason, "SKILL_CATALOG_UNAVAILABLE");
  } finally {
    await rm(missingDir, { recursive: true, force: true });
  }
});

test("Golden prompt set routes all categories accurately within 8KB budget and safe degradations", async () => {
  const golden = JSON.parse(await readFile(GOLDEN_PATH, "utf8")) as GoldenEntry[];
  assert.ok(golden.length >= 32, `Expected >= 32 golden prompts, got ${golden.length}`);

  const provenance = JSON.parse(await readFile(join(SKILLS_ROOT, "PROVENANCE.json"), "utf8")) as SkillProvenance;
  assert.ok(provenance.skills.length >= 6);

  const scratch = await mkdtemp(join(tmpdir(), "codepilot-golden-tamper-"));
  try {
    const tamperedRoot = join(scratch, "superpowers");
    await cp(SKILLS_ROOT, tamperedRoot, { recursive: true });
    const realCatalog = new SkillCatalog(SKILLS_ROOT);

    for (const entry of golden) {
      let catalog = realCatalog;
      if (entry.simulate?.tamper_skill) {
        const copyDir = join(scratch, `tamper-${entry.id}`);
        await cp(tamperedRoot, copyDir, { recursive: true });
        const skillPath = join(copyDir, "skills", entry.simulate.tamper_skill, "SKILL.md");
        await writeFile(skillPath, `${await readFile(skillPath, "utf8")}\n<!-- tamper -->\n`, "utf8");
        catalog = new SkillCatalog(copyDir);
      }

      const projects: ApprovedProjectSummary[] = [{ project_id: "p_demo", name: "demo-app" }];
      if (entry.simulate?.other_project_name) {
        projects.push({ project_id: "p_other", name: entry.simulate.other_project_name });
      }

      const planMode = entry.simulate?.plan ?? "ok";
      const result = await prepareTask(
        {
          goal: entry.prompt,
          ...(entry.project_id === undefined ? {} : { project_id: entry.project_id }),
        },
        {
          catalog,
          codeIntelligencePlan: makeFakePlan(planMode, entry.simulate?.plan_error_code),
          listProjects: async () => projects,
        },
      );

      assert.equal(result.ok, true, `${entry.id}: ok should be true`);
      assert.ok(result.failure_policy.length > 0, `${entry.id}: failure_policy must be non-empty`);
      const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(bytes < 8000, `${entry.id}: response ${bytes} bytes exceeds 8000`);

      assert.equal(result.task.profile, entry.expected.profile, `${entry.id}: profile mismatch`);
      if (entry.expected.type) {
        assert.equal(result.task.type, entry.expected.type, `${entry.id}: type mismatch`);
      }
      if (entry.expected.specialized_workflow) {
        assert.equal(
          result.specialized_workflow?.tool,
          entry.expected.specialized_workflow,
          `${entry.id}: workflow mismatch`,
        );
      }

      const actualRequired = result.skills.filter((s) => s.load === "required").map((s) => s.id).sort();
      const expectedRequired = [...entry.expected.skills_required].sort();
      assert.deepEqual(actualRequired, expectedRequired, `${entry.id}: required skills mismatch`);

      for (const forbidden of entry.expected.skills_forbidden) {
        assert.equal(
          result.skills.some((s) => s.id === forbidden && s.load === "required"),
          false,
          `${entry.id}: forbidden skill ${forbidden} activated`,
        );
      }

      if (entry.expected.profile === "none" || entry.expected.profile === "fast") {
        assert.equal(actualRequired.length, 0, `${entry.id}: conversation/fast must have no required skills`);
      }

      for (const mustTool of entry.expected.must_recommend ?? []) {
        assert.ok(
          result.recommended_tools.includes(mustTool),
          `${entry.id}: expected recommended tool ${mustTool}, got ${result.recommended_tools.join(", ")}`,
        );
      }
      for (const mustNot of entry.expected.must_not_recommend ?? []) {
        assert.equal(
          result.recommended_tools.includes(mustNot),
          false,
          `${entry.id}: tool ${mustNot} must not be recommended`,
        );
      }
      if (entry.expected.first_recommended_tool) {
        assert.equal(
          result.recommended_tools[0],
          entry.expected.first_recommended_tool,
          `${entry.id}: first recommended tool mismatch`,
        );
      }
      for (const expectedDeg of entry.expected.degradations_include ?? []) {
        assert.ok(
          result.degradations.includes(expectedDeg),
          `${entry.id}: missing degradation ${expectedDeg} in ${result.degradations.join(", ")}`,
        );
      }
      if (entry.expected.expect_mismatch_hint) {
        assert.ok(result.project.mismatch_hint, `${entry.id}: expected project mismatch_hint`);
      }
      if (planMode === "stale") {
        assert.equal(
          result.recommended_tools.some((t) => t.startsWith("gitnexus.")),
          false,
          `${entry.id}: stale graph must not recommend gitnexus.*`,
        );
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
