import type Database from "better-sqlite3";
import { getApprovedProject, type ApprovedProject } from "../../workspace/registry.js";
import { walkRelations } from "../relationships/traverse.js";
import { relationsEnabled } from "../relationships/store.js";
import { routeAdaptive, type AdaptiveDiagnostics } from "../retrieval/adaptive.js";
import { fallbackFreshness, readEvidenceRows, verifyMemoryEvidence } from "../evidence/freshness.js";
import { evidenceLocator } from "../evidence/validators.js";
import type { CodeLocator, EvidenceRow, MemoryFreshness } from "../evidence/types.js";
import { syncLexicalIndex } from "../retrieval/lexical-index.js";
import { identifiers, normalizeQuery, normalizeText } from "../retrieval/normalize.js";
import { memoryVisibility, visibleMemorySql, type MemoryRow, type Revision } from "../retrieval/policy.js";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { memoryRevision } from "../retrieval/revision.js";
import { searchLegacy, searchLexical, type LexicalHit } from "../retrieval/search.js";
import { openDatabase } from "../tasks.js";
import { contextExcerpt, estimateContextTokens } from "./budget.js";
import { readContextTask, type ContextTask } from "./task.js";

type BuildOptions = {
  project_id: string; task_goal?: string; task_id?: string; max_tokens?: number;
  include_evidence?: boolean; include_task_history?: boolean; include_related?: boolean;
  selected_memory_ids?: string[];
};
type Ref = { kind: string; ref: string };
type Instruction = {
  memory_id: string; title: string; text: string; source: Ref; verification_status: string;
  authority: "approved_project_instruction"; subordinate_to_host_policy: true; usable_as_current_fact: false;
};
type Knowledge = {
  memory_id: string; title: string; excerpt: string; source: Ref; verification_status: "verified";
  usable_as_current_fact: true; match_kind: string; evidence_ids: string[];
};
type Lead = { memory_id: string; title: string; verification_status: string; reason: string; usable_as_current_fact: false };
type EvidenceRef = {
  evidence_id: string; memory_id: string; evidence_type: string | null; path: string | null; line_start: number | null;
  line_end: number | null; fingerprint: string | null; observed_at: string | null;
  locator: { reference_id: string | null; version: string | null; artifact_id?:string; archive_entries?:string[]; member_sha256?:string; code_locator?:CodeLocator; code_locator_verified?:false } | null;
};
type Capsule = {
  version: 2;
  estimated: true;
  estimated_tokens: number;
  decisions: Array<{ memory_id: string; category: string; title: string; status: string; source: Ref; stale: false; stale_reason: null }>;
  sections: {
    project: { project_id: string; branch: string | null; head: string | null; revision_available: boolean };
    constraints: Instruction[];
    relevant_knowledge: Knowledge[];
    evidence: EvidenceRef[];
    task_history: (ContextTask & { authority: "untrusted_task_history" }) | null;
    open_questions: Lead[];
    related: unknown[];
    omitted: { count: number; memory_ids: string[]; reasons: string[] };
  };
  warnings: string[];
  truncated: boolean;
  degraded_reason: string | null;
  retrieval: { mode: "legacy" | "lexical" | "hybrid" | "unavailable"; semantic_ready: boolean; semantic_reason: string | null; adaptive?: AdaptiveDiagnostics };
};
type Selection = { row: MemoryRow; match: string; evidence: EvidenceRow[]; freshness: MemoryFreshness; reviewed: boolean };

function emptyCapsule(projectId: string, revision: Revision): Capsule {
  return {
    version: 2, estimated: true, estimated_tokens: 0, decisions: [],
    sections: { project: { project_id: projectId, branch: revision.branch, head: revision.head, revision_available: Boolean(revision.head) },
      constraints: [], relevant_knowledge: [], evidence: [], task_history: null, open_questions: [], related: [],
      omitted: { count: 0, memory_ids: [], reasons: [] } },
    warnings: [], truncated: false, degraded_reason: null,
    retrieval: { mode: "unavailable", semantic_ready: false, semantic_reason: null },
  };
}

function measure(capsule: Capsule) {
  // Include the MCP data envelope as well as the capsule. Structured and
  // textual encodings are alternate representations of the same payload.
  const base = estimateContextTokens({ ok: true, project_id: capsule.sections.project.project_id, data: { ...capsule, estimated_tokens: 0 } });
  let total = base;
  while (total !== base + String(total).length - 1) total = base + String(total).length - 1;
  capsule.estimated_tokens = total;
  return capsule.estimated_tokens;
}

function tryAdd<T>(capsule: Capsule, items: T[], values: T[], max: number) {
  items.push(...values);
  if (measure(capsule) <= max) return true;
  items.splice(items.length - values.length, values.length);
  return false;
}

function omit(capsule: Capsule, reason: string, id?: string) {
  capsule.truncated = true;
  capsule.sections.omitted.count++;
  if (!capsule.sections.omitted.reasons.includes(reason) && capsule.sections.omitted.reasons.length < 4) capsule.sections.omitted.reasons.push(reason);
  if (id && !capsule.sections.omitted.memory_ids.includes(id) && capsule.sections.omitted.memory_ids.length < 12) capsule.sections.omitted.memory_ids.push(id);
}

function addTaskHistory(capsule: Capsule, task: ContextTask, max: number) {
  const original = { ...task, authority: "untrusted_task_history" } as const;
  capsule.sections.task_history = original;
  if (measure(capsule) <= Math.min(max - 250, 900)) return;
  // Keep the recorded next action intact whenever the total budget can hold
  // it. Shorten optional history fields before touching that checkpoint.
  capsule.sections.task_history = {
    ...original, goal: contextExcerpt(task.goal, 160),
    latest_checkpoint: task.latest_checkpoint ? { ...task.latest_checkpoint, summary: contextExcerpt(task.latest_checkpoint.summary, 140) } : null,
    plan: task.plan ? { ...task.plan, constraints: task.plan.constraints.slice(0, 3).map((value) => contextExcerpt(value, 100)) } : null,
  };
  if (measure(capsule) > max - 180) {
    capsule.sections.task_history.latest_checkpoint = null;
    capsule.sections.task_history.plan = null;
    capsule.sections.task_history.goal = contextExcerpt(task.goal, 60);
  }
  if (measure(capsule) > max - 180 && task.next_action) capsule.sections.task_history.next_action = contextExcerpt(task.next_action, 140);
  if (measure(capsule) > max - 140) capsule.sections.task_history = null;
  if (JSON.stringify(capsule.sections.task_history) !== JSON.stringify(original)) omit(capsule, "TASK_HISTORY_BUDGET");
}

function boundedQuery(value: string) {
  const chars = [...normalizeText(scrubMemoryText(value))].slice(0, 180);
  while (chars.length) {
    const query = chars.join("").trim();
    if (!query) return null;
    try { return normalizeQuery(query).terms.length ? query : null; }
    catch { chars.length = Math.floor(chars.length * .75); }
  }
  return null;
}

function goalQueries(goal: string, task: ContextTask | null) {
  const content = goal + (task?.next_action ? " " + task.next_action : "");
  return [...new Set([...identifiers(scrubMemoryText(content)).slice(0, 4), boundedQuery(goal), task?.next_action && boundedQuery(task.next_action)]
    .filter((value): value is string => Boolean(value)))];
}

function candidateRows(db: Database.Database, project: ApprovedProject, revision: Revision, queries: string[], lexical: boolean, evidenceAware: boolean, routed?: { query: string; hits: LexicalHit[] }, selected?: string[]) {
  const scope = memoryVisibility(project.project_id, revision, false, evidenceAware);
  const direct = db.prepare(`SELECT m.* FROM memories m WHERE ${visibleMemorySql} AND (m.category='constraint' OR (m.category='decision' AND m.source_kind='user'))
    ORDER BY (m.category='constraint') DESC,(m.source_kind='user') DESC,m.updated_at DESC,m.id LIMIT 13`).all(scope) as MemoryRow[];
  const matches = new Map<string, string>();
  if(selected!==undefined){for(const id of selected)matches.set(id,"agent_selected");}
  else for (const query of queries) {
    const hits = lexical ? (routed?.query === query ? routed.hits : searchLexical(db, scope, query, 12)) : searchLegacy(db, scope, query, 12).map(({ id }) => ({ id, match_kind: "legacy" }));
    for (const item of hits) if (!matches.has(item.id) && matches.size < 20) matches.set(item.id, item.match_kind);
  }
  const relevant = db.prepare(`SELECT m.* FROM memories m JOIN json_each(@ids) q ON q.value=m.id WHERE ${visibleMemorySql}
    ORDER BY CAST(q.key AS INTEGER)`).all({ ...scope, ids: JSON.stringify([...matches.keys()]) }) as MemoryRow[];
  if(selected!==undefined&&relevant.length!==selected.length)throw Error("MEMORY_NOT_FOUND");
  const reviewed = db.prepare(`SELECT DISTINCT e.memory_id FROM memory_events e JOIN memories m ON m.id=e.memory_id
    WHERE e.project_id=@projectId AND e.action='approve' AND m.project_id=e.project_id
    AND e.memory_id IN (SELECT value FROM json_each(@ids))`)
    .pluck().all({ ...scope, ids: JSON.stringify([...direct, ...relevant].map(({ id }) => id)) }) as string[];
  const rows = [...new Map([...direct.slice(0, 12), ...relevant].map((row) => [row.id, row])).values()];
  const evidence = readEvidenceRows(db, project.project_id, rows.map(({ id }) => id));
  return { direct, rows, matches, reviewed, evidence };
}

function reference(row: MemoryRow): Ref {
  return { kind: row.source_kind, ref: contextExcerpt(row.source_ref, 110) };
}

function finalize(capsule: Capsule, limit: number) {
  if (measure(capsule) > limit) {
    capsule.sections.omitted.memory_ids.length = 0;
    capsule.sections.omitted.reasons.length = 0;
  }
  if (measure(capsule) > limit) throw new Error("MEMORY_CONTEXT_BUDGET_TOO_SMALL");
  return capsule;
}

export async function buildMemoryContext(options: BuildOptions): Promise<Capsule> {
  const limit = options.max_tokens ?? 4_000;
  if (!Number.isInteger(limit) || limit < 256 || limit > 12_000 || (!options.task_goal && !options.task_id) ||
      (options.task_goal !== undefined && (!options.task_goal.trim() || options.task_goal.length > 2_000 || options.task_goal.includes("\0")))) {
    throw new Error("INVALID_MEMORY_CONTEXT_INPUT");
  }
  const selected=options.selected_memory_ids;
  if(selected!==undefined&&(!Array.isArray(selected)||selected.length>5||new Set(selected).size!==selected.length||selected.some(id=>typeof id!=="string"||!id||id.length>100)))throw Error("INVALID_MEMORY_CONTEXT_INPUT");
  const project = await getApprovedProject(options.project_id);
  const revision = memoryRevision(project.canonical_root);
  const capsule = emptyCapsule(project.project_id, revision);
  if (measure(capsule) > limit) throw new Error("MEMORY_CONTEXT_BUDGET_TOO_SMALL");
  const db = openDatabase();
  try {
    const task = options.task_id ? readContextTask(db, project, options.task_id) : null;
    const queries = goalQueries(options.task_goal ?? task?.goal ?? "", task);
    let lexical = process.env.CODEPILOT_MEMORY_LEXICAL_V2 === "1";
    const evidenceAware = process.env.CODEPILOT_MEMORY_FRESHNESS_V2 !== "0";
    if (lexical && selected===undefined) {
      try {
        if (!syncLexicalIndex(db, project.project_id).ready) { lexical = false; capsule.degraded_reason = "LEXICAL_INDEX_BUILDING"; }
      } catch { lexical = false; capsule.degraded_reason = "LEXICAL_INDEX_UNAVAILABLE"; }
    } else if (process.env.CODEPILOT_MEMORY_LEXICAL_V2 === "0") capsule.degraded_reason = "LEXICAL_DISABLED";
    let candidates;
    let routed: (Awaited<ReturnType<typeof routeAdaptive>> & { query: string }) | undefined;
    try {
      const goal = boundedQuery(options.task_goal ?? task?.goal ?? "");
      // Context assembly is not candidate discovery. Never spend model inference
      // on a result that this capsule cannot promote without agent judgment.
      if (lexical && goal && selected===undefined) routed = { query: goal, ...await routeAdaptive(db, memoryVisibility(project.project_id, revision, false, evidenceAware), goal, 12, "lexical") };
      candidates = db.transaction(() => candidateRows(db, project, revision, queries, lexical, evidenceAware, routed, selected))();
    }
    catch (error) {
      if(selected!==undefined)throw error;
      if (!lexical) throw new Error("MEMORY_CONTEXT_RETRIEVAL_UNAVAILABLE");
      lexical = false;
      capsule.degraded_reason = "LEXICAL_INDEX_UNAVAILABLE";
      candidates = db.transaction(() => candidateRows(db, project, revision, queries, false, evidenceAware))();
    }
    const adaptive = lexical ? routed?.diagnostics : undefined;
    capsule.retrieval = { mode: lexical ? adaptive?.strategy_used ?? "lexical" : "legacy", semantic_ready: adaptive?.semantic_ready ?? false,
      semantic_reason: adaptive?.reason ?? null, ...(adaptive ? { adaptive } : {}) };
    if (adaptive?.degraded && !capsule.degraded_reason) capsule.degraded_reason = adaptive.reason;
    if(selected!==undefined)tryAdd(capsule,capsule.warnings,["AGENT_SELECTION_IS_NOT_EVIDENCE"],limit-16);
    // Explicit agent-selected evidence must not be starved by unrelated
    // historical constraints. Keep the default automatic context fast;
    // selected context has its own bounded verification window.
    const verificationBudget = { now: Date.now(), remaining: 32, signal: AbortSignal.timeout(selected===undefined?450:2000) };
    const selections: Selection[] = [];
    const verificationOrder=selected===undefined?candidates.rows:[...candidates.rows].sort((a,b)=>{
      const ai=selected.indexOf(a.id),bi=selected.indexOf(b.id);
      return (ai<0?Infinity:ai)-(bi<0?Infinity:bi)||0;
    });
    for (const row of verificationOrder) {
      const evidence = candidates.evidence.filter((item) => item.memory_id === row.id);
      const freshness = evidenceAware ? await verifyMemoryEvidence(db, project, row, revision, evidence, verificationBudget)
        : fallbackFreshness(row, revision, verificationBudget.now, "FRESHNESS_DISABLED");
      selections.push({ row, evidence, freshness, match: candidates.matches.get(row.id) ?? "project_constraint",
        reviewed: candidates.reviewed.includes(row.id) });
    }
    if(selected!==undefined){const rank=new Map(candidates.rows.map((r,i)=>[r.id,i]));selections.sort((a,b)=>rank.get(a.row.id)!-rank.get(b.row.id)!);}
    if (candidates.direct.length > 12) omit(capsule, "CONSTRAINT_LIMIT", candidates.direct[12]!.id);
    const includeEvidence = options.include_evidence !== false;
    const pinned = new Set<string>();
    const constraintLimit = Math.min(limit - 300, Math.max(measure(capsule) + 350, Math.floor(limit * .25)));
    for (const { row, freshness, reviewed, evidence } of selections.filter(({ row }) => row.category === "constraint" ||
        (row.category === "decision" && row.source_kind === "user"))) {
      const approved = (freshness.usable_as_current_fact && reviewed) ||
        (reviewed && row.source_kind === "user" && !evidence.length && freshness.applicability === "applicable");
      if (!approved) continue;
      const instruction = {
        memory_id: row.id, title: contextExcerpt(row.title, 100), text: contextExcerpt(row.body, 280),
        source: reference(row), verification_status: freshness.verification_status,
        authority: "approved_project_instruction", subordinate_to_host_policy: true, usable_as_current_fact: false,
      } as const;
      const shortened = { ...instruction, text: contextExcerpt(row.body, 100) };
      if (tryAdd(capsule, capsule.sections.constraints, [instruction], constraintLimit)) {
        pinned.add(row.id);
        if (instruction.text !== scrubMemoryText(row.body).trim()) omit(capsule, "CONSTRAINT_EXCERPT", row.id);
      } else if (shortened.text !== instruction.text && tryAdd(capsule, capsule.sections.constraints, [shortened], constraintLimit)) {
        pinned.add(row.id);
        omit(capsule, "CONSTRAINT_EXCERPT", row.id);
      } else omit(capsule, "CONSTRAINT_BUDGET", row.id);
    }
    if (task && options.include_task_history !== false) addTaskHistory(capsule, task, limit);
    const lineage = new Set<string>();
    for (const { row, evidence, freshness, match } of selections) {
      if (!candidates.matches.has(row.id) || pinned.has(row.id)) continue;
      if (!freshness.usable_as_current_fact) {
        const lead = { memory_id: row.id, title: contextExcerpt(row.title, 100), verification_status: freshness.verification_status,
          reason: freshness.reason, usable_as_current_fact: false } as const;
        if (capsule.sections.open_questions.length >= 4 || !tryAdd(capsule, capsule.sections.open_questions, [lead], limit - 950)) {
          omit(capsule, "VALIDATION_LEAD_BUDGET", row.id);
        }
        continue;
      }
      const family = row.supersedes_id ?? row.id;
      if (lineage.has(family)) continue;
      if (capsule.sections.relevant_knowledge.length >= 5) { omit(capsule, "KNOWLEDGE_LIMIT", row.id); continue; }
      const references = evidence.filter((item) => freshness.verification_evidence.some((check) => check.evidence_id === item.id &&
        ["unchanged", "verified_observation"].includes(check.result))).slice(0, 3);
      const entry = { memory_id: row.id, title: contextExcerpt(row.title, 110), excerpt: contextExcerpt(row.body, 420), source: reference(row),
        verification_status: "verified", usable_as_current_fact: true, match_kind: match, evidence_ids: references.map(({ id }) => id) } as const;
      if (!tryAdd(capsule, capsule.sections.relevant_knowledge, [entry], limit - 340)) {
        const short = { ...entry, excerpt: contextExcerpt(row.body, 140) };
        if (!tryAdd(capsule, capsule.sections.relevant_knowledge, [short], limit - 340)) { omit(capsule, "KNOWLEDGE_BUDGET", row.id); continue; }
        omit(capsule, "KNOWLEDGE_EXCERPT", row.id);
      } else if (entry.excerpt !== scrubMemoryText(row.body).trim()) omit(capsule, "KNOWLEDGE_EXCERPT", row.id);
      lineage.add(family);
      if (!includeEvidence) continue;
      const checked = references.map((item) => {
        const locator = evidenceLocator(item.locator_json);
        return { evidence_id: item.id, memory_id: row.id, evidence_type: item.evidence_type,
          path: item.path ? contextExcerpt(item.path, 180) : null, line_start: item.line_start, line_end: item.line_end,
          fingerprint: item.fingerprint, observed_at: item.observed_at,
          locator: locator ? { reference_id: locator.reference_id, version: locator.version, ...(locator.artifact_id?{artifact_id:locator.artifact_id}:{}), ...(locator.archive_entries&&locator.member_sha256?{archive_entries:locator.archive_entries,member_sha256:locator.member_sha256}:{}), ...(locator.code_locator?{code_locator:locator.code_locator,code_locator_verified:false as const}:{}) } : null };
      });
      if (!tryAdd(capsule, capsule.sections.evidence, checked, limit - 180)) omit(capsule, "EVIDENCE_BUDGET", row.id);
    }
    for (const entry of [...capsule.sections.constraints, ...capsule.sections.relevant_knowledge].slice(0, 5)) {
      const row = selections.find(({ row }) => row.id === entry.memory_id)!.row;
      tryAdd(capsule, capsule.decisions, [{ memory_id: row.id, category: row.category, title: entry.title,
        status: row.status, source: entry.source, stale: false, stale_reason: null }], limit - 100);
    }
    if (!capsule.sections.relevant_knowledge.length) tryAdd(capsule, capsule.warnings, ["NO_VERIFIED_RELEVANT_KNOWLEDGE"], limit - 16);
    if(selected===undefined&&process.env.CODEPILOT_MEMORY_SEMANTIC==="active")tryAdd(capsule,capsule.warnings,["FOR_SEMANTIC_DISCOVERY_USE_MEMORY_QUERY_THEN_SELECT_IDS"],limit-16);
    if (!evidenceAware) tryAdd(capsule, capsule.warnings, ["FRESHNESS_DISABLED"], limit - 16);
    if (options.include_related) {
      if (!relationsEnabled()) tryAdd(capsule, capsule.warnings, ["RELATION_GRAPH_UNAVAILABLE"], limit - 16);
      else {
        const seen = new Set<string>();
        for (const seed of capsule.sections.relevant_knowledge.slice(0,2)) {
          try {
            const graph = await walkRelations(db, project, revision, {project_id:project.project_id,memory_id:seed.memory_id,depth:1,limit:4});
            for (const edge of graph.edges) {
              if (seen.has(edge.relation_id) || edge.historical || edge.verification_status==="needs_review") continue;
              seen.add(edge.relation_id);
              const neighbor = graph.nodes.find(n=>n.memory_id===(edge.from_memory_id===seed.memory_id?edge.to_memory_id:edge.from_memory_id));
              if (!neighbor || !neighbor.usable_as_current_fact || !evidenceAware) continue;
              const related = {relation_id:edge.relation_id,relation_type:edge.relation_type,from_memory_id:edge.from_memory_id,to_memory_id:edge.to_memory_id,
                title:contextExcerpt(neighbor.title,100),verification_status:edge.verification_status,usable_as_current_fact:false,source_ref:contextExcerpt(edge.source_ref,110)};
              if (!tryAdd(capsule,capsule.sections.related,[related],limit-100)) omit(capsule,"RELATION_BUDGET",neighbor.memory_id);
              if(edge.relation_type==="contradicts")tryAdd(capsule,capsule.warnings,["REVIEW_CONFLICTING_EVIDENCE"],limit-16);
            }
            if(graph.truncated)tryAdd(capsule,capsule.warnings,["RELATION_GRAPH_TRUNCATED"],limit-16);
          } catch {tryAdd(capsule,capsule.warnings,["RELATION_GRAPH_UNAVAILABLE"],limit-16);}
        }
      }
    }
    const confirmed=await getApprovedProject(project.project_id),latestRevision=memoryRevision(confirmed.canonical_root);
    if(confirmed.approval_id!==project.approval_id||confirmed.canonical_root!==project.canonical_root||JSON.stringify(latestRevision)!==JSON.stringify(revision))throw Error("MEMORY_CONTEXT_SNAPSHOT_CHANGED");
    db.transaction(()=>{
      for(const row of candidates.rows){
        const latest=db.prepare("SELECT * FROM memories WHERE project_id=? AND id=?").get(project.project_id,row.id);
        if(JSON.stringify(latest)!==JSON.stringify(row))throw Error("MEMORY_CONTEXT_SNAPSHOT_CHANGED");
      }
      if(JSON.stringify(readEvidenceRows(db,project.project_id,candidates.rows.map(r=>r.id)))!==JSON.stringify(candidates.evidence))throw Error("MEMORY_CONTEXT_SNAPSHOT_CHANGED");
    })();
    return finalize(capsule, limit);
  } finally { db.close(); }
}

export function degradedTaskCapsule(projectId: string, reason: string, maxTokens = 4_000,
  task?: Pick<ContextTask, "task_id" | "goal" | "mode" | "state" | "next_action">) {
  const capsule = emptyCapsule(projectId, { branch: null, head: null });
  capsule.degraded_reason = reason;
  capsule.warnings.push("CONTEXT_UNAVAILABLE");
  if (task) addTaskHistory(capsule, { ...task, goal: scrubMemoryText(task.goal),
    next_action: task.next_action ? scrubMemoryText(task.next_action) : null, latest_checkpoint: null, plan: null }, maxTokens);
  return finalize(capsule, maxTokens);
}
