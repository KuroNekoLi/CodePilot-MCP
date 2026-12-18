import { CANDIDATE_PREVIEW_BYTES, candidateLeads, type CandidateLead } from "./retrieval/candidates.js";
import { createHash, randomUUID } from "node:crypto";
import { createCheckedBackup } from "./safety.js";
import { getApprovedProject, requireProjectWriteAccess } from "../workspace/registry.js";
import { openDatabase } from "./tasks.js";

import { captureEvidence, evidenceLocator } from "./evidence/validators.js";
import { fallbackFreshness, prepareApprovalRecheck, readEvidenceRows, verifyMemoryEvidence } from "./evidence/freshness.js";
import type { MemoryFreshness, MemoryEvidenceInput, EvidenceSnapshot } from "./evidence/types.js";
import { memoryRevision } from "./retrieval/revision.js";
import { syncSupersession } from "./migrations/relations.js";
import { routeAdaptive, type AdaptiveDiagnostics } from "./retrieval/adaptive.js";
import { purgeEmbeddingQueryCache } from "./embedding/search.js";
import { syncApprovedMemoryToShared, syncWithdrawnMemoryToShared, type SharedSyncSummary } from "./shared/client-runtime.js";
import { scrubMemoryText } from "./retrieval/redaction.js";
import { boundedExcerpt, LEXICAL_INDEX_VERSION, normalizeQuery } from "./retrieval/normalize.js";
import { syncLexicalIndex } from "./retrieval/lexical-index.js";
import { legacyMatch, searchLegacy, searchLexical, type LexicalHit } from "./retrieval/search.js";
import { memoryIsVisible, memoryVisibility, staleReason, visibleMemorySql, type MemoryCategory, type MemoryRow, type MemoryScope, type MemorySourceKind, type Revision } from "./retrieval/policy.js";

export type { MemoryCategory, MemoryScope, MemorySourceKind } from "./retrieval/policy.js";

export type { MemoryEvidenceInput } from "./evidence/types.js";

function assertNoSecret(value: string): string {
  const clean = scrubMemoryText(value);
  if (clean !== value) throw new Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
  return clean;
}

export async function proposeMemory(input: {
  project_id: string; category: MemoryCategory; title: string; body: string; source_kind: MemorySourceKind;
  source_ref: string; confidence: number; sensitivity: "public" | "internal"; scope: MemoryScope; supersedes_id?: string; evidence?: MemoryEvidenceInput[];
}) {
  const project = await requireProjectWriteAccess(input.project_id);
  if (!input.title.trim() || input.title.length > 200 || !input.body.trim() || input.body.length > 4000 || !input.source_ref.trim() || input.source_ref.length > 1000) throw new Error("INVALID_MEMORY_INPUT");
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) throw new Error("INVALID_MEMORY_CONFIDENCE");
  const title = assertNoSecret(input.title.trim());
  const body = assertNoSecret(input.body.trim());
  const sourceRef = assertNoSecret(input.source_ref.trim());
  const evidence = input.evidence ?? [];
  if (evidence.length > 20) throw new Error("MEMORY_EVIDENCE_LIMIT_EXCEEDED");
  const checkedEvidence: EvidenceSnapshot[] = [];
  const captureDeadline = AbortSignal.timeout(6_000);
  for (const item of evidence) checkedEvidence.push(await captureEvidence(item, project.project_id, project.canonical_root, captureDeadline));
  const current = memoryRevision(project.canonical_root);
  if (input.scope === "branch" && (!current.branch || current.branch === "HEAD")) throw new Error("MEMORY_BRANCH_UNAVAILABLE");
  const confirmed = await requireProjectWriteAccess(input.project_id);
  if (confirmed.approval_id !== project.approval_id || confirmed.canonical_root !== project.canonical_root) throw Error("MEMORY_REVIEW_SCOPE_CHANGED");
  const id = `m_${randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  const db = openDatabase();
  try {
    const transaction = db.transaction(() => {
      if (input.supersedes_id) {
        const prior = db.prepare(`SELECT id FROM memories WHERE id=? AND project_id=? AND scope=? AND branch_scope IS ?
          AND status IN ('approved','active','stale')`).get(input.supersedes_id, input.project_id, input.scope, input.scope === "branch" ? current.branch : null);
        if (!prior) throw new Error("MEMORY_SUPERSESSION_TARGET_INVALID");
      }
      db.prepare(`INSERT INTO memories(id, project_id, category, title, body, status, confidence, sensitivity,
        source_kind, source_ref, scope, branch_scope, valid_from_sha, last_verified_sha, supersedes_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.project_id, input.category, title, body, input.confidence, input.sensitivity, input.source_kind,
          sourceRef, input.scope, input.scope === "branch" ? current.branch : null, current.head, current.head, input.supersedes_id ?? null, now, now);
      db.prepare("INSERT INTO memories_fts(memory_id, project_id, title, body) VALUES (?, ?, ?, ?)").run(id, input.project_id, title, body);
      const insertEvidence = db.prepare(`INSERT INTO memory_evidence(id,memory_id,path,line_start,line_end,commit_sha,file_hash,evidence_json,
        evidence_type,locator_json,fingerprint_algorithm,fingerprint,observed_at,expires_at,verification_method,schema_version)
        VALUES(@evidenceId,@memoryId,@path,@line_start,@line_end,@commit_sha,@file_hash,@evidence_json,
          @evidence_type,@locator_json,@fingerprint_algorithm,@fingerprint,@observed_at,@expires_at,@verification_method,@schema_version)`);
      for (const item of checkedEvidence) insertEvidence.run({ ...item, evidenceId: randomUUID(), memoryId: id });
      db.prepare("INSERT INTO memory_events(id, memory_id, project_id, action, actor, occurred_at) VALUES (?, ?, ?, 'proposed', 'mcp', ?)")
        .run(randomUUID(), id, input.project_id, now);
    });
    transaction();
    return { memory_id: id, project_id: input.project_id, category: input.category, title, status: "candidate", source: { kind: input.source_kind, ref: sourceRef }, scope: input.scope, branch: current.branch, commit: current.head, created_at: now };
  } finally { db.close(); }
}

export async function getMemoryCandidate(memoryId: string, projectId?: string) {
  if (projectId) await getApprovedProject(projectId);
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT * FROM memories WHERE id = ? AND (? IS NULL OR project_id = ?) AND status = 'candidate'").get(memoryId, projectId ?? null, projectId ?? null) as MemoryRow | undefined;
    if (!row) throw new Error("MEMORY_CANDIDATE_NOT_FOUND");
    await getApprovedProject(row.project_id);
    return row;
  } finally { db.close(); }
}

export async function getMemoryForReview(memoryId: string, projectId?: string) {
  if (projectId) await getApprovedProject(projectId);
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT * FROM memories WHERE id = ? AND (? IS NULL OR project_id = ?)").get(memoryId, projectId ?? null, projectId ?? null) as MemoryRow | undefined;
    if (!row) throw new Error("MEMORY_NOT_FOUND");
    await getApprovedProject(row.project_id);
    return row;
  } finally { db.close(); }
}

function reviewDigest(db: ReturnType<typeof openDatabase>, row: MemoryRow) {
  return createHash("sha256").update(JSON.stringify([row,readEvidenceRows(db,row.project_id,[row.id])])).digest("hex");
}
export async function memoryReviewDigest(memoryId:string, projectId:string, expectedRow?:MemoryRow) {
  const project=await requireProjectWriteAccess(projectId), db=openDatabase();
  try {
    const row=db.prepare("SELECT * FROM memories WHERE id=? AND project_id=?").get(memoryId,projectId) as MemoryRow|undefined;
    if(!row || (expectedRow && JSON.stringify(expectedRow)!==JSON.stringify(row))) throw Error("MEMORY_NOT_FOUND");
    const rev=memoryRevision(project.canonical_root);
    if(row.scope==="branch"&&row.branch_scope!==rev.branch)throw Error("MEMORY_NOT_FOUND");
    return createHash("sha256").update(JSON.stringify([reviewDigest(db,row),project.approval_id,project.canonical_root,rev])).digest("hex");
  } finally {db.close();}
}
export async function reviewMemory(memoryId: string, action: "approve" | "reject" | "deprecate" | "delete", actor = "local-cli", expected?:{projectId:string;snapshot:string}) {
  const db = openDatabase();
  try {
    const requested = db.prepare("SELECT * FROM memories WHERE id = ?").get(memoryId) as MemoryRow | undefined;
    if (!requested) throw new Error("MEMORY_NOT_FOUND");
    if(expected && expected.projectId!==requested.project_id)throw Error("MEMORY_NOT_FOUND");
    const project = await requireProjectWriteAccess(requested.project_id);
    const requestedDigest=reviewDigest(db,requested);
    const startRev=memoryRevision(project.canonical_root);
    const expectedDigest=createHash("sha256").update(JSON.stringify([requestedDigest,project.approval_id,project.canonical_root,startRev])).digest("hex");
    if(expected && expected.snapshot!==expectedDigest)throw Error("MEMORY_REVIEW_CHANGED");
    if(requested.scope==="branch"&&requested.branch_scope!==startRev.branch)throw Error("MEMORY_NOT_FOUND");
    const consistentEvidence = action === "approve" && requested.status === "candidate" ? await prepareApprovalRecheck(db, project, requested) : undefined;
    const now = new Date().toISOString();
    const confirmed=await requireProjectWriteAccess(requested.project_id);
    const current = memoryRevision(project.canonical_root);
    if(confirmed.approval_id!==project.approval_id||confirmed.canonical_root!==project.canonical_root||current.branch!==startRev.branch||current.head!==startRev.head)throw Error("MEMORY_REVIEW_SCOPE_CHANGED");
    const reviewEventId = randomUUID();
    const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "stale";
    const transaction = db.transaction(() => {
      const row = db.prepare("SELECT * FROM memories WHERE id = ? AND project_id = ?").get(memoryId, requested.project_id) as MemoryRow | undefined;
      if (!row) throw new Error("MEMORY_NOT_FOUND");
      if(reviewDigest(db,row)!==requestedDigest)throw Error("MEMORY_REVIEW_CHANGED");
      if (action === "delete") {
        db.prepare("INSERT INTO audit_events(id, project_id, actor, action, target, decision, metadata_json, occurred_at) VALUES (?, ?, ?, 'memory_delete', ?, 'approved', ?, ?)")
          .run(randomUUID(), row.project_id, actor, memoryId, JSON.stringify({ category: row.category, title_hash: createHash("sha256").update(row.title).digest("hex") }), now);
        db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(memoryId);
        db.prepare("DELETE FROM memories WHERE id = ?").run(memoryId);
        return;
      }
      if (action === "approve") {
        if (row.status !== "candidate") throw new Error("MEMORY_REVIEW_TRANSITION_DENIED");
        if (!consistentEvidence || JSON.stringify(row) !== JSON.stringify(requested)) throw new Error("MEMORY_EVIDENCE_REVIEW_REQUIRED");
        consistentEvidence();
        if (Date.now() - Date.parse(row.created_at) > 30 * 24 * 60 * 60 * 1000) throw new Error("MEMORY_CANDIDATE_EXPIRED");
        if (row.scope === "branch" && (!current.branch || current.branch === "HEAD" || row.branch_scope !== current.branch)) throw new Error("MEMORY_BRANCH_CHANGED");
        if (row.supersedes_id) {
          const prior = db.prepare(`SELECT id FROM memories WHERE id=? AND project_id=? AND scope=? AND branch_scope IS ?
            AND status IN ('approved','active','stale')`).get(row.supersedes_id, row.project_id, row.scope, row.branch_scope);
          if (!prior) throw new Error("MEMORY_SUPERSESSION_TARGET_INVALID");
          db.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, row.supersedes_id);
        }
        db.prepare("UPDATE memories SET status = 'approved', last_verified_sha = ?, updated_at = ? WHERE id = ?").run(current.head, now, memoryId);
      } else {
        if (row.status !== "candidate" && action !== "deprecate") throw new Error("MEMORY_REVIEW_TRANSITION_DENIED");
        if (action === "deprecate" && !["approved", "active", "stale"].includes(row.status)) throw new Error("MEMORY_REVIEW_TRANSITION_DENIED");
        db.prepare("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?").run(status, now, memoryId);
      }
      db.prepare("INSERT INTO memory_events(id, memory_id, project_id, action, actor, occurred_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(reviewEventId, memoryId, row.project_id, action, actor, now);
      if (action === "approve" && row.supersedes_id) syncSupersession(db, row.project_id);
    });
    transaction.immediate();
    if (action === "delete" || action === "deprecate" || action === "approve") purgeEmbeddingQueryCache(requested.project_id);
    let shared_sync: SharedSyncSummary | undefined;
    if (action === "approve") {
      shared_sync = await syncApprovedMemoryToShared(requested.project_id, memoryId).catch((e) => ({
        status: "error" as const,
        error: e instanceof Error ? e.message : "SHARED_SYNC_ERROR",
      }));
    } else if (action === "deprecate" || action === "delete") {
      shared_sync = await syncWithdrawnMemoryToShared(requested.project_id, memoryId).catch((e) => ({
        status: "error" as const,
        error: e instanceof Error ? e.message : "SHARED_SYNC_ERROR",
      }));
    }
    return { memory_id: memoryId, project_id: requested.project_id, status: action === "delete" ? "deleted" : status, action, reviewed_at: now,
      ...(action === "delete" ? {} : { review_event_id: reviewEventId }),
      ...(shared_sync && shared_sync.status !== "disabled" ? { shared_sync } : {}) };
  } finally { db.close(); }
}

export async function exportMemories(projectId: string, visibility: "project"|"public"="project") {
  const project=await getApprovedProject(projectId);
  const rev=memoryRevision(project.canonical_root);
  const db = openDatabase();
  try {
    const memories = db.prepare(`SELECT * FROM memories WHERE project_id = @projectId
      AND (scope='project' OR (scope='branch' AND branch_scope=@branch))
      AND (@publicOnly=0 OR (sensitivity='public' AND status IN ('approved','active') AND scope='project'))
      ORDER BY created_at,id`).all({projectId,branch:rev.branch==="HEAD"?null:rev.branch,publicOnly:Number(visibility==="public")}) as MemoryRow[];
    const evidence = visibility==="public"?new Map<string,Array<Record<string,unknown>>>():loadEvidence(db, projectId, memories.map(({ id }) => id));
    return { schema_version: 1, project_id: projectId, exported_at: new Date().toISOString(), memories: memories.map((row) => ({
      memory_id: row.id, category: row.category, title: scrubMemoryText(row.title), body: scrubMemoryText(row.body), status: row.status, confidence: row.confidence,
      sensitivity: row.sensitivity, source: { kind: row.source_kind, ref: visibility==="public"?"[WITHHELD]":scrubMemoryText(row.source_ref) }, scope: row.scope, branch_scope: row.branch_scope,
      valid_from_sha: row.valid_from_sha, last_verified_sha: row.last_verified_sha, supersedes_id: row.supersedes_id && memories.some(m=>m.id===row.supersedes_id)?row.supersedes_id:null,
      created_at: row.created_at, updated_at: row.updated_at,
      evidence: evidence.get(row.id) ?? [],
    })) };
  } finally { db.close(); }
}

export async function backupMemoryDatabase() { return createCheckedBackup(); }

export type MemoryQueryOptions = {
  mode?: "legacy" | "auto" | "lexical" | "hybrid";
  include_historical?: boolean;
  detail?: "full" | "summary";
  debug?: boolean;
  query_expansions?: string[];
};

function loadEvidence(db: ReturnType<typeof openDatabase>, projectId: string, ids: string[]) {
  const byMemory = new Map<string, Array<Record<string, unknown>>>();
  if (!ids.length) return byMemory;
  const evidence = readEvidenceRows(db, projectId, ids);
  for (const row of evidence) {
    const { memory_id, path, line_start, line_end, commit_sha, file_hash } = row;
    const entry = { path: path === null ? null : scrubMemoryText(path), line_start, line_end, commit_sha, file_hash,
      evidence_json: row.evidence_json };
    // Keep the fields used by existing clients. Redact before serializing rows
    // that may have been written by older versions.
    const evidenceJson = scrubMemoryText(entry.evidence_json);
    let parsed: unknown = null;
    try { parsed = JSON.parse(evidenceJson); } catch { /* Legacy evidence may be malformed. */ }
    const list = byMemory.get(memory_id) ?? [];
    const rawLocator = evidenceLocator(row.locator_json);
    const locator = rawLocator ? { ...rawLocator, reference_id: rawLocator.reference_id ? scrubMemoryText(rawLocator.reference_id) : null, environment: rawLocator.environment ? scrubMemoryText(rawLocator.environment) : null, version: rawLocator.version ? scrubMemoryText(rawLocator.version) : null } : null;
    list.push({ ...entry, evidence_json: evidenceJson, evidence: parsed, ...(row.evidence_type ? {
      evidence_id: row.id, evidence_type: row.evidence_type, locator, ...(locator?.code_locator?{code_locator_verified:false as const}:{}), observed_at: row.observed_at, expires_at: row.expires_at,
      verification_method: row.verification_method, fingerprint_algorithm: row.fingerprint_algorithm, fingerprint: row.fingerprint,
    } : {}) });
    byMemory.set(memory_id, list);
  }
  return byMemory;
}

import { isEngineeringLead } from "./engineering-markers.js";

function memoryResult(row: MemoryRow, current: Revision, evidence: Array<Record<string, unknown>>, summary: boolean, hit?: LexicalHit, debug = false, freshness?: MemoryFreshness) {
  const legacyReason = staleReason(row, current);
  const reason = freshness?.usable_as_current_fact && legacyReason === "source_revision_changed" ? null : legacyReason;
  const body = scrubMemoryText(row.body);
  return {
    memory_id: row.id, category: row.category, title: scrubMemoryText(row.title), body: summary ? boundedExcerpt(body) : body, status: row.status,
    confidence: row.confidence, sensitivity: row.sensitivity, scope: row.scope, branch_scope: row.branch_scope,
    stale: reason !== null, stale_reason: reason,
    ...(reason ? { historical: true } : {}),
    ...(freshness ?? {}),
    ...(isEngineeringLead(row.source_ref) ? { historical: true, usable_as_current_fact: false } : {}),
    revision: { valid_from: row.valid_from_sha, last_verified: row.last_verified_sha, current: current.head },
    source: { kind: row.source_kind, ref: scrubMemoryText(row.source_ref) }, supersedes_id: row.supersedes_id, updated_at: row.updated_at,
    evidence,
    ...(summary ? { detail: "summary" as const, excerpt_limit: 320 } : {}),
    ...(hit ? { match_kind: hit.match_kind, ...(debug ? { matched_terms: hit.matched_terms } : {}) } : {}),
  };
}

function recallEvents(db: ReturnType<typeof openDatabase>, projectId: string, terms: string, limit: number) {
  const taskEvents = db.prepare(`SELECT task_events_fts.task_id, task_events_fts.seq, task_events_fts.kind, task_events_fts.payload, e.occurred_at
    FROM task_events_fts JOIN task_events e ON e.task_id = task_events_fts.task_id AND e.seq = task_events_fts.seq
    JOIN tasks t ON t.id = task_events_fts.task_id
    WHERE task_events_fts MATCH ? AND task_events_fts.project_id = ? AND t.project_id = ? ORDER BY e.occurred_at DESC LIMIT ?`)
    .all(terms, projectId, projectId, limit).map((entry) => ({ type: "task_event", ...(entry as Record<string, unknown>) }));
  const activityEvents = db.prepare(`SELECT activity_events_fts.event_id, activity_events_fts.kind, activity_events_fts.payload, e.occurred_at
    FROM activity_events_fts JOIN activity_events e ON e.id = activity_events_fts.event_id
    WHERE activity_events_fts MATCH ? AND activity_events_fts.project_id = ? AND e.project_id = ? ORDER BY e.occurred_at DESC LIMIT ?`)
    .all(terms, projectId, projectId, limit).map((entry) => ({ type: "project_event", ...(entry as Record<string, unknown>) }));
  return [...taskEvents, ...activityEvents].map((event) => {
    const payload = (event as Record<string, unknown>).payload;
    return typeof payload === "string" ? { ...event, payload: scrubMemoryText(payload) } : event;
  }).sort((a, b) => String((b as { occurred_at?: string }).occurred_at ?? "").localeCompare(String((a as { occurred_at?: string }).occurred_at ?? "")) || JSON.stringify(a).localeCompare(JSON.stringify(b))).slice(0, limit);
}

type RelevanceReceipt={projectId:string;approvalId:string;root:string;revision:Revision;expires:number;digest:string;ids:Map<string,string>};
const relevanceReceipts=new Map<string,RelevanceReceipt>();
const receiptTTL=120_000;
function candidateSnapshot(db:ReturnType<typeof openDatabase>,scope:ReturnType<typeof memoryVisibility>,id:string){
  const row=db.prepare(`SELECT m.* FROM memories m WHERE m.id=@id AND ${visibleMemorySql}`).get({...scope,historical:0,id});
  if(!row)return undefined;
  return createHash("sha256").update(JSON.stringify([row,readEvidenceRows(db,scope.projectId,[id])])).digest("hex");
}
function issueRelevanceReceipt(db:ReturnType<typeof openDatabase>,project:Awaited<ReturnType<typeof getApprovedProject>>,revision:Revision,query:string,leads:CandidateLead[]){
  const now=Date.now();
  for(const [key,value] of relevanceReceipts)if(value.expires<=now)relevanceReceipts.delete(key);
  const ids=new Map<string,string>();
  for(const lead of leads){
    const digest=candidateSnapshot(db,memoryVisibility(project.project_id,revision,false,true),lead.memory_id);
    if(digest)ids.set(lead.memory_id,digest);
  }
  const receipt=randomUUID();
  relevanceReceipts.set(receipt,{projectId:project.project_id,approvalId:project.approval_id,root:project.canonical_root,revision,expires:now+receiptTTL,
    digest:createHash("sha256").update(query).digest("hex"),ids});
  while(relevanceReceipts.size>64)relevanceReceipts.delete(relevanceReceipts.keys().next().value!);
  return receipt;
}
// An agent supplies relevance judgments, never new facts or evidence. Empty
// selection means abstention. The receipt authorizes no additional access.
export async function reviewRetrievalCandidates(projectId:string,receipt:string,selectedIds:string[]){
  if(selectedIds.length>5||new Set(selectedIds).size!==selectedIds.length)throw Error("INVALID_RELEVANCE_SELECTION");
  const record=relevanceReceipts.get(receipt);
  if(!record||record.expires<=Date.now()||record.projectId!==projectId)throw Error("RELEVANCE_RECEIPT_UNAVAILABLE");
  if(selectedIds.some(id=>!record.ids.has(id)))throw Error("INVALID_RELEVANCE_SELECTION");
  const check=async()=>{
    const project=await getApprovedProject(projectId),revision=memoryRevision(project.canonical_root);
    if(record.expires<=Date.now()||project.approval_id!==record.approvalId||project.canonical_root!==record.root||JSON.stringify(revision)!==JSON.stringify(record.revision))throw Error("RELEVANCE_RECEIPT_CHANGED");
    const db=openDatabase();
    try{
      const scope=memoryVisibility(projectId,revision,false,true);
      db.transaction(()=>{for(const id of selectedIds)if(candidateSnapshot(db,scope,id)!==record.ids.get(id))throw Error("RELEVANCE_RECEIPT_CHANGED");})();
    }finally{db.close();}
  };
  await check();
  const memories=[];
  for(const id of selectedIds)memories.push({...await getMemory(projectId,id),relevance_status:"agent_selected" as const,relevance_verified_by_server:false});
  await check();
  if(relevanceReceipts.get(receipt)!==record)throw Error("RELEVANCE_RECEIPT_UNAVAILABLE");
  relevanceReceipts.delete(receipt);
  return {status:selectedIds.length?"agent_selected":"agent_abstained",query_sha256:record.digest,
    relevance_verified_by_server:false,memories};
}

export async function queryMemories(projectId: string, query: string, limit = 10, options: MemoryQueryOptions = {}) {
  const plan = normalizeQuery(query);
  if(scrubMemoryText(query)!==query)throw Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("INVALID_MEMORY_QUERY");
  const project = await getApprovedProject(projectId);
  const current = memoryRevision(project.canonical_root);
  const freshnessEnabled = process.env.CODEPILOT_MEMORY_FRESHNESS_V2 === "1";
  const visibility = memoryVisibility(projectId, current, options.include_historical, freshnessEnabled);
  const flag = process.env.CODEPILOT_MEMORY_LEXICAL_V2;
  const mode = options.mode ?? (flag === "1" ? "auto" : "legacy");
  let retrievalMode: "legacy" | "lexical" | "hybrid" = mode === "legacy" || flag === "0" ? "legacy" : "lexical";
  let degraded: string | undefined = mode !== "legacy" && flag === "0" ? "LEXICAL_DISABLED" : undefined;
  const db = openDatabase();
  try {
    if (retrievalMode === "lexical") {
      try {
        if (!syncLexicalIndex(db, projectId).ready) degraded = "LEXICAL_INDEX_BUILDING";
      } catch {
        degraded = "LEXICAL_INDEX_UNAVAILABLE";
      }
      if (degraded) retrievalMode = "legacy";
    }
    let routed: Awaited<ReturnType<typeof routeAdaptive>> | undefined;
    if (retrievalMode === "lexical" && mode !== "legacy") {
      try { routed = await routeAdaptive(db, visibility, query, limit, mode, options.query_expansions); }
      catch (error) {
        if (error instanceof Error && ["INVALID_MEMORY_QUERY", "MEMORY_SENSITIVE_CONTENT_REJECTED"].includes(error.message)) throw error;
        degraded = "LEXICAL_INDEX_UNAVAILABLE"; retrievalMode = "legacy";
      }
    }
    const result = db.transaction(() => {
      let hits: LexicalHit[] = [];
      let rows: MemoryRow[];
      if (retrievalMode === "lexical" && db.prepare("SELECT 1 FROM memory_lexical_pending WHERE project_id = ? LIMIT 1").get(projectId)) {
        degraded = "LEXICAL_INDEX_BUILDING";
        retrievalMode = "legacy";
      }
      if (retrievalMode === "lexical") {
        try {
          hits = routed?.hits ?? searchLexical(db, visibility, query, limit);
          rows = db.prepare(`SELECT m.* FROM memories m
            JOIN json_each(@ids) ids ON ids.value = m.id WHERE ${visibleMemorySql}
            ORDER BY CAST(ids.key AS INTEGER)`).all({ ...visibility, ids: JSON.stringify(hits.map(({ id }) => id)) }) as MemoryRow[];
        } catch {
          degraded = "LEXICAL_INDEX_UNAVAILABLE";
          retrievalMode = "legacy";
          rows = searchLegacy(db, visibility, query, limit);
        }
      } else {
        rows = searchLegacy(db, visibility, query, limit);
      }
      const visible = rows.filter((row) => memoryIsVisible(row, projectId, current, options.include_historical, freshnessEnabled));
      const summary = options.detail === "summary";
      const evidence = loadEvidence(db, projectId, summary ? [] : visible.map(({ id }) => id));
      const hitById = new Map(hits.map((hit) => [hit.id, hit]));
      const checkRows = freshnessEnabled ? readEvidenceRows(db, projectId, visible.map(({ id }) => id)) : [];
      const events = plan.terms.length || /[\p{L}\p{N}]/u.test(query) ? recallEvents(db, projectId, legacyMatch(query), limit) : [];
      return { visible, events, evidence, summary, hitById, checkRows };
    })();
    const verifyBudget = { now: Date.now(), remaining: 24, signal: AbortSignal.timeout(300) };
    const memories = [];
    for (const [index, row] of result.visible.entries()) {
      const freshness = freshnessEnabled
        ? index < 8
          ? await verifyMemoryEvidence(db, project, row, current, result.checkRows.filter((evidence) => evidence.memory_id === row.id), verifyBudget)
          : fallbackFreshness(row, current, verifyBudget.now, "VERIFICATION_BUDGET_EXCEEDED")
        : fallbackFreshness(row,current,verifyBudget.now,"FRESHNESS_DISABLED");
      if (freshnessEnabled && !options.include_historical && !freshness?.usable_as_current_fact && staleReason(row, current)) continue;
      memories.push(memoryResult(row, current, result.evidence.get(row.id) ?? [], result.summary, result.hitById.get(row.id), options.debug, freshness));
    }
    const confirmed=await getApprovedProject(projectId);
    const revision=memoryRevision(confirmed.canonical_root);
    if(confirmed.approval_id!==project.approval_id||confirmed.canonical_root!==project.canonical_root||JSON.stringify(revision)!==JSON.stringify(current))throw Error("MEMORY_QUERY_SNAPSHOT_CHANGED");
    db.transaction(()=>{
      for(const row of result.visible){
        const latest=db.prepare("SELECT * FROM memories WHERE project_id=? AND id=?").get(projectId,row.id);
        if(JSON.stringify(latest)!==JSON.stringify(row))throw Error("MEMORY_QUERY_SNAPSHOT_CHANGED");
      }
      if(freshnessEnabled&&JSON.stringify(readEvidenceRows(db,projectId,result.visible.map(r=>r.id)))!==JSON.stringify(result.checkRows))throw Error("MEMORY_QUERY_SNAPSHOT_CHANGED");
    })();
    const adaptive = retrievalMode === "lexical" ? routed?.diagnostics : undefined;
    if (adaptive?.strategy_used === "hybrid") retrievalMode = "hybrid";
    const metadata: {
      retrieval_mode?: "legacy" | "lexical" | "hybrid"; query_mode?: NonNullable<MemoryQueryOptions["mode"]>;
      query_version?: number; index_version?: number; degraded_reason?: string; semantic_ready?: boolean; index_coverage?: number; adaptive?: AdaptiveDiagnostics;
    } = options.mode || flag === "1" ? {
      retrieval_mode: retrievalMode,
      query_mode: mode,
      query_version: LEXICAL_INDEX_VERSION,
      ...(retrievalMode !== "legacy" ? { index_version: LEXICAL_INDEX_VERSION } : {}),
      ...(adaptive ? { adaptive, semantic_ready: adaptive.semantic_ready, ...(adaptive.index_coverage === undefined ? {} : { index_coverage: adaptive.index_coverage }) } : {}),
      ...(degraded || adaptive?.degraded ? { degraded_reason: degraded ?? adaptive?.reason ?? "SEMANTIC_UNAVAILABLE" } : {}),
    } : {};
    const candidateResult=db.transaction(()=>{
      const leads:CandidateLead[]=retrievalMode==="hybrid"&&routed?.candidates?candidateLeads(db,visibility,routed.candidates):[];
      const receipt=adaptive?.relevance_review_required?issueRelevanceReceipt(db,confirmed,current,query,leads):undefined;
      return {leads,receipt};
    })();
    const {leads,receipt}=candidateResult;
    if(adaptive?.relevance_review_required)adaptive.candidate_count=leads.length;
    return { memories, events: result.events, ...metadata,
      ...(adaptive?.relevance_review_required?{retrieval_candidates:leads,relevance_review:{status:"required",receipt,expires_in_seconds:120,preview_budget_bytes:CANDIDATE_PREVIEW_BYTES,candidates_omitted:Math.max(0,(routed?.candidates?.length??0)-leads.length),instruction:"Unreviewed search leads only. Assess relevance to the original query; select up to five candidate IDs or an empty list to abstain. Use memory_review_candidates with this receipt. Never treat candidate excerpts as current facts.",next_tool:"memory_review_candidates"}}:{}) };
  } finally { db.close(); }
}

export async function getMemory(projectId: string, memoryId: string, historical = false) {
  const project = await getApprovedProject(projectId);
  const current = memoryRevision(project.canonical_root);
  const freshnessEnabled = process.env.CODEPILOT_MEMORY_FRESHNESS_V2 === "1";
  const db = openDatabase();
  try {
    const snapshot = db.transaction(() => {
      const row = db.prepare(`SELECT m.* FROM memories m WHERE m.id=@memoryId AND ${visibleMemorySql}`)
        .get({ ...memoryVisibility(projectId, current, historical, freshnessEnabled), memoryId }) as MemoryRow | undefined;
      if (!row || !memoryIsVisible(row, projectId, current, historical, freshnessEnabled)) throw new Error("MEMORY_NOT_FOUND");
      return { row, evidence: loadEvidence(db, projectId, [row.id]).get(row.id) ?? [],
        checks: freshnessEnabled ? readEvidenceRows(db, projectId, [row.id]) : [] };
    })();
    const freshness = freshnessEnabled ? await verifyMemoryEvidence(db, project, snapshot.row, current, snapshot.checks,
      { now: Date.now(), remaining: 20, signal: AbortSignal.timeout(500) }) : fallbackFreshness(snapshot.row,current,Date.now(),"FRESHNESS_DISABLED");
    if (freshnessEnabled && !historical && !freshness?.usable_as_current_fact && staleReason(snapshot.row, current)) throw new Error("MEMORY_NOT_FOUND");
    const confirmed=await getApprovedProject(projectId),revision=memoryRevision(confirmed.canonical_root);
    if(confirmed.approval_id!==project.approval_id||confirmed.canonical_root!==project.canonical_root||JSON.stringify(revision)!==JSON.stringify(current))throw Error("MEMORY_NOT_FOUND");
    db.transaction(()=>{
      const latest=db.prepare("SELECT * FROM memories WHERE project_id=? AND id=?").get(projectId,memoryId);
      if(JSON.stringify(latest)!==JSON.stringify(snapshot.row)||JSON.stringify(loadEvidence(db,projectId,[memoryId]).get(memoryId)??[])!==JSON.stringify(snapshot.evidence))throw Error("MEMORY_NOT_FOUND");
    })();
    return memoryResult(snapshot.row, current, snapshot.evidence, false, undefined, false, freshness);
  } finally { db.close(); }
}

export async function listApprovedMemories(projectId: string, limit = 5) {
  const project = await getApprovedProject(projectId);
  const current = memoryRevision(project.canonical_root);
  const db = openDatabase();
  try {
    const rows = db.prepare(`SELECT * FROM memories m WHERE ${visibleMemorySql} ORDER BY updated_at DESC, id LIMIT @limit`)
      .all({ ...memoryVisibility(projectId, current), limit }) as MemoryRow[];
    return rows.map((row) => ({ memory_id: row.id, category: row.category, title: scrubMemoryText(row.title), status: row.status,
      source: { kind: row.source_kind, ref: scrubMemoryText(row.source_ref) }, stale: false, stale_reason: null }));
  } finally { db.close(); }
}
