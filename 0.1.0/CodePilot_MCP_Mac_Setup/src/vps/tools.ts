import type { McpServer } from "@modelcontextprotocol/server";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { centralTrust, currentTrustSignal } from "../trust/manager.js";
import { getApprovedProject } from "../workspace/registry.js";
import { connectVps, coordinatorStatus } from "./ssh.js";

const hostname = /^[a-z0-9_][a-z0-9_.-]*$/i;

export function registerVpsTool(server: McpServer) {
  const targetSchema=z.strictObject({
      project_id: z.string().min(1).max(100),
      host: z.string().max(253).refine((value) => isIP(value) !== 0 || hostname.test(value)),
      user: z.string().regex(/^[a-z_][a-z0-9_.-]{0,63}$/i).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      identity_file: z.string().max(4096).refine((value) => isAbsolute(value) && !value.includes("\0")).optional(),
  });
  server.registerTool("vps_connect", {
    title: "Connect to a VPS using native OpenSSH",
    description: "Use existing authorized OpenSSH identities on Windows or macOS with strict host verification. On macOS only, owner-confirmed native setup can enroll a key; on Windows missing host trust or authentication requires local owner setup. Never pass the password to the tool or chat. Use the returned target and optional identity_file with computer_shell for later SSH commands. Requires Full Trust for native Terminal commands.",
    inputSchema: targetSchema,
  }, async ({ project_id, identity_file, ...target }, context) => {
    const project = await getApprovedProject(project_id);
    if (!centralTrust.isFull(project) || centralTrust.state().grant?.scope.terminal !== "native_commands")
      throw Error("TRUST_NATIVE_TERMINAL_REQUIRED");
    const trustSignal = currentTrustSignal();
    const signal = trustSignal ? AbortSignal.any([trustSignal, context.mcpReq.signal]) : context.mcpReq.signal;
    try {
      const payload = await connectVps(target, signal, identity_file);
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error && /^VPS_SSH_[A-Z_]+$/.test(error.message)
        ? error.message
        : "VPS_SSH_LOCAL_SETUP_FAILED";
      const payload = { ok: false, error: { code } };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
    }
  });
  server.registerTool("vps_coordinator_status", {
    title:"Read production Coordinator deployment status",
    description:"Read status using a fixed, owner-installed remote helper. Requires existing SSH authorization and native Terminal Full Trust. No enrollment, arbitrary commands, or deployment.",
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
    inputSchema:targetSchema,
  },async({project_id,identity_file,...target},context)=>{
    const project=await getApprovedProject(project_id);
    if(!centralTrust.isFull(project)||centralTrust.state().grant?.scope.terminal!=="native_commands")throw Error("TRUST_NATIVE_TERMINAL_REQUIRED");
    const trustSignal=currentTrustSignal();
    const signal=trustSignal?AbortSignal.any([trustSignal,context.mcpReq.signal]):context.mcpReq.signal;
    try{
      const payload=await coordinatorStatus(target,signal,identity_file);
      return {content:[{type:"text",text:JSON.stringify(payload)}],structuredContent:payload};
    }catch(error){
      signal.throwIfAborted();
      const code=error instanceof Error&&/^VPS_SSH_[A-Z_]+$/.test(error.message)?error.message:"VPS_SSH_STATUS_UNAVAILABLE";
      const payload={ok:false,error:{code}};
      return {content:[{type:"text",text:JSON.stringify(payload)}],structuredContent:payload,isError:true};
    }
  });

}
