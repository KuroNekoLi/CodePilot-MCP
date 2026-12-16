import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ERROR_SOURCE_LABELS,
  attachErrorAttribution,
  classifyErrorSource,
  formatUnobservedHostRejection,
  sanitizeSupportMessage,
} from "./error-attribution.js";

test("classifyErrorSource maps all in-server attribution categories with concrete evidence", () => {
  const cases = [
    ["TRUST_NATIVE_TERMINAL_REQUIRED", "codepilot_policy", "CodePilot Policy"],
    ["PROJECT_NOT_APPROVED", "codepilot_policy", "CodePilot Policy"],
    ["GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED", "codepilot_policy", "CodePilot Policy"],
    ["MCP_UPSTREAM_TIMEOUT", "mcp_protocol_transport", "MCP Protocol / Transport"],
    ["MUSE_RESPONSE_INVALID", "mcp_protocol_transport", "MCP Protocol / Transport"],
    ["GIT_NOT_AVAILABLE", "local_os", "Local OS"],
    ["WINDOWS_DESKTOP_FOCUS_REQUIRED", "local_os", "Local OS"],
    ["VPS_SSH_PLATFORM_UNSUPPORTED", "local_os", "Local OS"],
    ["NOT_A_GIT_REPOSITORY", "git", "Git"],
    ["GIT_COMMAND_FAILED", "git", "Git"],
    ["GIT_REMOTE_POLICY_REJECTED", "remote_service", "Remote Service"],
    ["VPS_SSH_HOST_KEY_CHANGED", "remote_service", "Remote Service"],
    ["COORDINATOR_HTTP_502", "remote_service", "Remote Service"],
    ["GIT_NETWORK_FAILED", "network", "Network"],
    ["MUSE_UPSTREAM_UNAVAILABLE_RECONCILE_BEFORE_RETRY", "network", "Network"],
  ] as const;

  for (const [code, expectedSource, expectedLabel] of cases) {
    const attr = classifyErrorSource(code);
    assert.equal(attr.source, expectedSource, code);
    assert.equal(attr.source_label, expectedLabel, code);
    assert.equal(attr.server_received, true, code);
    assert.ok(attr.evidence.startsWith("code:"), code);
  }

  assert.equal(classifyErrorSource("ANY_CODE", { errno: "EACCES" }).source, "local_os");
  assert.equal(classifyErrorSource("ANY_CODE", { errno: "ETIMEDOUT" }).source, "network");
});

test("classifyErrorSource refuses to guess on ambiguous or generic failures", () => {
  const ambiguous = [
    "",
    "GIT_OPERATION_FAILED",
    "GIT_WRITE_FAILED_REVIEW_STATE",
    "VPS_SSH_STATUS_UNAVAILABLE",
    "VPS_SSH_LOCAL_SETUP_FAILED",
    "TRUST_TOOL_FAILED",
    "MCP_ADAPTER_FAILED",
    "MUSE_INTERNAL_ERROR",
    "UNEXPECTED_SUBSYSTEM_FAILED",
  ];
  for (const code of ambiguous) {
    const attr = classifyErrorSource(code);
    assert.equal(attr.source, "unknown", code);
    assert.equal(attr.source_label, ERROR_SOURCE_LABELS.unknown, code);
    assert.equal(attr.evidence, "insufficient_source_evidence", code);
    assert.equal(attr.server_received, true, code);
    assert.notEqual(attr.source, "external_host_rejection");
  }
});

test("attachErrorAttribution enriches standard error payloads without breaking existing fields", () => {
  const original = {
    ok: false,
    error: { code: "PROJECT_NOT_APPROVED", message: "The project has not been locally approved." },
  };
  const response = attachErrorAttribution({
    content: [{ type: "text", text: JSON.stringify(original) }],
    structuredContent: structuredClone(original) as {
      ok: boolean;
      error: Record<string, unknown>;
    },
    isError: true,
  });

  assert.equal(response.structuredContent.error.code, "PROJECT_NOT_APPROVED");
  assert.equal(response.structuredContent.error.source, "codepilot_policy");
  assert.equal(response.structuredContent.error.source_label, "CodePilot Policy");
  assert.equal(response.structuredContent.error.server_received, true);
  assert.deepEqual(JSON.parse(response.content[0]!.text), response.structuredContent);
});

test("formatUnobservedHostRejection acknowledges missing server record and sanitizes support details", () => {
  const report = formatUnobservedHostRejection({
    tool_name: "git_manage",
    error_message:
      "Host blocked call for /Users/alice/secret/repo with Bearer secret_token_123 by alice@example.com",
    request_id: "req_abc123",
    timestamp: "2026-12-16T04:00:00Z",
    protocol_log_checked: true,
  });

  assert.equal(report.source, "external_host_rejection");
  assert.equal(report.source_label, "External Host Rejection");
  assert.equal(report.server_received, false);
  assert.equal(report.evidence, "no_matching_tools_call_in_mcp_protocol_log");
  assert.match(report.limitation, /did not receive this request/i);
  assert.equal(report.support_record.tool_name, "git_manage");
  assert.equal(report.support_record.request_id, "req_abc123");
  assert.equal(report.support_record.timestamp, "2026-12-16T04:00:00Z");
  assert.doesNotMatch(report.support_record.sanitized_error_message, /alice|secret_token_123/);
  assert.match(report.support_record.sanitized_error_message, /\[PATH_REDACTED\]/);
  assert.match(report.support_record.sanitized_error_message, /Bearer \[REDACTED\]/);
  assert.match(report.support_record.sanitized_error_message, /\[EMAIL_REDACTED\]/);
  assert.equal(sanitizeSupportMessage("C:\\Users\\Bob\\repo\\file.txt"), "[PATH_REDACTED]");
});
