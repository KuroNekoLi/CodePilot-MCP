import Database from "better-sqlite3";
import { observationEvidence } from "../../oracle/observations.js";
import { getApprovedProject } from "../../workspace/registry.js";
import { walkRelations } from "../relationships/traverse.js";
import { memoryVisibility, visibleMemorySql } from "../retrieval/policy.js";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { memoryRevision } from "../retrieval/revision.js";
import { getDatabasePath } from "../tasks.js";
import type { EvidenceRow } from "./types.js";
import { checkEvidence, evidenceLocator } from "./validators.js";

type Row = EvidenceRow & { title: string };
export async function observationLinks(input: {
  project_id: string; memory_id?: string | undefined;
  observation_id?: string | undefined; comparison_id?: string | undefined;
  limit: number; after_id: string; include_related: boolean;
}) {
  const { project_id, memory_id, observation_id, comparison_id, limit, after_id } = input;
  if (Boolean(memory_id) === Boolean(observation_id) || (comparison_id && !observation_id) ||
    !Number.isInteger(limit) || limit < 1 || limit > 50 || after_id.length > 100 || after_id.includes("\0")) {
    throw Error("INVALID_OBSERVATION_LINK_QUERY");
  }
  const project = await getApprovedProject(project_id);
  const revision = memoryRevision(project.canonical_root);
  const scope = memoryVisibility(project_id, revision, false, true);
  const db = new Database(getDatabasePath(), { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    if (!db.prepare("PRAGMA table_info(memory_evidence)").all().some(r => (r as { name: string }).name === "locator_json")) {
      throw Error("MEMORY_VALIDATION_UNAVAILABLE");
    }
    const load = () => {
      if (memory_id && !db.prepare(`SELECT 1 FROM memories m WHERE m.id=@memory AND ${visibleMemorySql}`).get({ ...scope, memory: memory_id })) {
        throw Error("MEMORY_NOT_FOUND");
      }
      return db.prepare(`SELECT e.*,m.title FROM memory_evidence e JOIN memories m ON m.id=e.memory_id
        WHERE ${visibleMemorySql} AND e.verification_method='oracle_observation_receipt'
        AND e.id>@after AND (@memory IS NULL OR m.id=@memory)
        AND (@observation IS NULL OR CASE WHEN json_valid(e.locator_json)
          THEN json_extract(e.locator_json,'$.observation_id')=@observation ELSE 0 END)
        ORDER BY e.id LIMIT @limit`).all({ ...scope, after: after_id, memory: memory_id ?? null,
          observation: observation_id ?? null, limit: limit + 1 }) as Row[];
    };
    const rows = db.transaction(load)();
    const comparison = observation_id && comparison_id
      ? await observationEvidence(project_id, observation_id, comparison_id) : undefined;
    const signal = AbortSignal.timeout(2000);
    const links = [];
    for (const row of rows.slice(0, limit)) {
      const locator = evidenceLocator(row.locator_json);
      const checked = await checkEvidence(row, { projectId: project_id, root: project.canonical_root,
        independentDecisionSeen: false, now: Date.now(), signal });
      links.push({ memory_id: row.memory_id, evidence_id: row.id, title: scrubMemoryText(row.title).slice(0, 160),
        observation_id: locator?.observation_id ?? null, environment: locator?.environment ?? null,
        observed_at: row.observed_at, expires_at: row.expires_at, verification: checked.result,
        usable_as_current_fact: false });
    }
    const impacts = [];
    const seeds = [...new Set(links.filter(link => comparison?.comparison === "changed" ||
      ["changed", "expired"].includes(link.verification.result)).map(link => link.memory_id))];
    const warnings = [];
    if (input.include_related) {
      if (seeds.length > 3) warnings.push("IMPACT_SEED_LIMIT");
      for (const id of seeds.slice(0, 3)) {
        try {
          const graph = await walkRelations(db, project, revision, { project_id, memory_id: id, depth: 1, limit: 10 }, true);
          impacts.push(...graph.suggestions);
          if (graph.truncated) warnings.push("IMPACT_GRAPH_TRUNCATED");
        } catch { warnings.push("IMPACT_GRAPH_UNAVAILABLE"); }
      }
    }
    const latest = await getApprovedProject(project_id);
    if (latest.approval_id !== project.approval_id || latest.canonical_root !== project.canonical_root ||
      JSON.stringify(memoryRevision(latest.canonical_root)) !== JSON.stringify(revision) ||
      JSON.stringify(db.transaction(load)()) !== JSON.stringify(rows)) throw Error("OBSERVATION_LINKS_SNAPSHOT_CHANGED");
    return { links, next_after_id: rows.length > limit ? links.at(-1)?.evidence_id ?? null : null,
      comparison: comparison ? { baseline: comparison.observation, successor: comparison.successor,
        result: comparison.comparison } : null,
      affected_memory_ids: seeds, related_impact: impacts, warnings: [...new Set(warnings)],
      automatic_mutation: false, usable_as_current_fact: false };
  } finally { db.close(); }
}
