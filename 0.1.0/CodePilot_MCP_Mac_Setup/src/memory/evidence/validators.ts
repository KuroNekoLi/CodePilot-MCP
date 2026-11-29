import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { archiveEntriesSchema } from "./archive.js";
import { artifactIdSchema,fingerprintExternalArtifact } from "./artifacts.js";
import { fingerprintFile } from "./files.js";
import { observationEvidence } from "../../oracle/observations.js";
import { evidenceTypes, type EvidenceRow, type EvidenceSnapshot, type EvidenceResult, type MemoryEvidenceInput } from "./types.js";

const exec = promisify(execFile);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu;
const digest = /^[a-f0-9]{64}$/iu;
const locatorId = /^[a-zA-Z0-9_.:/-]{1,160}$/u;
const locatorText=z.string().trim().min(1).max(300).refine(v=>!/[\u0000-\u001f\u007f]/u.test(v)&&scrubMemoryText(v)===v);
export const codeLocatorSchema=z.strictObject({
  provider:z.enum(["serena","gitnexus","manual"]),symbol:locatorText,
  kind:z.enum(["symbol","call_edge"]),target_symbol:locatorText.optional(),
  graph_node_id:locatorText.optional(),indexed_commit:z.string().regex(sha).optional(),
}).refine(v=>v.kind==="call_edge"?Boolean(v.target_symbol):v.target_symbol===undefined);
const fileTypes = new Set(["source_code", "binary_artifact", "configuration", "knowledge_document", "test_result"]);
const manualTypes = new Set(["database_query", "runtime_trace"]);
const externalTypes=new Set(["binary_artifact","configuration","knowledge_document","test_result",...manualTypes]);
export const evidenceInputSchema = z.strictObject({
  path: z.string().min(1).max(4096).optional(),
  code_locator:codeLocatorSchema.optional(),
  artifact_id:artifactIdSchema.optional(),
  observation_id:z.string().uuid().optional(),
  archive_entries:archiveEntriesSchema.optional(),
  line_start: z.number().int().positive().optional(), line_end: z.number().int().positive().optional(),
  commit_sha: z.string().regex(sha).optional(), notes: z.string().max(1000).optional(),
  evidence_type: z.enum(evidenceTypes).optional(), reference_id: z.string().regex(locatorId).optional(),
  environment: z.string().regex(locatorId).optional(), version: z.string().regex(locatorId).optional(),
  fingerprint: z.string().regex(digest).optional(), observed_at: z.iso.datetime({ offset: true }).optional(),
  expires_at: z.iso.datetime({ offset: true }).optional(), critical: z.boolean().optional(),
});
const locatorSchema = z.strictObject({
  reference_id: z.string().regex(locatorId).nullable(), environment: z.string().regex(locatorId).nullable(),
  version: z.string().regex(locatorId).nullable(), critical: z.boolean(), code_locator:codeLocatorSchema.optional(), artifact_id:artifactIdSchema.optional(), archive_entries:archiveEntriesSchema.optional(), member_sha256:z.string().regex(digest).optional(),observation_id:z.string().uuid().optional(),receipt_sha256:z.string().regex(digest).optional(),
});

export function evidenceLocator(value: string | null) {
  if (!value) return null;
  try {
    const result = locatorSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : null;
  } catch { return null; }
}

export async function gitCommitState(root: string, commit: string, signal?: AbortSignal) {
  if (!sha.test(commit)) return "missing" as const;
  const git = async (args: string[]) => (await exec("git", ["-C", root, ...args], {
    encoding: "utf8", timeout: 2_000, maxBuffer: 16_384, windowsHide: true,
    ...(signal ? { signal } : {}), env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  })).stdout.trim();
  try {
    if (await realpath(await git(["rev-parse", "--show-toplevel"])) !== root) return "unavailable" as const;
    await git(["symbolic-ref", "--quiet", "HEAD"]);
  } catch { return "unavailable" as const; }
  try { await git(["cat-file", "-e", commit + "^{commit}"]); }
  catch { return signal?.aborted ? "unavailable" as const : "missing" as const; }
  try { await git(["merge-base", "--is-ancestor", commit, "HEAD"]); return "verified_observation" as const; }
  catch (error) { return !signal?.aborted && (error as { code?: number }).code === 1 ? "changed" as const : "unavailable" as const; }
}

export async function captureEvidence(input: MemoryEvidenceInput, projectId: string, root: string, signal?: AbortSignal): Promise<EvidenceSnapshot> {
  const parsed = evidenceInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("INVALID_MEMORY_EVIDENCE");
  const item = parsed.data;
  const kind = item.evidence_type ?? (item.observation_id ? "database_query" : item.artifact_id ? "binary_artifact" : item.path ? "source_code" : item.commit_sha ? "git_commit" : null);
  if ([item.notes, item.reference_id, item.environment, item.version].some((text) => text && scrubMemoryText(text) !== text)) {
    throw new Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
  }
  if ((item.line_start !== undefined || item.line_end !== undefined) && (!item.path || kind === "binary_artifact" ||
      (item.line_start !== undefined && item.line_end !== undefined && item.line_end < item.line_start))) {
    throw new Error("INVALID_MEMORY_EVIDENCE_RANGE");
  }
  if(item.code_locator&&(kind!=="source_code"||!item.path||item.line_start===undefined||item.line_end===undefined)){
    throw Error("CODE_LOCATOR_SOURCE_ANCHOR_REQUIRED");
  }
  if(item.archive_entries&&!item.artifact_id)throw Error("INVALID_EXTERNAL_ARTIFACT_LOCATOR");
  if(item.artifact_id&&((!kind||!externalTypes.has(kind))||item.path||item.commit_sha||item.code_locator||item.line_start||item.line_end))throw Error("INVALID_EXTERNAL_ARTIFACT_LOCATOR");
  if(item.observation_id&&(kind!=="database_query"||item.artifact_id||item.archive_entries||item.path||item.commit_sha||
      item.code_locator||item.reference_id))throw Error("INVALID_ORACLE_OBSERVATION_LOCATOR");
  const manual = kind !== null && manualTypes.has(kind);
  if (manual && (!item.environment || !item.expires_at || (!item.observation_id&&(!item.reference_id||!item.observed_at||
      (!item.artifact_id&&!item.fingerprint))) || item.path || item.commit_sha)) {
    throw new Error("MEMORY_EVIDENCE_OBSERVATION_REQUIRED");
  }
  signal?.throwIfAborted();
  const observation=item.observation_id?await observationEvidence(projectId,item.observation_id):undefined;
  const receipt=observation?.observation;
  signal?.throwIfAborted();
  const observed = receipt ? Date.parse(receipt.observed_at) : item.observed_at ? Date.parse(item.observed_at) : null;
  if(receipt&&((item.observed_at&&Date.parse(item.observed_at)!==observed)||
      (item.fingerprint&&item.fingerprint.toLowerCase()!==receipt.result_digest)))throw Error("ORACLE_OBSERVATION_BINDING_MISMATCH");
  const expires = item.expires_at ? Date.parse(item.expires_at) : null;
  if ((observed !== null && observed > Date.now() + 5 * 60_000) ||
      (expires !== null && (observed === null || expires <= observed || expires - observed > 366 * 86_400_000))) {
    throw new Error("MEMORY_EVIDENCE_TTL_INVALID");
  }
  if (item.commit_sha) {
    const state = await gitCommitState(root, item.commit_sha, signal);
    if (state !== "verified_observation") throw new Error("MEMORY_EVIDENCE_COMMIT_UNAVAILABLE");
  }
  let memberHash:string|undefined;
  let fileHash: string | null = null;
  let path: string | null = null;
  if(item.artifact_id){
    const snapshot=await fingerprintExternalArtifact(projectId,item.artifact_id,signal,item.archive_entries);
    if(snapshot.hash!==snapshot.expected||(item.fingerprint&&item.fingerprint.toLowerCase()!==snapshot.hash))throw Error("MEMORY_EVIDENCE_FINGERPRINT_MISMATCH");
    fileHash=snapshot.hash;memberHash=snapshot.memberHash;
  }else if (item.path) {
    if (!kind || !fileTypes.has(kind)) throw new Error("MEMORY_EVIDENCE_PATH_DENIED");
    const snapshot = await fingerprintFile(projectId, item.path, kind, signal);
    if ((item.line_start ?? 1) > snapshot.lineCount || (item.line_end ?? 1) > snapshot.lineCount) {
      throw new Error("MEMORY_EVIDENCE_RANGE_OUT_OF_BOUNDS");
    }
    if (item.fingerprint && item.fingerprint.toLowerCase() !== snapshot.hash) throw new Error("MEMORY_EVIDENCE_FINGERPRINT_MISMATCH");
    path = snapshot.normalized;
    fileHash = snapshot.hash;
  } else if (kind === "source_code" || kind === "binary_artifact" || kind === "configuration" || (kind === "git_commit" && !item.commit_sha)) {
    throw new Error("MEMORY_EVIDENCE_LOCATOR_REQUIRED");
  }
  const fingerprint = fileHash ?? receipt?.result_digest ?? (manual ? item.fingerprint?.toLowerCase() ?? null : null);
  return {
    path, line_start: item.line_start ?? null, line_end: item.line_end ?? null, commit_sha: item.commit_sha?.toLowerCase() ?? null,
    file_hash: fileHash, evidence_json: JSON.stringify({ notes: item.notes ?? "" }), evidence_type: kind,
    locator_json: kind ? JSON.stringify({ reference_id: item.reference_id ?? null, environment: item.environment ?? null,
      version: item.version ?? null, critical: item.critical ?? true, ...(item.code_locator?{code_locator:item.code_locator}:{}), ...(item.artifact_id?{artifact_id:item.artifact_id}:{}), ...(item.archive_entries?{archive_entries:item.archive_entries,member_sha256:memberHash}:{}), ...(observation?{observation_id:observation.observation.observation_id,receipt_sha256:observation.receiptHash}:{}) }) : null,
    fingerprint_algorithm: fingerprint ? "sha256" : null, fingerprint,
    observed_at: observed === null ? (fileHash || item.commit_sha ? new Date().toISOString() : null) : new Date(observed).toISOString(),
    expires_at: expires === null ? null : new Date(expires).toISOString(),
    verification_method: receipt ? "oracle_observation_receipt" : item.artifact_id ? "external_artifact_sha256" : fileHash ? "file_sha256" : kind === "git_commit" ? "git_ancestry" :
      manual ? "manual_observation" : kind === "user_decision" ? "approval_history" : null,
    schema_version: kind ? 1 : null,
  };
}

export type EvidenceCheck = { result: EvidenceResult; file?: { realFile: string; stamp: string; registryFile?:string; registryStamp?:string } };

export async function checkEvidence(row: EvidenceRow, context: {
  projectId: string; root: string; independentDecisionSeen: boolean; signal?: AbortSignal; now: number;
}): Promise<EvidenceCheck> {
  const type = row.evidence_type;
  const checked_at = new Date(context.now).toISOString();
  const base = { evidence_id: row.id, evidence_type: type, checked_at };
  const result = (status: EvidenceResult["result"], reason: string, method = row.verification_method ?? "none") =>
    ({ result: { ...base, result: status, reason, method } });
  if (context.signal?.aborted) return result("unavailable", "VERIFICATION_BUDGET_EXCEEDED");
  const expires = row.expires_at ? Date.parse(row.expires_at) : null;
  if (expires !== null && Number.isFinite(expires) && expires <= context.now) return result("expired", "OBSERVATION_TTL_EXPIRED");
  if (row.expires_at && !Number.isFinite(expires)) return result("unavailable", "EVIDENCE_TTL_INVALID");
  const externalLocator=evidenceLocator(row.locator_json);
  const observationId=externalLocator?.observation_id;
  if(observationId||row.verification_method==="oracle_observation_receipt"){
    if(!observationId||type!=="database_query"||row.path||externalLocator.artifact_id||!externalLocator.environment||!externalLocator.receipt_sha256||
      row.fingerprint_algorithm!=="sha256"||!row.fingerprint||!row.observed_at||expires===null) {
      return result("unavailable","ORACLE_OBSERVATION_LOCATOR_INVALID");
    }
    try{
      const {observation,receiptHash,file}=await observationEvidence(context.projectId,observationId);
      if(context.signal?.aborted)return result("unavailable","VERIFICATION_BUDGET_EXCEEDED");
      if(externalLocator.receipt_sha256!==receiptHash||row.fingerprint!==observation.result_digest||Date.parse(row.observed_at)!==Date.parse(observation.observed_at))
        return result("changed","ORACLE_OBSERVATION_DIVERGED");
      return {result:{...base,result:"unavailable",reason:"ORACLE_RECEIPT_VERIFIED_LIVE_STATE_UNVERIFIED",
        method:"oracle_observation_receipt",fingerprint:observation.result_digest,observation_integrity:"verified"},file};
    }catch{return result("unavailable","ORACLE_OBSERVATION_UNAVAILABLE");}
  }
  const artifact=externalLocator?.artifact_id;
  if(artifact||row.verification_method==="external_artifact_sha256"){
    if(!artifact||Boolean(externalLocator?.archive_entries)!==Boolean(externalLocator?.member_sha256)||(!type||!externalTypes.has(type))||row.path||row.fingerprint_algorithm!=="sha256"||!row.fingerprint||!digest.test(row.fingerprint))return result("unavailable","ARTIFACT_LOCATOR_INVALID");
    try{
      const actual=await fingerprintExternalArtifact(context.projectId,artifact,context.signal,externalLocator?.archive_entries);
      if(actual.hash!==row.fingerprint||actual.hash!==actual.expected||(externalLocator?.member_sha256&&actual.memberHash!==externalLocator.member_sha256))return result("changed","ARTIFACT_FINGERPRINT_CHANGED");
      if(manualTypes.has(type))return {result:{...base,result:"unavailable",reason:"OBSERVATION_BYTES_VERIFIED_LIVE_STATE_UNVERIFIED",method:"external_artifact_sha256",fingerprint:actual.hash,artifact_integrity:"verified"},file:{realFile:actual.realFile,stamp:actual.stamp,registryFile:actual.registryFile,registryStamp:actual.registryStamp}};
      return {result:{...base,result:"unchanged",reason:"ARTIFACT_FINGERPRINT_UNCHANGED",method:"external_artifact_sha256",fingerprint:actual.hash},file:{realFile:actual.realFile,stamp:actual.stamp,registryFile:actual.registryFile,registryStamp:actual.registryStamp}};
    }catch(e){
      if(context.signal?.aborted)return result("unavailable","VERIFICATION_BUDGET_EXCEEDED");
      if((e as NodeJS.ErrnoException).code==="ENOENT")return result("missing","ARTIFACT_MISSING");
      if((e as Error).message==="ARTIFACT_CHANGED_DURING_CHECK")return result("changed","ARTIFACT_CHANGED_DURING_CHECK");
      return result("unavailable","ARTIFACT_SCOPE_OR_READ_UNAVAILABLE");
    }
  }
  if (type && fileTypes.has(type) && row.path && row.fingerprint_algorithm === "sha256" && row.fingerprint && digest.test(row.fingerprint)) {
    try {
      const actual = await fingerprintFile(context.projectId, row.path, type, context.signal);
      if (actual.hash !== row.fingerprint) return result("changed", "FILE_FINGERPRINT_CHANGED");
      if (row.commit_sha) {
        const commit = await gitCommitState(context.root, row.commit_sha, context.signal);
        if (context.signal?.aborted) return result("unavailable","VERIFICATION_BUDGET_EXCEEDED","git_ancestry");
        if (commit !== "verified_observation") return result(commit, commit==="changed"?"GIT_COMMIT_NOT_ANCESTOR":commit==="missing"?"GIT_COMMIT_MISSING":"GIT_DEPENDENCY_UNAVAILABLE", "git_ancestry");
      }
      return { result: { ...base, result: "unchanged", reason: "FILE_FINGERPRINT_UNCHANGED", method: "file_sha256", fingerprint: actual.hash },
        file: { realFile: actual.realFile, stamp: actual.stamp } };
    } catch (error) {
      const code = (error as { code?: string; message?: string }).message;
      if (code === "MEMORY_EVIDENCE_CHANGED_DURING_CHECK") return result("changed", "FILE_CHANGED_DURING_CHECK");
      if (context.signal?.aborted) return result("unavailable", "VERIFICATION_BUDGET_EXCEEDED");
      if (code === "PATH_NOT_FOUND") return result("missing", "FILE_MISSING");
      return result("unavailable", "FILE_SCOPE_OR_READ_UNAVAILABLE");
    }
  }
  if (type === "git_commit" && row.commit_sha) {
    const status = await gitCommitState(context.root, row.commit_sha, context.signal);
    if(context.signal?.aborted)return result("unavailable","VERIFICATION_BUDGET_EXCEEDED","git_ancestry");
    return result(status, status === "verified_observation" ? "GIT_COMMIT_IS_REACHABLE" : status==="changed"?"GIT_COMMIT_NOT_ANCESTOR":status==="missing"?"GIT_COMMIT_MISSING":"GIT_DEPENDENCY_UNAVAILABLE", "git_ancestry");
  }
  if (type === "user_decision") {
    return context.independentDecisionSeen
      ? result("verified_observation", "INDEPENDENT_DECISION_REVIEW_PRESENT", "approval_history")
      : result("unavailable", "INDEPENDENT_DECISION_REVIEW_UNAVAILABLE", "approval_history");
  }
  if (type && manualTypes.has(type)) {
    return result("unavailable", "MANUAL_OBSERVATION_REVIEW_REQUIRED", "manual_observation");
  }
  if (type === "knowledge_document" || type === "test_result") {
    return result("unavailable", "REFERENCED_ARTIFACT_UNAVAILABLE");
  }
  return result("unsupported", "EVIDENCE_METHOD_UNSUPPORTED");
}
