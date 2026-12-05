import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  currentTrustIdentity,
  sameIdentity,
  type TrustIdentity,
} from "./identity.js";
import { consumeOwnerProof, type OwnerProof } from "./owner.js";
import {
  fullTrustScope,
  type FullTrustScope,
  type FullTrustScopeInput,
  type TrustRequest,
  type WorkspacePermission,
} from "./schema.js";
import {
  readTrustState,
  updateTrustState,
  workspacePermission,
  setWorkspacePermission,
  appendTrustAudit,
  queryTrustAudit,
  type TrustState,
} from "./store.js";
export type TrustLease = {
  revision: number;
  signal: AbortSignal;
  assert: () => void;
};
const context = new AsyncLocalStorage<TrustLease>();
export function currentTrustSignal() {
  return context.getStore()?.signal;
}
export class CentralTrustManager {
  constructor(
    private readonly identity: () => TrustIdentity = currentTrustIdentity,
  ) {}
  state() {
    return readTrustState();
  }
  private identityChecked(state = this.state()) {
    if (!sameIdentity(state.identity, this.identity()))
      throw Error("TRUST_DEVICE_USER_MISMATCH");
    return state;
  }
  assertRunning() {
    const state = this.identityChecked();
    if (state.emergency_stopped) throw Error("TRUST_EMERGENCY_STOPPED");
    return state;
  }
  private scopedProject(state: TrustState, project: WorkspacePermission) {
    return (
      state.grant?.scope.global === true || (state.grant?.scope.projects.some(
        (p) =>
          p.project_id === project.project_id &&
          p.canonical_root === project.canonical_root &&
          p.approval_id === project.approval_id,
      ) ?? false)
    );
  }
  effectiveWorkspace(legacy: WorkspacePermission): WorkspacePermission {
    const state = this.assertRunning();
    // Highest authority FIRST. A legacy read-only/trusted=false flag must not
    // veto a locally approved Full Trust scope.
    if (state.mode === "full") {
      if (!state.grant || !this.scopedProject(state, legacy))
        throw Error("TRUST_SCOPE_DENIED");
      return { ...legacy, access_mode: "read_write", trusted_mode: true };
    }
    if(legacy.full_only)throw Error("PROJECT_NOT_APPROVED");
    const value = workspacePermission(legacy);
    return value;
  }
  isFull(project: WorkspacePermission) {
    const state = this.assertRunning();
    if (state.mode !== "full") return false;
    if (!state.grant || !this.scopedProject(state, project))
      throw Error("TRUST_SCOPE_DENIED");
    return true;
  }
  requireGlobalFullTrust() {
    const state = this.assertRunning();
    if (state.mode !== "full" || state.grant?.scope.global !== true)
      throw Error("TRUST_GLOBAL_FULL_TRUST_REQUIRED");
    return { revision: state.revision, grant_id: state.grant.id };
  }
  decision(request: TrustRequest) {
    try {
      return this.evaluateDecision(request);
    } catch (e) {
      const state = this.state();
      appendTrustAudit({
        event: "permission_decision",
        domain: request.domain,
        project_id: request.project.project_id,
        operation: request.operation,
        decision: "deny",
        revision: state.revision,
        detail: {
          code:
            e instanceof Error && /^[A-Z_]+$/.test(e.message)
              ? e.message
              : "TRUST_DENIED",
        },
      });
      throw e;
    }
  }
  private evaluateDecision(request: TrustRequest) {
    const state = this.assertRunning();
    let decision: "allow" | "approval_required";
    if (state.mode === "full") {
      if (!this.scopedProject(state, request.project))
        throw Error("TRUST_SCOPE_DENIED");
      if (!state.grant!.scope.global && request.domain === "oracle") {
        const grant = state.grant?.scope.oracle_connections.find(
          (p) => p.profile_digest === request.oracle?.profile_digest,
        );
        if (!grant) throw Error("TRUST_ORACLE_PROFILE_NOT_GRANTED");
        if (request.oracle?.requires_database && !grant.identity)
          throw Error("TRUST_ORACLE_IDENTITY_UNVERIFIED");
      }
      if(request.domain==="postman"&&!request.account_id)throw Error("TRUST_SERVICE_ACCOUNT_NOT_GRANTED");
      if (
        !state.grant!.scope.global && request.domain === "postman" &&
        (!request.account_id ||
          !state.grant!.scope.postman_accounts.includes(request.account_id))
      )
        throw Error("TRUST_SERVICE_ACCOUNT_NOT_GRANTED");
      if (
        !state.grant!.scope.global && request.adapter &&
        !state.grant!.scope.adapters.some(
          (a) =>
            a.id === request.adapter!.id &&
            a.digest === request.adapter!.digest,
        )
      )
        throw Error("TRUST_ADAPTER_CONNECTION_CHANGED");
      decision = "allow";
    } else {
      if(request.project.full_only)throw Error("PROJECT_NOT_APPROVED");
      const workspace = workspacePermission(request.project);
      if (request.effect === "write" && workspace.access_mode !== "read_write")
        throw Error("PROJECT_READ_ONLY");
      decision =
        request.domain === "oracle" &&
        (request.oracle?.requires_database || request.effect === "write")
          ? "approval_required"
          : request.effect === "observe" ||
              ([
                "workspace",
                "ide",
                "terminal",
                "computer_use",
                "adapter",
              ].includes(request.domain) &&
                workspace.trusted_mode)
            ? "allow"
            : "approval_required";
    }
    appendTrustAudit({
      event: "permission_decision",
      domain: request.domain,
      project_id: request.project.project_id,
      operation: request.operation,
      decision,
      revision: state.revision,
      detail: {
        mode: state.mode,
        ...(request.account_id ? { account_id: request.account_id } : {}),
      },
    });
    return {
      mode: state.mode,
      decision,
      revision: state.revision,
      grant_id: state.mode === "full" ? state.grant?.id : null,
    };
  }
  setRoutineWorkspace(project: WorkspacePermission, enabled: boolean) {
    const state = this.assertRunning();
    if (state.mode === "full") return this.effectiveWorkspace(project);
    if(project.full_only)throw Error("PROJECT_NOT_APPROVED");
    const value = { ...workspacePermission(project), trusted_mode: enabled };
    setWorkspacePermission(value);
    updateTrustState((s) => s, "restricted_workspace_changed");
    return value;
  }
  async enableFull(scopeInput: FullTrustScopeInput, proof: OwnerProof, expectedRevision?: number) {
    consumeOwnerProof(proof);
    const scope = fullTrustScope.parse(scopeInput);
    if(scope.global){if(scope.terminal!=="native_commands"||scope.browser_origins!=="*"||scope.desktop_apps!=="*")throw Error("TRUST_GLOBAL_SCOPE_INVALID");}
    else if(!scope.projects.length)throw Error("TRUST_PROJECT_UNAVAILABLE");
    // The local controller supplies current canonical metadata, never caller-
    // asserted roots/approval IDs from an MCP tool.
    const { getProjectMetadata } = await import("../workspace/registry.js");
    for (const target of scope.projects) {
      const current = await getProjectMetadata(target.project_id);
      if (
        current.canonical_root !== target.canonical_root ||
        current.approval_id !== target.approval_id
      )
        throw Error("TRUST_SCOPE_CHANGED");
      workspacePermission({ ...current, trusted_mode: false });
    }
    return updateTrustState(
      (s) => {
        if (expectedRevision !== undefined && s.revision !== expectedRevision)
          throw Error("TRUST_STATE_CHANGED_DURING_AUTH");
        return {
          ...s,
          identity: this.identity(),
          mode: "full",
          emergency_stopped: false,
          grant: {
            id: randomUUID(),
            scope,
            enabled_at: new Date().toISOString(),
          },
        };
      },
      "full_trust_enabled",
    );
  }
  revoke() {
    return updateTrustState(
      (s) => ({ ...s, mode: "restricted", grant: null }),
      "trust_revoked",
    );
  }
  emergencyStop() {
    return updateTrustState(
      (s) => ({
        ...s,
        mode: "restricted",
        grant: null,
        emergency_stopped: true,
      }),
      "emergency_stop",
    );
  }
  restricted(proof: OwnerProof) {
    consumeOwnerProof(proof);
    return updateTrustState(
      (s) => ({
        ...s,
        identity: this.identity(),
        mode: "restricted",
        grant: null,
        emergency_stopped: false,
      }),
      "restricted_mode_selected",
    );
  }
  query() {
    const state = this.state();
    return {
      mode: state.mode,
      active:
        sameIdentity(state.identity, this.identity()) &&
        !state.emergency_stopped,
      emergency_stopped: state.emergency_stopped,
      revision: state.revision,
      identity_matches: sameIdentity(state.identity, this.identity()),
      grant: state.grant,
      activation: "trusted_local_ui_native_owner_auth_only",
    };
  }
  audit(after = 0, limit = 100) {
    return queryTrustAudit(after, limit);
  }
  async instrument<T>(
    tool: string,
    run: () => Promise<T>,
    project_id?: string,
  ): Promise<T> {
    let state: TrustState;
    try {
      state = this.assertRunning();
    } catch (error) {
      appendTrustAudit({
        event: "tool_denied",
        operation: tool,
        ...(project_id ? { project_id } : {}),
        decision: "deny",
        revision: this.state().revision,
        detail: {
          code:
            error instanceof Error && /^TRUST_[A-Z_]+$/.test(error.message)
              ? error.message
              : "TRUST_DENIED",
        },
      });
      throw error;
    }
    const controller = new AbortController();
    const assert = () => {
      const now = this.assertRunning();
      if (now.revision !== state.revision)
        throw Error("TRUST_AUTHORIZATION_CHANGED");
    };
    const timer = setInterval(() => {
      try {
        assert();
      } catch {
        controller.abort();
      }
    }, 150).unref();
    appendTrustAudit({
      event: "tool_started",
      operation: tool,
      ...(project_id ? { project_id } : {}),
      revision: state.revision,
    });
    try {
      const result = await context.run(
        { revision: state.revision, signal: controller.signal, assert },
        run,
      );
      assert();
      appendTrustAudit({
        event: "tool_finished",
        operation: tool,
        ...(project_id ? { project_id } : {}),
        decision:
          result &&
          typeof result === "object" &&
          "isError" in result &&
          result.isError
            ? "error"
            : "returned",
        revision: state.revision,
      });
      return result;
    } catch (error) {
      appendTrustAudit({
        event: "tool_failed",
        operation: tool,
        ...(project_id ? { project_id } : {}),
        decision: controller.signal.aborted ? "cancelled" : "error",
        revision: state.revision,
        detail: {
          code:
            error instanceof Error && /^[A-Z_]+$/.test(error.message)
              ? error.message
              : "TOOL_FAILED",
        },
      });
      throw error;
    } finally {
      clearInterval(timer);
    }
  }
}
export const centralTrust = new CentralTrustManager();
