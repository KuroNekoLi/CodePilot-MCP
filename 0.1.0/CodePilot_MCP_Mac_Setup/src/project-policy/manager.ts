import { resolvePreference } from "../policy-common/resolve.js";
import { governancePolicy } from "../git/governance.js";
import { validateCommitSubject } from "../git/commit-policy.js";
import { projectIdSchema } from "../security-policy/schema.js";
import { developmentCheck,type DevelopmentCheck,type ProjectPolicyState,type ProjectPolicyChange } from "./schema.js";
import { ProjectPolicyRepository } from "./repository.js";

export function resolveDevelopmentChecks(state:ProjectPolicyState,projectId:string){
  projectIdSchema.parse(projectId);
  const override=Object.hasOwn(state.projects,projectId)?state.projects[projectId]:undefined;
  const resolve=(check:DevelopmentCheck)=>{
    const mode=override?.[check];
    return resolvePreference(state.global[check],mode);
  };
  return {revision:state.revision,projectId,checks:{lint:resolve("lint"),test:resolve("test"),hookReview:resolve("hookReview")}};
}

/** Supplemental checks are a planning preference, not an execution permit.
 * Existing Git commit validation, hook behavior, CI and configured governance
 * remain unchanged. This module never invokes arbitrary project commands.
 */
export class ProjectPolicyManager {
  constructor(private readonly repository=new ProjectPolicyRepository(),private readonly readGovernance=governancePolicy){}
  status(){return this.repository.read();}
  developmentChecksFor(projectId:string){return resolveDevelopmentChecks(this.status(),projectId);}
  update(expectedRevision:number,change:ProjectPolicyChange){return this.repository.update(expectedRevision,change);}
  audit(limit?:number){return this.repository.audit(limit);}
  async governanceSummary(projectId:string,canonicalRoot:string){
    projectIdSchema.parse(projectId);
    const policy=await this.readGovernance(projectId,canonicalRoot);
    return {projectId,architectureGovernance:policy?"configured" as const:"not-configured" as const,commitSubjectPolicy:"conventional-zh-TW" as const};
  }
  validateCommitMessage(message:string){validateCommitSubject(message);}
  plannedAdditionalChecks(projectId:string):DevelopmentCheck[]{
    const {checks}=this.developmentChecksFor(projectId);
    return developmentCheck.options.filter(check=>checks[check].enabled);
  }
}
