import { centralTrust } from "./trust/manager.js";
import { getApprovedProject } from "./workspace/registry.js";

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
