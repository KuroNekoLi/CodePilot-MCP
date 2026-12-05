import { centralTrust } from "../trust/manager.js";
import { getProjectMetadata } from "../workspace/registry.js";
import { randomUUID } from "node:crypto";
type Pending = {
  summary: unknown;
  project: string;
  execute: () => Promise<unknown>;
  expires: number;
  revision: number;
};
export class GitApprovalQueue {
  private pending = new Map<string, Pending>();
  request(project: string, summary: unknown, execute: () => Promise<unknown>) {
    for (const [id, p] of this.pending)
      if (p.expires < Date.now()) this.pending.delete(id);
    if (this.pending.size >= 100) throw new Error("GIT_APPROVAL_QUEUE_FULL");
    const id = randomUUID();
    this.pending.set(id, {
      summary,
      project,
      execute,
      expires: Date.now() + 600000,
      revision: centralTrust.assertRunning().revision,
    });
    return {
      ok: true,
      status: "pending_approval",
      data: {
        project_id: project,
        approval_request_id: id,
        summary,
        expires_in_seconds: 600,
      },
      message:
        "Review the Git approval App and choose Allow or Deny. Nothing has changed.",
    };
  }
  async requestWithPolicy(
    project: string | null,
    summary: unknown,
    execute: () => Promise<unknown>,
    record: (project: string | null, event: string, data: unknown) => Promise<void>,
  ) {
    const grantId = project === null
      ? centralTrust.requireGlobalFullTrust().grant_id
      : centralTrust.decision({
          project: await getProjectMetadata(project),
          domain: "git",
          operation: "git_write",
          effect: "write",
        }).grant_id;
    if (grantId) {
      const data = await execute();
      await record(project, "git_full_trust_applied", {
        grant_id: grantId,
      });
      return {
        ok: true,
        status: "applied",
        approval_mode: "full_trust",
        ui: { required: false },
        data,
      };
    }
    if (project === null) throw Error("TRUST_GLOBAL_FULL_TRUST_REQUIRED");
    return this.request(project, summary, execute);
  }
  show(project: string, id: string) {
    const p = this.pending.get(id);
    if (!p || p.project !== project)
      throw new Error("GIT_APPROVAL_NOT_PENDING");
    if (p.expires <= Date.now()) throw new Error("GIT_APPROVAL_EXPIRED");
    return {
      ok: true,
      status: "pending_approval",
      data: {
        project_id: project,
        approval_request_id: id,
        summary: p.summary,
        expires_in_seconds: Math.floor((p.expires - Date.now()) / 1000),
      },
    };
  }
  async decide(
    id: string,
    decision: "approve" | "deny",
    record: (project: string, event: string, data: unknown) => Promise<void>,
  ) {
    const p = this.pending.get(id);
    if (!p) throw new Error("GIT_APPROVAL_NOT_PENDING");
    this.pending.delete(id);
    if (p.revision !== centralTrust.assertRunning().revision)
      throw new Error("TRUST_AUTHORIZATION_CHANGED");
    if (p.expires < Date.now()) throw new Error("GIT_APPROVAL_EXPIRED");
    await record(p.project, "git_approval_decision", {
      approval_request_id: id,
      decision,
    });
    if (decision === "deny") return { ok: true, status: "denied" };
    try {
      const data = await p.execute();
      await record(p.project, "git_operation_succeeded", {
        approval_request_id: id,
        data,
      });
      return { ok: true, status: "applied", data };
    } catch (e) {
      const code =
        e instanceof Error && /^GIT_[A-Z_]+$/.test(e.message)
          ? e.message
          : "GIT_OPERATION_FAILED";
      await record(p.project, "git_operation_failed", {
        approval_request_id: id,
        code,
      });
      throw new Error(code);
    }
  }
}
