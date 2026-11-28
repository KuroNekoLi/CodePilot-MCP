import {centralTrust} from "./trust/manager.js";
import {getProjectMetadata} from "./workspace/registry.js";
import { OpenAIExtensions, requestFormInput } from "@openai/mcp-extensions/server";
import type { OpenAIForm } from "@openai/mcp-extensions/server";
import type { InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";

export type ApprovalPromptResult =
  | { kind: "approved"; access?: "read_only" | "read_write" }
  | { kind: "denied" }
  | { kind: "input_required"; result: InputRequiredResult }
  | { kind: "unavailable" };

function approvalForm(requireAccess: boolean): OpenAIForm {
  return {
    type: "object",
    properties: {
      decision: {
        type: "string",
        enum: ["approve", "deny"],
        title: "Decision",
        description: "Approve only if the displayed project or exact change is correct.",
        enumNames: ["Approve", "Deny"],
      },
      ...(requireAccess ? {
        access: {
          type: "string" as const,
          enum: ["read_only", "read_write"],
          title: "Project access",
          description: "Choose whether this project registration may write files or run project commands.",
          enumNames: ["Read only", "Read and write"],
        },
      } : {}),
    },
    required: requireAccess ? ["decision", "access"] : ["decision"],
  };
}

function fromResponse(response: { action: string; content?: Record<string, unknown> }): ApprovalPromptResult {
  if (response.action !== "accept" || response.content?.decision !== "approve") return { kind: "denied" };
  const access = response.content.access;
  return { kind: "approved", ...(access === "read_only" || access === "read_write" ? { access } : {}) };
}

/** Ask the human in the connected Chat/Work UI when the host supports elicitation.
 * This is an explicit human response, never inferred from model text or tool args.
 */
export async function requestChatApproval(
  context: ServerContext,
  extensions: OpenAIExtensions,
  input: { key: string; requestState: string; message: string; require_access?: boolean; project_id?:string; require_human?:boolean },
): Promise<ApprovalPromptResult> {
  if(!input.require_human&&input.project_id&&centralTrust.isFull(await getProjectMetadata(input.project_id)))return {kind:"approved"};
  centralTrust.assertRunning();
  try {
    const requestedSchema = approvalForm(input.require_access === true);
    const response = requestFormInput(context, {
      key: input.key,
      requestState: input.requestState,
      mode: "form",
      message: input.message,
      requestedSchema,
    });
    if ("resultType" in response) return { kind: "input_required", result: response };
    return fromResponse(response);
  } catch {
    try {
      const response = await extensions.elicitInputLegacy(context, {
        mode: "form",
        message: input.message,
        requestedSchema: approvalForm(input.require_access === true),
      });
      return fromResponse(response);
    } catch {
      // Tunnel clients without elicitation stay fail-closed and may use the local CLI.
      return { kind: "unavailable" };
    }
  }
}
