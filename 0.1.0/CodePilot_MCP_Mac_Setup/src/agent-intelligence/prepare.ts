import { codeIntelligencePlan, type IntelligenceIntent } from "../memory/code-intelligence.js";
import { listApprovedProjects } from "../workspace/registry.js";
import { SkillCatalog } from "./catalog.js";
import {
  classifyTask,
  getProfileGuidance,
  type ProfileGuidance,
  type ReasoningProfile,
  type SpecializedWorkflowHint,
} from "./routing.js";

const MAX_PREPARE_BYTES = 8000;
const FAILURE_POLICY =
  "If any tool returns a permission, approval, trust or credential denial, stop that path, report the exact code, do not retry through alternate channels, encodings or tools, and ask the user.";
const ADVISORY_NOTICE =
  "Advisory only: grants no permission, executes nothing, and controls the external workflow, not model reasoning effort.";

export type ApprovedProjectSummary = {
  project_id: string;
  name: string;
};

export type PrepareDeps = {
  catalog: Pick<SkillCatalog, "checkAvailability">;
  codeIntelligencePlan: typeof codeIntelligencePlan;
  listProjects: () => Promise<ApprovedProjectSummary[]>;
};

export type PreparedSkill = {
  id: string;
  name: string;
  load: "required" | "optional";
  reason: string;
  available: boolean;
  sha256: string | null;
  source_commit: string | null;
};

export type PreparedCodeIntelligence =
  | null
  | {
      state: "planned";
      intent: IntelligenceIntent;
      graph_route: string;
      effective_steps: string[];
      gitnexus_state: string;
      managed_route_tool: string | null;
    }
  | {
      state: "unavailable";
      intent: IntelligenceIntent;
      reason: string;
      fallback: string[];
    };

export type PrepareTaskResult = {
  ok: true;
  schema: "codepilot-agent-prepare-v1";
  task: {
    type: string;
    profile: ReasoningProfile;
    matched_signals: string[];
  };
  specialized_workflow: SpecializedWorkflowHint | null;
  project: {
    project_id: string | null;
    state: "provided" | "missing" | "candidates" | "not_applicable";
    candidates?: ApprovedProjectSummary[];
    mismatch_hint?: string;
  };
  skills: PreparedSkill[];
  recommended_tools: string[];
  profile_guidance: ProfileGuidance | null;
  context_strategy: string;
  code_intelligence: PreparedCodeIntelligence;
  client_adaptation: string[];
  failure_policy: string;
  degradations: string[];
  advisory: string;
};

function defaultDeps(): PrepareDeps {
  return {
    catalog: new SkillCatalog(),
    codeIntelligencePlan,
    listProjects: async () => {
      const projects = await listApprovedProjects();
      return projects.map((p) => ({ project_id: p.project_id, name: p.root_name }));
    },
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function projectMatchesGoal(projectName: string, goal: string): boolean {
  const clean = projectName.trim();
  if (clean.length < 2) return false;
  if (/^[a-z0-9._-]+$/i.test(clean)) {
    return new RegExp(`(^|[^a-z0-9_])${escapeRegExp(clean)}([^a-z0-9_]|$)`, "iu").test(goal);
  }
  return goal.toLowerCase().includes(clean.toLowerCase());
}

function uniqueTools(items: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function buildRecommendedTools(params: {
  profile: ReasoningProfile;
  taskType: string;
  specializedWorkflow: SpecializedWorkflowHint | null;
  projectState: PrepareTaskResult["project"]["state"];
  hasAvailableSkill: boolean;
  codeIntelIntent: IntelligenceIntent | null;
  codeIntel: PreparedCodeIntelligence;
}): string[] {
  const { profile, taskType, specializedWorkflow, projectState, hasAvailableSkill, codeIntelIntent, codeIntel } = params;

  if (profile === "none") return [];
  if (profile === "workflow" && specializedWorkflow) return [specializedWorkflow.tool];

  const tools: string[] = [];
  if (projectState === "missing" || projectState === "candidates") {
    tools.push("workspace_list");
  }
  if (hasAvailableSkill) {
    tools.push("agent_skill_read");
  }

  if (profile === "fast") {
    tools.push("code_find", "code_source_search", "file_read", "code_patch");
    return uniqueTools(tools);
  }

  if (taskType === "docs_lookup") {
    tools.push("memory_query", "file_read");
    return uniqueTools(tools);
  }

  tools.push("memory_query");
  if (profile === "research") {
    tools.push("knowledge_search");
  }

  if (codeIntelIntent && (!codeIntel || codeIntel.state !== "planned")) {
    tools.push("code_intelligence_plan");
  }

  if (codeIntel?.state === "planned") {
    if (codeIntel.graph_route === "probe_standalone_before_use") {
      if (codeIntelIntent === "impact") {
        tools.push("gitnexus.impact", "serena.find_referencing_symbols");
      } else if (codeIntelIntent === "call_chain") {
        tools.push("gitnexus.query/context", "serena.find_symbol", "serena.find_referencing_symbols");
      }
      if (codeIntel.managed_route_tool) {
        tools.push(codeIntel.managed_route_tool);
      }
    } else {
      tools.push("code_source_search", "file_read");
    }
  } else if (codeIntel?.state === "unavailable") {
    tools.push(...codeIntel.fallback);
  }

  if (profile === "standard") {
    tools.push("code_find", "code_source_search", "file_read", "code_patch");
  } else if (profile === "deep") {
    tools.push("code_source_search", "file_read", "dev_run", "jetbrains_execute_run_configuration", "engineering_memory_capture");
  } else if (profile === "research") {
    tools.push("code_source_search", "file_read");
  }

  const filtered =
    codeIntel?.state === "planned" && codeIntel.graph_route === "skip_graph_use_current_source"
      ? tools.filter((t) => !t.startsWith("gitnexus."))
      : tools;

  return uniqueTools(filtered);
}

function fitBudget(result: PrepareTaskResult): PrepareTaskResult {
  const byteSize = () => Buffer.byteLength(JSON.stringify(result), "utf8");
  if (byteSize() < MAX_PREPARE_BYTES) return result;

  if (result.code_intelligence?.state === "planned" && result.code_intelligence.effective_steps.length > 4) {
    result.code_intelligence = {
      ...result.code_intelligence,
      effective_steps: result.code_intelligence.effective_steps.slice(0, 4),
    };
  }
  if (byteSize() < MAX_PREPARE_BYTES) return result;

  if (result.project.candidates && result.project.candidates.length > 2) {
    result.project = {
      ...result.project,
      candidates: result.project.candidates.slice(0, 2),
    };
  }
  if (byteSize() < MAX_PREPARE_BYTES) return result;

  if (result.profile_guidance) {
    result.profile_guidance = {
      ...result.profile_guidance,
      steps: result.profile_guidance.steps.slice(0, 3),
      evidence: result.profile_guidance.evidence.slice(0, 1),
      verification: result.profile_guidance.verification.slice(0, 1),
    };
  }
  return result;
}

export async function prepareTask(
  input: {
    goal: string;
    project_id?: string;
    client_supports_subagents?: boolean;
  },
  depsOverride?: Partial<PrepareDeps>,
): Promise<PrepareTaskResult> {
  const deps = { ...defaultDeps(), ...depsOverride };
  const goal = input.goal.trim();
  const classification = classifyTask(goal);
  const degradations: string[] = [];

  const skills: PreparedSkill[] = classification.skills.map((rec) => {
    const availability = deps.catalog.checkAvailability(rec.id);
    if (!availability.available) {
      degradations.push(`SKILL_UNAVAILABLE:${rec.id}:${availability.reason ?? "UNAVAILABLE"}`);
    }
    return {
      id: rec.id,
      name: availability.name,
      load: rec.load,
      reason: rec.reason,
      available: availability.available,
      sha256: availability.sha256,
      source_commit: availability.source_commit,
    };
  });

  const isEngineering = classification.profile !== "none" && classification.profile !== "workflow";
  let project: PrepareTaskResult["project"];
  if (!isEngineering) {
    project = {
      project_id: input.project_id ?? null,
      state: "not_applicable",
    };
  } else {
    let listedProjects: ApprovedProjectSummary[] = [];
    let listOk = true;
    try {
      listedProjects = await deps.listProjects();
    } catch {
      listOk = false;
      degradations.push("PROJECT_LIST_UNAVAILABLE");
    }

    if (input.project_id) {
      const provided = listedProjects.find((p) => p.project_id === input.project_id);
      const otherNamed = listedProjects.find(
        (p) =>
          p.project_id !== input.project_id &&
          p.name !== provided?.name &&
          p.name.trim().length >= 3 &&
          projectMatchesGoal(p.name, goal),
      );
      project = {
        project_id: input.project_id,
        state: "provided",
        ...(otherNamed
          ? {
              mismatch_hint: `Goal mentions approved project '${otherNamed.name}' (${otherNamed.project_id}) which differs from provided project_id '${input.project_id}'.`,
            }
          : {}),
      };
    } else if (!listOk) {
      project = { project_id: null, state: "missing" };
    } else {
      const candidates = listedProjects.filter((p) => projectMatchesGoal(p.name, goal)).slice(0, 5);
      project =
        candidates.length > 0
          ? { project_id: null, state: "candidates", candidates }
          : { project_id: null, state: "missing" };
    }
  }

  let codeIntel: PreparedCodeIntelligence = null;
  if (isEngineering && input.project_id && classification.code_intelligence_intent) {
    const intent = classification.code_intelligence_intent;
    try {
      const plan = await deps.codeIntelligencePlan(input.project_id, intent, goal.slice(0, 500));
      codeIntel = {
        state: "planned",
        intent,
        graph_route: plan.graph_route,
        effective_steps: plan.effective_steps,
        gitnexus_state: plan.gitnexus_index?.state ?? "unknown",
        managed_route_tool: plan.managed_route?.tool ?? null,
      };
    } catch (error) {
      const rawCode = error instanceof Error ? error.message : "UNKNOWN";
      const code = /^[A-Z][A-Z0-9_]{2,60}$/.test(rawCode) ? rawCode : "UNKNOWN";
      degradations.push(`CODE_INTELLIGENCE_PLAN_UNAVAILABLE:${code}`);
      codeIntel = {
        state: "unavailable",
        intent,
        reason: code,
        fallback: ["code_source_search", "file_read"],
      };
    }
  }

  const clientAdaptation: string[] = [];
  if (isEngineering && input.client_supports_subagents !== true) {
    clientAdaptation.push(
      "No native subagents assumed: run subagent steps sequentially in this chat and disclose it.",
    );
  }

  const recommendedTools = buildRecommendedTools({
    profile: classification.profile,
    taskType: classification.type,
    specializedWorkflow: classification.specialized_workflow,
    projectState: project.state,
    hasAvailableSkill: skills.some((s) => s.available),
    codeIntelIntent: classification.code_intelligence_intent,
    codeIntel,
  });

  const result: PrepareTaskResult = {
    ok: true,
    schema: "codepilot-agent-prepare-v1",
    task: {
      type: classification.type,
      profile: classification.profile,
      matched_signals: classification.matched_signals,
    },
    specialized_workflow: classification.specialized_workflow,
    project,
    skills,
    recommended_tools: recommendedTools,
    profile_guidance: getProfileGuidance(classification.profile),
    context_strategy: classification.context_strategy,
    code_intelligence: codeIntel,
    client_adaptation: clientAdaptation,
    failure_policy: FAILURE_POLICY,
    degradations,
    advisory: ADVISORY_NOTICE,
  };

  return fitBudget(result);
}
