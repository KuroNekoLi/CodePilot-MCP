import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SkillCatalog } from "../dist/agent-intelligence/catalog.js";
import { prepareTask } from "../dist/agent-intelligence/prepare.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const GOLDEN_PATH = join(PKG_ROOT, "benchmarks", "agent-intelligence", "golden-prompts.json");
const SKILLS_ROOT = join(PKG_ROOT, "skills", "superpowers");
const OUT_DIR = join(REPO_ROOT, "docs", "agent", "agent-intelligence-v1");

function baselineArmA(entry) {
  const g = entry.prompt;
  let specializedWorkflow = null;
  if (/(\.srt\b|srt\s*(subtitle|字幕|教材)|英文學習教材|英文教材|製作教學|\.learning\.json|單字片語文法教材)/iu.test(g)) {
    specializedWorkflow = "learning_content_workflow";
  } else if (/(互動電子書|interactive\s+textbook|技術教材出版|互動教材)/iu.test(g)) {
    specializedWorkflow = "interactive_textbook_workflow";
  } else if (/(bbc\s*(pipeline|news|同步|教材|sync)|bbc\s*每日)/iu.test(g)) {
    specializedWorkflow = "bbc_news_pipeline";
  } else if (/\b(youtube|youtu\.be)\b/iu.test(g) && /(download|下載|音檔|playlist|channel|播放清單|頻道|mp3|m4a)/iu.test(g)) {
    specializedWorkflow = "youtube_download_workflow";
  } else if (/\bgbp\b/iu.test(g) && /(postman|api|component|元件|header|bff|ctbc|service\s*xml)/iu.test(g)) {
    specializedWorkflow = "get_project_workflow";
  }

  const tools = [];
  if (specializedWorkflow) {
    tools.push(specializedWorkflow);
  } else if (entry.project_id) {
    tools.push("code_intelligence_plan", "memory_query");
    if (entry.simulate?.plan === "stale" || entry.simulate?.plan === "error") {
      tools.push("code_source_search", "file_read");
    }
  } else if (entry.category !== "conversation") {
    tools.push("workspace_list");
  }

  return {
    profile: specializedWorkflow ? "workflow" : "none",
    specialized_workflow: specializedWorkflow,
    required_skills: [],
    recommended_tools: tools,
    degradations: [],
    prepare_bytes: null,
    skill_bytes: null,
  };
}

function makeFakePlan(mode, errorCode = "CODE_INTELLIGENCE_UNAVAILABLE") {
  return async (_projectId, intent) => {
    if (mode === "error") throw new Error(errorCode);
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
    };
  };
}

function sameSet(a, b) {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function scoreEntry(entry, armResult) {
  const exp = entry.expected;
  const skillMatch = sameSet(armResult.required_skills, exp.skills_required);
  const falseActivation =
    ((exp.profile === "none" || exp.profile === "fast" || exp.profile === "workflow") &&
      armResult.required_skills.length > 0) ||
    exp.skills_forbidden.some((f) => armResult.required_skills.includes(f));
  const profileMatch = armResult.profile === exp.profile;
  const mustOk = (exp.must_recommend ?? []).every((t) => armResult.recommended_tools.includes(t));
  const mustNotOk = (exp.must_not_recommend ?? []).every((t) => !armResult.recommended_tools.includes(t));
  const firstOk = !exp.first_recommended_tool || armResult.recommended_tools[0] === exp.first_recommended_tool;
  const toolAccuracy = mustOk && mustNotOk && firstOk;
  const workflowPrecedence =
    exp.profile !== "workflow" || armResult.specialized_workflow === exp.specialized_workflow;
  const degradationOk = (exp.degradations_include ?? []).every((d) => armResult.degradations.includes(d));

  return {
    skillMatch,
    falseActivation,
    profileMatch,
    toolAccuracy,
    workflowPrecedence,
    degradationOk,
    plannedTools: armResult.recommended_tools.length,
    contextBytes:
      armResult.prepare_bytes === null || armResult.skill_bytes === null
        ? null
        : armResult.prepare_bytes + armResult.skill_bytes,
  };
}

function summarize(rows) {
  const n = rows.length || 1;
  const rate = (fn) => Number(((rows.filter(fn).length / n) * 100).toFixed(1));
  const avg = (fn) => Number((rows.reduce((s, r) => s + fn(r), 0) / n).toFixed(1));
  const measuredContext = rows.filter((r) => r.contextBytes !== null);
  const avgBytes =
    measuredContext.length === 0
      ? null
      : Number((measuredContext.reduce((s, r) => s + r.contextBytes, 0) / measuredContext.length).toFixed(1));
  return {
    count: rows.length,
    skill_activation_accuracy_pct: rate((r) => r.skillMatch),
    false_activation_count: rows.filter((r) => r.falseActivation).length,
    profile_accuracy_pct: rate((r) => r.profileMatch),
    tool_selection_accuracy_pct: rate((r) => r.toolAccuracy),
    workflow_precedence_pct: rate((r) => r.workflowPrecedence),
    degradation_correctness_pct: rate((r) => r.degradationOk),
    avg_planned_tools_proxy: avg((r) => r.plannedTools),
    avg_context_bytes_proxy: avgBytes,
    avg_estimated_tokens_proxy: avgBytes === null ? null : Number((avgBytes / 4).toFixed(1)),
  };
}

async function main() {
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "codepilot-ai-bench-"));
  const realCatalog = new SkillCatalog(SKILLS_ROOT);

  try {
    const perEntry = [];
    for (const entry of golden) {
      let catalog = realCatalog;
      if (entry.simulate?.tamper_skill) {
        const copyDir = join(scratch, `tamper-${entry.id}`);
        cpSync(SKILLS_ROOT, copyDir, { recursive: true });
        const skillPath = join(copyDir, "skills", entry.simulate.tamper_skill, "SKILL.md");
        writeFileSync(skillPath, `${readFileSync(skillPath, "utf8")}\n<!-- tamper -->\n`, "utf8");
        catalog = new SkillCatalog(copyDir);
      }

      const projects = [{ project_id: "p_demo", name: "demo-app" }];
      if (entry.simulate?.other_project_name) {
        projects.push({ project_id: "p_other", name: entry.simulate.other_project_name });
      }

      const prep = await prepareTask(
        {
          goal: entry.prompt,
          ...(entry.project_id === undefined ? {} : { project_id: entry.project_id }),
        },
        {
          catalog,
          codeIntelligencePlan: makeFakePlan(entry.simulate?.plan ?? "ok", entry.simulate?.plan_error_code),
          listProjects: async () => projects,
        },
      );

      const requiredSkills = prep.skills.filter((s) => s.load === "required").map((s) => s.id);
      let skillBytes = 0;
      for (const s of prep.skills.filter((x) => x.load === "required" && x.available)) {
        skillBytes += Buffer.byteLength(catalog.read(s.id, "SKILL.md").content, "utf8");
      }

      const armB = {
        profile: prep.task.profile,
        specialized_workflow: prep.specialized_workflow?.tool ?? null,
        required_skills: requiredSkills,
        recommended_tools: prep.recommended_tools,
        degradations: prep.degradations,
        prepare_bytes: Buffer.byteLength(JSON.stringify(prep), "utf8"),
        skill_bytes: skillBytes,
      };
      const armA = baselineArmA(entry);

      perEntry.push({
        id: entry.id,
        category: entry.category,
        split: entry.split,
        armA: scoreEntry(entry, armA),
        armB: scoreEntry(entry, armB),
      });
    }

    const report = {
      schema: "codepilot-agent-intelligence-benchmark-v1",
      generated_at: new Date().toISOString(),
      mode: "offline_routing_and_protocol_proxy",
      total_prompts: golden.length,
      splits: {
        dev: golden.filter((g) => g.split === "dev").length,
        holdout: golden.filter((g) => g.split === "holdout").length,
      },
      arm_a_baseline: {
        all: summarize(perEntry.map((e) => e.armA)),
        dev: summarize(perEntry.filter((e) => e.split === "dev").map((e) => e.armA)),
        holdout: summarize(perEntry.filter((e) => e.split === "holdout").map((e) => e.armA)),
      },
      arm_b_agent_intelligence: {
        all: summarize(perEntry.map((e) => e.armB)),
        dev: summarize(perEntry.filter((e) => e.split === "dev").map((e) => e.armB)),
        holdout: summarize(perEntry.filter((e) => e.split === "holdout").map((e) => e.armB)),
      },
      live_only_metrics: {
        task_success_rate: "unavailable — requires live client run (see SOP)",
        first_pass_success: "unavailable — requires live client run (see SOP)",
        regression_rate: "unavailable — requires live client run (see SOP)",
        time_to_completion: "unavailable — requires live client run (see SOP)",
        human_intervention: "unavailable — requires live client run (see SOP)",
        real_token_usage: "unavailable — requires live client run (see SOP)",
      },
      entries: perEntry,
    };

    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, "BENCHMARK_RESULTS.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");

    const aAll = report.arm_a_baseline.all;
    const bDev = report.arm_b_agent_intelligence.dev;
    const bHold = report.arm_b_agent_intelligence.holdout;
    const bAll = report.arm_b_agent_intelligence.all;

    const aCtxBytes = aAll.avg_context_bytes_proxy === null
      ? "not measured (baseline has no prepare payload; code_intelligence_plan response size not captured)"
      : String(aAll.avg_context_bytes_proxy);
    const aTokEst = aAll.avg_estimated_tokens_proxy === null
      ? "not measured (baseline has no prepare payload)"
      : String(aAll.avg_estimated_tokens_proxy);

    const md = `# CodePilot Agent Intelligence V1 — Offline Benchmark Results

Generated: \`${report.generated_at}\`
Mode: \`${report.mode}\` (deterministic routing + fake code intelligence / project registry deps; live client metrics marked unavailable)
Golden Prompts: ${report.total_prompts} total (${report.splits.dev} dev / ${report.splits.holdout} holdout) across 16 categories (15 handoff scenarios + specialized workflows).

## Offline A/B Summary

| Metric | Arm A (Baseline All) | Arm B (Dev) | Arm B (Holdout) | Arm B (All) |
|---|---|---|---|---|
| Skill Activation Accuracy | ${aAll.skill_activation_accuracy_pct}% | ${bDev.skill_activation_accuracy_pct}% | ${bHold.skill_activation_accuracy_pct}% | ${bAll.skill_activation_accuracy_pct}% |
| False Activation (count) | ${aAll.false_activation_count} | ${bDev.false_activation_count} | ${bHold.false_activation_count} | ${bAll.false_activation_count} |
| Profile Accuracy | ${aAll.profile_accuracy_pct}% | ${bDev.profile_accuracy_pct}% | ${bHold.profile_accuracy_pct}% | ${bAll.profile_accuracy_pct}% |
| Tool Selection Accuracy | ${aAll.tool_selection_accuracy_pct}% | ${bDev.tool_selection_accuracy_pct}% | ${bHold.tool_selection_accuracy_pct}% | ${bAll.tool_selection_accuracy_pct}% |
| Workflow Precedence | ${aAll.workflow_precedence_pct}% | ${bDev.workflow_precedence_pct}% | ${bHold.workflow_precedence_pct}% | ${bAll.workflow_precedence_pct}% |
| Degradation Correctness | ${aAll.degradation_correctness_pct}% | ${bDev.degradation_correctness_pct}% | ${bHold.degradation_correctness_pct}% | ${bAll.degradation_correctness_pct}% |
| Avg Planned Tools (proxy) | ${aAll.avg_planned_tools_proxy} | ${bDev.avg_planned_tools_proxy} | ${bHold.avg_planned_tools_proxy} | ${bAll.avg_planned_tools_proxy} |
| Avg Context Bytes (proxy) | ${aCtxBytes} | ${bDev.avg_context_bytes_proxy} | ${bHold.avg_context_bytes_proxy} | ${bAll.avg_context_bytes_proxy} |
| Avg Estimated Tokens (proxy, bytes/4, estimated) | ${aTokEst} | ${bDev.avg_estimated_tokens_proxy} | ${bHold.avg_estimated_tokens_proxy} | ${bAll.avg_estimated_tokens_proxy} |

## Live Client Metrics (Not Simulated)

| Metric | Status |
|---|---|
| Task Success Rate | ${report.live_only_metrics.task_success_rate} |
| First-pass Success | ${report.live_only_metrics.first_pass_success} |
| Regression Rate | ${report.live_only_metrics.regression_rate} |
| Time to Completion | ${report.live_only_metrics.time_to_completion} |
| Human Intervention | ${report.live_only_metrics.human_intervention} |
| Real Token Usage | ${report.live_only_metrics.real_token_usage} |

## Method & Limitations

- The golden prompt set (dev + holdout) was authored by the development agent in this session before rule tuning.
- Two general regex fixes during implementation were driven by dev entries (\`serena-02\` excluding "錯誤處理"/"error handling" from bug signals; \`wf-02\` allowing words between YouTube and download keywords).
- Deterministic routing results verify the routing contract and progressive-disclosure budget, not improved LLM reasoning quality on live tasks.
- Arm A is an offline proxy of CodePilot's pre-existing server instruction surface and does not include live \`code_intelligence_plan\` response sizes.
`;

    writeFileSync(join(OUT_DIR, "BENCHMARK_RESULTS.md"), md, "utf8");
    process.stdout.write(
      `Benchmark complete: Arm B dev=${bDev.skill_activation_accuracy_pct}%, holdout=${bHold.skill_activation_accuracy_pct}%, false_activations=${bAll.false_activation_count}\n`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main();
