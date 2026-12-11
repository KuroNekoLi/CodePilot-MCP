import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import Database from "better-sqlite3";
import { getApprovedProject, requireProjectWriteAccess, type ApprovedProject } from "../../workspace/registry.js";
import { memoryRevision } from "../retrieval/revision.js";
import { memoryVisibility, visibleMemorySql, type MemoryRow, type Revision } from "../retrieval/policy.js";
import { getDatabasePath, openDatabase } from "../tasks.js";
import { EVIDENCE_SCHEMA_VERSION } from "../migrations/evidence.js";
import { stampOf } from "./files.js";
import { checkEvidence, evidenceLocator, type EvidenceCheck } from "./validators.js";
import type { EvidenceRow, EvidenceResult, MemoryFreshness, VerificationStatus } from "./types.js";

import { isEngineeringLead } from "../engineering-markers.js";

export const FRESHNESS_POLICY_VERSION = 1;
const DEFAULT_MAX_EVIDENCE = 20;
type Bound = { now: number; signal?: AbortSignal; remaining: number };

export function readEvidenceRows(db: Database.Database, projectId: string, ids: string[]) {
  if (!ids.length) return [] as EvidenceRow[];
  return db.prepare(`SELECT e.* FROM memory_evidence e JOIN memories m ON m.id=e.memory_id
    WHERE m.project_id=? AND e.memory_id IN (SELECT value FROM json_each(?)) ORDER BY e.id`)
    .all(projectId, JSON.stringify(ids)) as EvidenceRow[];
}

export function fallbackFreshness(row: MemoryRow, revision: Revision, now: number, reason: string): MemoryFreshness {
  const applicability = row.scope === "project" ? "applicable" : !revision.branch ? "unknown" :
    revision.branch === row.branch_scope ? "applicable" : "wrong_branch";
  return { lifecycle_status: row.status, verification_status: "unknown", applicability,
    reason: applicability === "wrong_branch" ? "WRONG_BRANCH" : applicability === "unknown" ? "BRANCH_UNAVAILABLE" : isEngineeringLead(row.source_ref) ? "HISTORICAL_ENGINEERING_OR_NAVIGATION_LEAD" : reason,
    checked_at: new Date(now).toISOString(), policy_version: FRESHNESS_POLICY_VERSION, usable_as_current_fact: false, verification_evidence: [] };
}

function independentDecisionSeen(db: Database.Database, row: MemoryRow, evidence: EvidenceRow, revision: Revision) {
  const reference = evidenceLocator(evidence.locator_json)?.reference_id;
  if (evidence.evidence_type !== "user_decision" || !reference || !["decision", "constraint"].includes(row.category)) return false;
  return Boolean(db.prepare(`SELECT 1 FROM memory_events e JOIN memories m ON m.id=e.memory_id AND m.project_id=e.project_id
    WHERE (m.id=@reference OR e.id=@reference) AND e.action='approve' AND m.id<>@memoryId AND m.source_kind='user'
      AND m.category IN ('decision','constraint') AND ${visibleMemorySql} LIMIT 1`)
    .get({ ...memoryVisibility(row.project_id, revision), reference, memoryId: row.id }));
}

export async function verifyMemoryEvidence(db: Database.Database, project: ApprovedProject, row: MemoryRow, revision: Revision,
  evidence: EvidenceRow[], budget: Bound): Promise<MemoryFreshness> {
  const start = fallbackFreshness(row, revision, budget.now, "NO_SUPPORTING_EVIDENCE");
  if (row.project_id !== project.project_id || start.applicability !== "applicable") return start;
  if (!["approved", "active"].includes(row.status)) return { ...start, reason: "HISTORICAL_LIFECYCLE" };
  if (!evidence.length) return start;
  const checks: Array<{ critical: boolean; result: EvidenceResult }> = [];
  for (const item of evidence) {
    if (item.memory_id !== row.id) continue;
    const critical = evidenceLocator(item.locator_json)?.critical ?? true;
    if (budget.remaining <= 0 || budget.signal?.aborted) {
      checks.push({ critical, result: { evidence_id: item.id, evidence_type: item.evidence_type, result: "unavailable",
        reason: "VERIFICATION_BUDGET_EXCEEDED", method: "none", checked_at: start.checked_at } });
      continue;
    }
    budget.remaining--;
    const check = await checkEvidence(item, { projectId: project.project_id, root: project.canonical_root,
      independentDecisionSeen: independentDecisionSeen(db, row, item, revision), now: budget.now, ...(budget.signal ? { signal: budget.signal } : {}) });
    checks.push({ critical, result: check.result });
  }
  const disruption = checks.find((entry) => entry.critical && ["changed", "missing", "expired"].includes(entry.result.result));
  const unverified = checks.filter((entry) => !["unchanged", "verified_observation"].includes(entry.result.result));
  const verifiedSource = checks.some(({ result }) => result.result === "unchanged" ||
    (result.result === "verified_observation" && result.evidence_type === "user_decision"));
  let verification_status: VerificationStatus = "unknown";
  let reason = unverified[0]?.result.reason ?? "NO_SUPPORTING_EVIDENCE";
  if (disruption) {
    verification_status = "needs_review";
    reason = disruption.result.reason;
  } else if (verifiedSource) {
    verification_status = unverified.length ? unverified.some(({ critical }) => critical) ? "needs_review" : "partial" : "verified";
    reason = unverified[0]?.result.reason ?? "SUPPORTING_EVIDENCE_UNCHANGED";
  } else if (checks.some(({ result }) => result.result === "verified_observation")) {
    verification_status = "partial";
    reason = "SUPPORTING_DEPENDENCY_UNSPECIFIED";
  }
  return { ...start, verification_status, reason: isEngineeringLead(row.source_ref) ? "HISTORICAL_ENGINEERING_OR_NAVIGATION_LEAD" : reason, usable_as_current_fact: verification_status === "verified" && !isEngineeringLead(row.source_ref),
    verification_evidence: checks.map(({ result }) => result) };
}

function evidenceVersion(rows: EvidenceRow[]) {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

export async function prepareApprovalRecheck(db: Database.Database, project: ApprovedProject, row: MemoryRow) {
  const evidence = readEvidenceRows(db, row.project_id, [row.id]);
  const checks: EvidenceCheck[] = [];
  const signal = AbortSignal.timeout(4_000);
  for (const item of evidence) {
    if (item.expires_at) {
      const observed = item.observed_at ? Date.parse(item.observed_at) : NaN;
      const expires = Date.parse(item.expires_at);
      if (!Number.isFinite(observed) || !Number.isFinite(expires) || expires <= observed || expires <= Date.now()) {
        throw new Error("MEMORY_EVIDENCE_REVIEW_REQUIRED");
      }
    }
    if (!item.path && !["external_artifact_sha256","oracle_observation_receipt"].includes(item.verification_method??"") && !(item.evidence_type === "git_commit" && item.commit_sha)) continue;
    const check = await checkEvidence(item, { projectId: row.project_id, root: project.canonical_root, independentDecisionSeen: false, now: Date.now(), signal });
    const historicalBytes=check.file&&(check.result.artifact_integrity==="verified"||check.result.observation_integrity==="verified");
    if (!["unchanged", "verified_observation"].includes(check.result.result) && !historicalBytes) throw new Error("MEMORY_EVIDENCE_REVIEW_REQUIRED");
    checks.push(check);
  }
  const approved = await getApprovedProject(row.project_id);
  if (approved.approval_id !== project.approval_id || approved.canonical_root !== project.canonical_root) throw new Error("MEMORY_REVIEW_SCOPE_CHANGED");
  const version = evidenceVersion(evidence);
  const commitGuard = () => {
    if (evidenceVersion(readEvidenceRows(db, row.project_id, [row.id])) !== version) throw new Error("MEMORY_EVIDENCE_REVIEW_REQUIRED");
    for (const { file } of checks) {
      if (!file) continue;
      try {
        if (realpathSync(file.realFile) !== file.realFile || stampOf(statSync(file.realFile, { bigint: true })) !== file.stamp || (file.registryFile&&(realpathSync(file.registryFile)!==file.registryFile||stampOf(statSync(file.registryFile,{bigint:true}))!==file.registryStamp))) {
          throw new Error("MEMORY_EVIDENCE_REVIEW_REQUIRED");
        }
      } catch { throw new Error("MEMORY_EVIDENCE_REVIEW_REQUIRED"); }
    }
  };
  return commitGuard;
}

const readValidationRows = (db: Database.Database, projectId: string, ids: string[]) =>
  db.prepare(`SELECT m.* FROM memories m WHERE m.project_id=@projectId AND m.sensitivity IN ('public','internal')
    AND m.status IN ('approved','active','stale','superseded')
    AND m.id IN (SELECT value FROM json_each(@ids)) ORDER BY m.id`)
    .all({ projectId, ids: JSON.stringify(ids) }) as MemoryRow[];

export async function validateMemories(projectId: string, ids: string[], mode: "check" | "refresh" = "check", actor = "local-cli") {
  const requested = [...new Set(ids)];
  if (!requested.length || ids.length > 10 || requested.some((id) => !id || id.length > 100 || id.includes("\0"))) {
    throw new Error("INVALID_MEMORY_VALIDATION_INPUT");
  }
  const project = mode === "refresh" ? await requireProjectWriteAccess(projectId) : await getApprovedProject(projectId);
  const revision = memoryRevision(project.canonical_root);
  let db: Database.Database;
  if (mode === "refresh") db = openDatabase();
  else {
    try { db = new Database(getDatabasePath(), { readonly: true, fileMustExist: true, timeout: 5_000 }); }
    catch { throw new Error("MEMORY_VALIDATION_UNAVAILABLE"); }
  }
  try {
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(EVIDENCE_SCHEMA_VERSION)) {
      throw new Error("MEMORY_VALIDATION_UNAVAILABLE");
    }
    const rows = readValidationRows(db, projectId, requested);
    if (rows.length !== requested.length) throw new Error("MEMORY_NOT_FOUND");
    const now = Date.now();
    const budget = { now, remaining: DEFAULT_MAX_EVIDENCE * requested.length, signal: AbortSignal.timeout(5_000) };
    const relevantIds = rows.filter((row) => fallbackFreshness(row, revision, now, "").applicability === "applicable").map(({ id }) => id);
    const originalEvidence = readEvidenceRows(db, projectId, relevantIds);
    const results: Array<MemoryFreshness & { memory_id: string }> = [];
    for (const row of rows) results.push({ memory_id: row.id,
      ...await verifyMemoryEvidence(db, project, row, revision, originalEvidence.filter((item) => item.memory_id === row.id), budget) });
    if (mode === "refresh") {
      const currentProject = await requireProjectWriteAccess(projectId);
      const currentRevision = memoryRevision(project.canonical_root);
      if (currentProject.approval_id !== project.approval_id ||
          currentRevision.branch !== revision.branch || currentRevision.head !== revision.head) throw new Error("MEMORY_REVIEW_SCOPE_CHANGED");
      db.transaction(() => {
        const current = readValidationRows(db, projectId, requested);
        if (JSON.stringify(current) !== JSON.stringify(rows) ||
            evidenceVersion(readEvidenceRows(db, projectId, relevantIds)) !== evidenceVersion(originalEvidence)) {
          throw new Error("MEMORY_VALIDATION_STALE_SNAPSHOT");
        }
        const insert = db.prepare(`INSERT INTO memory_evidence_verifications
          (id,project_id,memory_id,evidence_id,checked_at,result,reason,fingerprint,method,verifier_version,revision,actor)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const result of results) for (const evidence of result.verification_evidence) {
          insert.run(randomUUID(), projectId, result.memory_id, evidence.evidence_id, evidence.checked_at, evidence.result, evidence.reason,
            evidence.fingerprint ?? null, evidence.method, FRESHNESS_POLICY_VERSION, revision.head, actor);
        }
      }).immediate();
    }
    return { mode, policy_version: FRESHNESS_POLICY_VERSION, results };
  } finally { db.close(); }
}
