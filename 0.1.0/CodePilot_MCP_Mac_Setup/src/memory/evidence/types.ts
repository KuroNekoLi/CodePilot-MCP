export const evidenceTypes = ["source_code", "git_commit", "binary_artifact", "configuration", "database_query",
  "runtime_trace", "knowledge_document", "user_decision", "test_result"] as const;
export type EvidenceType = typeof evidenceTypes[number];
export type CodeLocator = {
  provider: "serena" | "gitnexus" | "manual";
  symbol: string;
  kind: "symbol" | "call_edge";
  target_symbol?: string;
  graph_node_id?: string;
  indexed_commit?: string;
};
export type MemoryEvidenceInput = {
  code_locator?: CodeLocator;
  artifact_id?: string;
  observation_id?: string;
  archive_entries?: string[];
  path?: string;
  line_start?: number;
  line_end?: number;
  commit_sha?: string;
  notes?: string;
  evidence_type?: EvidenceType;
  reference_id?: string;
  environment?: string;
  version?: string;
  fingerprint?: string;
  observed_at?: string;
  expires_at?: string;
  critical?: boolean;
};

export type EvidenceSnapshot = {
  path: string | null;
  line_start: number | null;
  line_end: number | null;
  commit_sha: string | null;
  file_hash: string | null;
  evidence_json: string;
  evidence_type: string | null;
  locator_json: string | null;
  fingerprint_algorithm: string | null;
  fingerprint: string | null;
  observed_at: string | null;
  expires_at: string | null;
  verification_method: string | null;
  schema_version: number | null;
};
export type EvidenceRow = EvidenceSnapshot & { id: string; memory_id: string };
export type EvidenceResult = {
  evidence_id: string;
  evidence_type: string | null;
  result: "unchanged" | "changed" | "missing" | "unavailable" | "expired" | "unsupported" | "verified_observation";
  reason: string;
  method: string;
  fingerprint?: string;
  checked_at: string;
  artifact_integrity?: "verified";
  observation_integrity?: "verified";
};

export type VerificationStatus = "verified" | "partial" | "unknown" | "needs_review" | "invalidated";
export type MemoryFreshness = {
  lifecycle_status: string;
  verification_status: VerificationStatus;
  applicability: "applicable" | "wrong_branch" | "unknown";
  reason: string;
  checked_at: string;
  policy_version: number;
  usable_as_current_fact: boolean;
  verification_evidence: EvidenceResult[];
};
