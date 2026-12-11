import { isEngineeringLead, ENGINEERING_HISTORY_PREFIX, ENGINEERING_LINK_PREFIX } from "../engineering-markers.js";

export type MemoryCategory = "decision" | "constraint" | "bug_cause" | "api_fact" | "postman_sync";
export type MemorySourceKind = "user" | "file" | "commit" | "task";
export type MemoryScope = "project" | "branch";
export type Revision = { branch: string | null; head: string | null };
export type MemoryRow = {
  id: string; project_id: string; category: MemoryCategory; title: string; body: string;
  status: string; confidence: number; sensitivity: "public" | "internal"; source_kind: MemorySourceKind;
  source_ref: string; scope: MemoryScope; branch_scope: string | null; valid_from_sha: string | null;
  last_verified_sha: string | null; supersedes_id: string | null; created_at: string; updated_at: string;
};

export const revisionBoundCategories = ["api_fact", "postman_sync", "bug_cause"] as const;
const revisionBoundCategorySql = revisionBoundCategories.map((category) => "'" + category + "'").join(",");

// SQL assumes the authoritative memories row is aliased as m. These same
// predicates apply before the candidate limit in every retrieval mode.
export const visibleMemorySql = `m.project_id = @projectId
  AND m.sensitivity IN ('public', 'internal')
  AND (m.scope = 'project' OR (m.scope = 'branch' AND m.branch_scope = @branch))
  AND (@historical = 1 OR (substr(m.source_ref,1,${ENGINEERING_HISTORY_PREFIX.length}) <> '${ENGINEERING_HISTORY_PREFIX}' AND substr(m.source_ref,1,${ENGINEERING_LINK_PREFIX.length}) <> '${ENGINEERING_LINK_PREFIX}'))
  AND ((@historical = 1 AND m.status IN ('approved','active','stale','superseded'))
    OR (m.status IN ('approved','active') AND (
      @evidenceAware = 1 OR m.category NOT IN (${revisionBoundCategorySql})
      OR m.last_verified_sha IS NULL OR @head IS NULL OR m.last_verified_sha = @head)))`;

export function memoryVisibility(projectId: string, current: Revision, historical = false, evidenceAware = false) {
  return { projectId, branch: current.branch === "HEAD" ? null : current.branch, head: current.head, historical: Number(historical), evidenceAware: Number(evidenceAware) };
}

export type VisibilityParams = ReturnType<typeof memoryVisibility>;

export function staleReason(row: MemoryRow, current: Revision): string | null {
  if (row.scope === "branch" && (!current.branch || current.branch === "HEAD" || row.branch_scope !== current.branch)) return "branch_changed";
  if (row.status === "stale") return "marked_stale";
  if (row.status === "superseded") return "superseded";
  if (revisionBoundCategories.some((category) => category === row.category) &&
      row.last_verified_sha && current.head && row.last_verified_sha !== current.head) return "source_revision_changed";
  return null;
}

export function memoryIsVisible(row: MemoryRow, projectId: string, current: Revision, historical = false, evidenceAware = false): boolean {
  return row.project_id === projectId && ["public", "internal"].includes(row.sensitivity)
    && staleReason(row, current) !== "branch_changed"
    && (historical || !isEngineeringLead(row.source_ref))
    && (historical ? ["approved", "active", "stale", "superseded"].includes(row.status)
      : ["approved", "active"].includes(row.status) && (evidenceAware || staleReason(row, current) === null));
}
