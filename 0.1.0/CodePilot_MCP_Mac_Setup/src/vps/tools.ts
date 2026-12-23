import type { McpServer } from "@modelcontextprotocol/server";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { centralTrust, currentTrustSignal } from "../trust/manager.js";
import { parseSshTarget, resolveOwnerAuthority, type ResolvedOwnerAuthority } from "../trust/owner-authority.js";
import { getApprovedProject } from "../workspace/registry.js";
import { connectVps, coordinatorStatus, type SshTarget } from "./ssh.js";
import { classifyErrorSource } from "../error-attribution.js";

const hostname = /^[a-z0-9_][a-z0-9_.-]*$/i;

export function resolveVpsConnectTargetAndOwnerIdentity(
  target: SshTarget,
  explicitIdentity: string | undefined,
  resolveAuthority: () => Pick<ResolvedOwnerAuthority, "ssh_target" | "ssh_identity"> = resolveOwnerAuthority,
): { target: SshTarget; ownerIdentity?: string | undefined } {
  if (explicitIdentity) return { target };
  let authority: Pick<ResolvedOwnerAuthority, "ssh_target" | "ssh_identity">;
  try {
    authority = resolveAuthority();
  } catch {
    return { target };
  }
  let parsed: { user: string; host: string };
  try {
    parsed = parseSshTarget(authority.ssh_target);
  } catch {
    return { target };
  }
  const hostMatches = target.host.toLowerCase() === parsed.host.toLowerCase();
  const portMatches = target.port === undefined || target.port === 22;
  const userMatches = target.user === undefined || target.user === parsed.user;
  if (!hostMatches || !portMatches || !userMatches) {
    return { target };
  }
  const resolvedTarget: SshTarget = target.user === undefined
    ? { ...target, user: parsed.user }
    : target;
  return { target: resolvedTarget, ownerIdentity: authority.ssh_identity };
}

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
    description: "Verify existing authorized OpenSSH identities on Windows or macOS with strict host verification; under active Global Full Trust, omitting identity_file automatically reuses the persisted Owner SSH identity when the target matches ssh_target. On macOS only, owner-confirmed native setup can enroll a key. Requires Full Trust for native Terminal commands. Never pass passwords to the tool or chat. Use the returned target and optional identity_file with computer_shell.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: targetSchema,
  }, async ({ project_id, identity_file, ...target }, context) => {
    const project = await getApprovedProject(project_id);
    if (!centralTrust.isFull(project) || centralTrust.state().grant?.scope.terminal !== "native_commands")
      throw Error("TRUST_NATIVE_TERMINAL_REQUIRED");
    const trustSignal = currentTrustSignal();
    const signal = trustSignal ? AbortSignal.any([trustSignal, context.mcpReq.signal]) : context.mcpReq.signal;
    const resolved = resolveVpsConnectTargetAndOwnerIdentity(target, identity_file);
    try {
      const payload = await connectVps(resolved.target, signal, identity_file, resolved.ownerIdentity);
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error && /^VPS_SSH_[A-Z_]+$/.test(error.message)
        ? error.message
        : "VPS_SSH_LOCAL_SETUP_FAILED";
      const payload = { ok: false, error: { code, ...classifyErrorSource(code, { domain: "vps" }) } };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
    }
  });
  const statusTargetSchema = z.strictObject({
      project_id: z.string().min(1).max(100).optional(),
      host: z.string().max(253).refine((value) => isIP(value) !== 0 || hostname.test(value)).optional(),
      user: z.string().regex(/^[a-z_][a-z0-9_.-]{0,63}$/i).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      identity_file: z.string().max(4096).refine((value) => isAbsolute(value) && !value.includes("\0")).optional(),
  });
  server.registerTool("vps_coordinator_status", {
    title:"Read production Coordinator deployment status",
    description:"Read status using a fixed, owner-installed remote helper. Reuses unified Single-Owner Global Full Trust + persisted SSH authority when target/project_id are omitted, or verifies explicit project Full Trust when provided. No enrollment, arbitrary commands, or deployment.",
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
    inputSchema:statusTargetSchema,
  },async({project_id,host,identity_file,...target},context)=>{
    let resolvedTarget: { host: string; user?: string | undefined; port?: number | undefined };
    let resolvedIdentity = identity_file;
    let ownerIdentity: string | undefined;
    if (project_id && host) {
      const project=await getApprovedProject(project_id);
      if(!centralTrust.isFull(project)||centralTrust.state().grant?.scope.terminal!=="native_commands")throw Error("TRUST_NATIVE_TERMINAL_REQUIRED");
      const resolved = resolveVpsConnectTargetAndOwnerIdentity({ host, ...target }, identity_file);
      resolvedTarget = resolved.target;
      ownerIdentity = resolved.ownerIdentity;
    } else {
      const authority = resolveOwnerAuthority();
      const parsed = parseSshTarget(authority.ssh_target);
      resolvedTarget = {
        host: host ?? parsed.host,
        user: target.user ?? parsed.user,
        ...(target.port !== undefined ? { port: target.port } : {}),
      };
      resolvedIdentity = identity_file ?? authority.ssh_identity;
    }
    const trustSignal=currentTrustSignal();
    const signal=trustSignal?AbortSignal.any([trustSignal,context.mcpReq.signal]):context.mcpReq.signal;
    try{
      const payload=await coordinatorStatus(resolvedTarget,signal,resolvedIdentity,ownerIdentity);
      return {content:[{type:"text",text:JSON.stringify(payload)}],structuredContent:payload};
    }catch(error){
      signal.throwIfAborted();
      const code=error instanceof Error&&/^(VPS_SSH|OWNER|TRUST)_[A-Z_]+$/.test(error.message)?error.message:"VPS_SSH_STATUS_UNAVAILABLE";
      const payload={ok:false,error:{code,...classifyErrorSource(code,{domain:"vps"})}};
      return {content:[{type:"text",text:JSON.stringify(payload)}],structuredContent:payload,isError:true};
    }
  });

}
