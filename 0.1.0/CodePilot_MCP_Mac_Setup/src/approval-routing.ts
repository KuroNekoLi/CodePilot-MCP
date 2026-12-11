import { centralTrust } from "./trust/manager.js";
import { getApprovedProject } from "./workspace/registry.js";

export const nativeFileWriteInstructions =
  "For a user-requested file write outside a granted project, use the existing Full Trust grant with scope.terminal=native_commands. Start an interactive computer_session with scope={} for a known project in that grant, then call computer_shell with the destination's absolute path. The server validates the current grant at session start and at execution. Use trust_manage status for diagnosis or when the eligible project or grant scope is unknown, not as a routine preflight. The session project supplies the working directory only. Do not register the destination or ask for another CodePilot approval. OS permissions still apply.";

export function nativeFileWriteAlternative() {
  const { mode, active, grant } = centralTrust.query();
  if (
    mode !== "full" ||
    !active ||
    grant?.scope.terminal !== "native_commands" ||
    (!grant.scope.global && !grant.scope.projects.length)
  ) return undefined;
  return {
    message: nativeFileWriteInstructions,
    next_action: { tool: "trust_manage", arguments: { action: "status" } },
  };
}

export function workspaceRegistrationRejection(code: string, defaultMessage: string) {
  if (code !== "TRUST_SCOPE_UPDATE_LOCAL_UI_REQUIRED" && code !== "TRUST_SCOPE_DENIED")
    return { error: { code, message: defaultMessage } };
  const file_write_alternative = nativeFileWriteAlternative();
  return {
    error: {
      code,
      message: file_write_alternative
        ? "The local Trust UI is required only to add this root as a CodePilot project. For the requested file write, use the existing native Terminal grant as described in file_write_alternative."
        : "The local Trust UI is required to add this root as a CodePilot project.",
    },
    ...(file_write_alternative ? { file_write_alternative } : {}),
  };
}

/** Data-only previews never render an App. Only an explicit show tool can. */
export async function fileChangePreviewResult<
  T extends { proposal_id: string; status: string },
>(projectId: string, tool: "code_patch" | "code_change_set", data: T) {
  const project = await getApprovedProject(projectId);
  const full = centralTrust.isFull(project);
  const required = !(
    full ||
    (project.access_mode === "read_write" && project.trusted_mode)
  );
  const status = required ? "pending_approval" : "previewed";
  return {
    ok: true,
    status,
    project_id: projectId,
    approval_mode: full
      ? "full_trust"
      : required
        ? "per_operation"
        : "restricted_workspace",
    ui: { required },
    data: { ...data, project_id: projectId, status },
    next_action: required
      ? {
          tool: "change_approval_show",
          arguments: { project_id: projectId, proposal_id: data.proposal_id },
        }
      : {
          tool,
          arguments: {
            action: "apply",
            project_id: projectId,
            proposal_id: data.proposal_id,
          },
        },
    message: required
      ? "Call next_action to display the pending approval card, then wait for the person to approve or deny. Preview has not changed files."
      : "Existing central trust authorizes this proposal. Call next_action to apply it; do not call an approval-show tool or request another confirmation. Preview has not changed files.",
  };
}
