import { resolvePreference } from "../policy-common/resolve.js";
import { SecurityPolicyRepository } from "./repository.js";
import { projectIdSchema, type PolicyState, type PolicyChange } from "./schema.js";

/** Resolves only opt-in supplemental repository audit scheduling.
 * Never use the result as an authorization or execution validation decision.
 */
export function resolveOptionalAudit(state: PolicyState, projectId: string) {
  projectIdSchema.parse(projectId);
  const override = Object.hasOwn(state.projects, projectId) ? state.projects[projectId] : undefined;
  return {
    revision: state.revision,
    projectId,
    ...resolvePreference(state.global.optionalRepositoryAudit,override),
  };
}

export class SecurityPolicyManager {
  constructor(private readonly repository = new SecurityPolicyRepository()) {}
  status() { return this.repository.read(); }
  optionalAuditFor(projectId: string) { return resolveOptionalAudit(this.status(), projectId); }
  /** For an authenticated local-owner controller, not a remote tool callback. */
  update(expectedRevision: number, change: PolicyChange) { return this.repository.update(expectedRevision, change); }
  audit(limit?: number) { return this.repository.audit(limit); }
}
