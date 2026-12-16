export type ErrorSourceCategory =
  | "codepilot_policy"
  | "mcp_protocol_transport"
  | "local_os"
  | "git"
  | "remote_service"
  | "network"
  | "external_host_rejection"
  | "unknown";

export const ERROR_SOURCE_LABELS: Record<ErrorSourceCategory, string> = {
  codepilot_policy: "CodePilot Policy",
  mcp_protocol_transport: "MCP Protocol / Transport",
  local_os: "Local OS",
  git: "Git",
  remote_service: "Remote Service",
  network: "Network",
  external_host_rejection: "External Host Rejection",
  unknown: "Unknown",
};

export type ErrorAttribution = {
  source: ErrorSourceCategory;
  source_label: string;
  evidence: string;
  server_received: boolean;
};

const AMBIGUOUS_CODES = new Set([
  "GIT_WRITE_FAILED_REVIEW_STATE",
  "GIT_OPERATION_FAILED",
  "GIT_WORKER_OUTPUT_INVALID",
  "VPS_SSH_CONNECTION_OR_AUTH_UNAVAILABLE",
  "VPS_SSH_STATUS_UNAVAILABLE",
  "VPS_SSH_LOCAL_SETUP_FAILED",
  "VPS_SSH_SETUP_CANCELLED_OR_FAILED",
  "TRUST_TOOL_FAILED",
  "TRUST_MANAGEMENT_FAILED",
  "MCP_ADAPTER_FAILED",
  "MUSE_INTERNAL_ERROR",
  "RECORDING_FAILED",
  "POSTMAN_WORKFLOW_FAILED",
  "POSTMAN_APPROVAL_FAILED",
  "PATCH_FAILED",
  "CHANGE_DECISION_FAILED",
  "BENCHMARK_FAILED",
  "SHARED_MEMORY_UNAVAILABLE",
]);

const LOCAL_OS_ERRNOS = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENOTDIR",
  "ENOSPC",
  "EMFILE",
  "ENOMEM",
  "ENOBUFS",
]);

const NETWORK_ERRNOS = new Set([
  "ENOTFOUND",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

const LOCAL_OS_CODES = new Set([
  "GIT_NOT_AVAILABLE",
  "GIT_DIFF_TOO_LARGE",
  "VPS_SSH_PLATFORM_UNSUPPORTED",
  "VPS_SSH_LOCAL_COMMAND_FAILED",
  "VPS_SSH_KEY_GENERATION_FAILED",
  "VPS_SSH_WINDOWS_OWNER_SETUP_REQUIRED",
  "TRUST_NATIVE_AUTH_PLATFORM_UNSUPPORTED",
  "ORACLE_OBSERVATION_PLATFORM_UNSUPPORTED",
  "SERENA_NOT_CONFIGURED",
  "MUSE_NATIVE_VALIDATOR_UNAVAILABLE",
  "MUSE_LOCAL_DOWNLOAD_FAILED",
  "OWNER_PLATFORM_UNSUPPORTED",
  "OWNER_HELPER_SOURCE_MISSING",
  "OWNER_SSH_IDENTITY_MISSING",
]);

const GIT_EXECUTION_CODES = new Set([
  "NOT_A_GIT_REPOSITORY",
  "GIT_COMMAND_FAILED",
  "GIT_CREDENTIAL_CONFIG_UNAVAILABLE",
  "GIT_NOTHING_TO_COMMIT",
  "GIT_INDEX_LOCKED",
  "GIT_MERGE_CONFLICT",
  "GIT_DIRTY_WORKTREE",
  "GIT_DIFF_FAILED",
  "GIT_LOG_FAILED",
  "GIT_SHOW_FAILED",
  "GIT_BLAME_FAILED",
  "GIT_STATUS_FAILED",
]);

const CODEPILOT_POLICY_EXACT = new Set([
  "LOCAL_APPROVAL_REQUIRED",
  "CHAT_APPROVAL_UNAVAILABLE",
  "PATH_ESCAPE_DENIED",
  "PATCH_EXPIRED",
  "PATCH_ALREADY_USED",
  "PATCH_HASH_MISMATCH",
  "MCP_SHELL_COMMAND_REQUIRED",
  "MCP_SHELL_COMMAND_NOT_REGISTERED",
  "MCP_SHELL_ARGUMENTS_INVALID",
  "MCP_SHELL_STDIN_INVALID",
  "MCP_SHELL_REGISTERED_STDIN_DENIED",
  "MCP_SCOPE_REQUIRED",
  "MCP_ADAPTER_ID_REQUIRED",
  "ORACLE_APPROVAL_REQUIRED",
  "RECORDING_IMPORT_PATH_REQUIRED",
  "RECORDING_ID_REQUIRED",
  "ENGINEERING_CAPTURE_REQUIRES_CLOSEOUT",
  "BENCHMARK_JOB_REQUIRED",
  "SHARED_MEMORY_BINDING_CHANGED",
  "SHARED_MEMORY_CONFIGURATION_INVALID",
  "OWNER_HELPER_REVOKED",
  "OWNER_HELPER_UNKNOWN",
  "OWNER_OPERATION_OUT_OF_SCOPE",
  "AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED",
  "AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED",
  "AUTONOMOUS_SCHEDULE_REQUEST_INVALID",
]);

const MUSE_POLICY_CODES = new Set([
  "MUSE_LOCAL_EXPECTED_STAGE_REQUIRED",
  "MUSE_LOCAL_OPERATION_STAGE_INVALID",
  "MUSE_SEMANTIC_OPERATION_NOT_ALLOWED",
  "MUSE_LOCAL_RUNTIME_REQUIRED",
  "MUSE_ARTIFACT_TYPE_NOT_ALLOWED",
  "MUSE_CONFIGURATION_INVALID",
  "MUSE_CREDENTIALS_MUST_BE_DISTINCT",
  "MUSE_UPSTREAM_INVALID",
  "MUSE_UPSTREAM_HTTPS_REQUIRED",
  "MUSE_LOCAL_FINAL_OPERATION_REQUIRED",
  "MUSE_RECOVERY_LEASE_REQUIRED",
  "MUSE_RECOVERY_EVIDENCE_ARTIFACT_NOT_REGISTERED",
]);

const MCP_PROTOCOL_CODES = new Set([
  "MCP_UPSTREAM_TIMEOUT",
  "MCP_UPSTREAM_CLOSED",
  "MCP_UPSTREAM_PROTOCOL_ERROR",
  "MUSE_RESPONSE_TOO_LARGE",
  "MUSE_RESPONSE_INVALID",
  "MUSE_JOB_LIST_INVALID",
  "MUSE_ARTIFACT_LIST_INVALID",
]);

const REMOTE_SERVICE_CODES = new Set([
  "COORDINATOR_HTTP_ERROR",
  "MUSE_LEASE_EXPIRED",
  "MUSE_ARTIFACT_NOT_REGISTERED",
  "MUSE_COORDINATOR_UPGRADE_REQUIRED",
  "ORACLE_SQL_ERROR",
  "POSTMAN_CREATE_VERIFY_AMBIGUOUS",
  "POSTMAN_REQUEST_VERIFY_FAILED",
  "POSTMAN_REQUEST_AMBIGUOUS",
  "POSTMAN_REQUEST_APPEARED_REPREVIEW",
  "POSTMAN_ACCOUNT_SCOPE_UNAVAILABLE",
  "VPS_SSH_HOST_KEY_CHANGED",
  "VPS_SSH_HOST_UNVERIFIED",
  "VPS_SSH_PASSWORD_UNAVAILABLE",
  "VPS_SSH_INVALID_PUBLIC_KEY",
  "VPS_SSH_KEY_NOT_ACCEPTED",
  "VPS_SSH_STATUS_INVALID",
  "OWNER_HELPER_CONTAINER_UPGRADE_REQUIRED",
  "OWNER_HELPER_INSTALL_VERIFY_FAILED",
  "OWNER_HELPER_RESPONSE_INVALID",
  "OWNER_SSH_HOST_UNVERIFIED",
  "OWNER_SSH_PERMISSION_DENIED",
  "OWNER_SSH_SUDO_REQUIRED",
  "AUTONOMOUS_SCHEDULE_OWNER_HELPER_UNAVAILABLE",
  "AUTONOMOUS_SCHEDULE_OWNER_RESPONSE_INVALID",
]);

const NETWORK_CODES = new Set([
  "MUSE_UPSTREAM_UNAVAILABLE_RECONCILE_BEFORE_RETRY",
  "SHARED_MEMORY_OFFLINE",
  "BBC_COORDINATOR_UNAVAILABLE",
]);

function attr(
  source: ErrorSourceCategory,
  evidence: string,
  server_received = true,
): ErrorAttribution {
  return {
    source,
    source_label: ERROR_SOURCE_LABELS[source],
    evidence,
    server_received,
  };
}

/**
 * Attribute an error strictly from observed error codes or OS errnos.
 * Ambiguous or generic catch-all failures always return `unknown` rather than guessing.
 * Never returns `external_host_rejection` for an in-server call (`server_received: true`).
 */
export function classifyErrorSource(
  code: string,
  options?: { errno?: string; domain?: string },
): ErrorAttribution {
  const errno = options?.errno?.toUpperCase();
  if (errno && NETWORK_ERRNOS.has(errno)) {
    return attr("network", `errno:${errno}`);
  }
  if (errno && LOCAL_OS_ERRNOS.has(errno)) {
    return attr("local_os", `errno:${errno}`);
  }

  if (!code || AMBIGUOUS_CODES.has(code)) {
    return attr("unknown", "insufficient_source_evidence");
  }

  if (
    MCP_PROTOCOL_CODES.has(code) ||
    /^(MCP_PROTOCOL_|MCP_TRANSPORT_|JSONRPC_)/.test(code)
  ) {
    return attr("mcp_protocol_transport", `code:${code}`);
  }

  if (LOCAL_OS_CODES.has(code) || /^WINDOWS_DESKTOP_/.test(code)) {
    return attr("local_os", `code:${code}`);
  }

  if (
    NETWORK_CODES.has(code) ||
    /^(GIT_NETWORK_|VPS_SSH_NETWORK_|JETBRAINS_CONNECTION_)/.test(code)
  ) {
    return attr("network", `code:${code}`);
  }

  if (
    REMOTE_SERVICE_CODES.has(code) ||
    /^GIT_(REMOTE_|AUTHENTICATION_REQUIRED|NON_FAST_FORWARD)/.test(code) ||
    /^POSTMAN_REMOTE_/.test(code) ||
    /^COORDINATOR_HTTP_/.test(code) ||
    /^ORACLE_AUTH_/.test(code)
  ) {
    return attr("remote_service", `code:${code}`);
  }

  if (
    GIT_EXECUTION_CODES.has(code) ||
    /^GIT_(BRANCH|TAG|STASH|REF)_/.test(code)
  ) {
    return attr("git", `code:${code}`);
  }

  if (
    CODEPILOT_POLICY_EXACT.has(code) ||
    MUSE_POLICY_CODES.has(code) ||
    /^(TRUST_|TRUSTED_|PROJECT_|APPROVAL_|SYMLINK_|SENSITIVE_|INVALID_|REGISTRATION_|CHANGE_|MCP_SESSION_|GBP_|PPI_|OWNER_AUTHORIZATION_|OWNER_SSH_CONFIG_)/.test(
      code,
    ) ||
    /^GIT_(PROPOSAL_|STATE_|REPOSITORY_|CURRENT_BRANCH_|COMMIT_MESSAGE_POLICY_|OPERATION_BUSY|FILTERS_REQUIRE_|GLOBAL_|ABSOLUTE_REPOSITORY_PATH_REQUIRED|PATH_REQUIRED|SECRET_REVIEW_|APPROVAL_)/.test(
      code,
    ) ||
    /^POSTMAN_(LITERAL_SECRET_DENIED|APPROVAL_REQUIRED|PLAN_|DUPLICATE_|ACCOUNT_CHANGED|REQUEST_INPUT_REQUIRED)/.test(
      code,
    )
  ) {
    return attr("codepilot_policy", `code:${code}`);
  }

  if (code.endsWith("_FAILED")) {
    return attr("unknown", "insufficient_source_evidence");
  }

  if (options?.domain === "git" && /^GIT_/.test(code)) {
    return attr("git", `code:${code}`);
  }

  return attr("unknown", "insufficient_source_evidence");
}

/**
 * Attach canonical error attribution onto standard CodePilot tool error payloads
 * (`{ ok: false, error: { code, ... } }`) without overriding explicit attribution.
 */
export function attachErrorAttribution<T>(result: T, domain?: string): T {
  if (!result || typeof result !== "object") return result;
  const r = result as Record<string, any>;
  if (r.isError !== true) return result;
  const sc = r.structuredContent;
  if (!sc || typeof sc !== "object" || Array.isArray(sc)) return result;
  const err = sc.error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return result;
  if (typeof err.code !== "string" || typeof err.source === "string") {
    return result;
  }

  const prevText =
    Array.isArray(r.content) &&
    r.content[0]?.type === "text" &&
    typeof r.content[0].text === "string"
      ? r.content[0].text
      : null;
  const prevSerialized = prevText !== null ? JSON.stringify(sc) : null;

  const attribution = classifyErrorSource(
    err.code,
    domain ? { domain } : undefined,
  );
  Object.assign(err, attribution);

  if (prevText !== null && prevText === prevSerialized) {
    r.content[0].text = JSON.stringify(sc);
  }
  return result;
}

export function sanitizeSupportMessage(message: string): string {
  return String(message || "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[EMAIL_REDACTED]")
    .replace(/(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|[A-Za-z]:\\Users\\)[^\s"'`<>]+/g, "[PATH_REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

/**
 * Format a transparent diagnostic record when a host rejects a tool call before
 * the MCP server receives it. Never guesses the host's internal rejection reason.
 */
export function formatUnobservedHostRejection(input: {
  tool_name: string;
  error_message: string;
  request_id?: string | null;
  timestamp?: string;
  protocol_log_checked?: boolean;
}) {
  return {
    source: "external_host_rejection" as const,
    source_label: ERROR_SOURCE_LABELS.external_host_rejection,
    server_received: false,
    evidence: input.protocol_log_checked
      ? "no_matching_tools_call_in_mcp_protocol_log"
      : "reported_host_rejection_before_mcp_server_receipt",
    limitation:
      "CodePilot MCP Server did not receive this request; therefore CodePilot cannot obtain an execution record for this attempt or determine the external host's internal rejection reason.",
    support_record: {
      timestamp: input.timestamp ?? new Date().toISOString(),
      tool_name: input.tool_name,
      sanitized_error_message: sanitizeSupportMessage(input.error_message),
      request_id: input.request_id ?? null,
    },
  };
}
