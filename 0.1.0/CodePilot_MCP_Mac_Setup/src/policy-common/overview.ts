import { resolveOptionalAudit, SecurityPolicyManager } from "../security-policy/manager.js";
import { resolveDevelopmentChecks, ProjectPolicyManager } from "../project-policy/manager.js";
import { projectIdSchema } from "../security-policy/schema.js";

export type RegisteredProjectSummary = { project_id:string; name:string; access_mode:"read_only"|"read_write" };
/** For the authenticated local owner UI. Registry input must be provided by
 * the local registry, not remote request parameters. Only metadata is returned.
 * Independent revisions are retained; the snapshot is not an execution permit.
 */
export function buildPolicyOverview(projects:readonly RegisteredProjectSummary[],security:Pick<SecurityPolicyManager,"status">,development:Pick<ProjectPolicyManager,"status">){
  const seen=new Set<string>();
  const registered=projects.map(p=>{
    projectIdSchema.parse(p.project_id);
    if(seen.has(p.project_id))throw Error("PROJECT_POLICY_DUPLICATE_PROJECT");
    seen.add(p.project_id);
    if(p.access_mode!=="read_only"&&p.access_mode!=="read_write")throw Error("PROJECT_POLICY_INVALID_ACCESS_MODE");
    return {project_id:p.project_id,name:p.name,access_mode:p.access_mode};
  });
  // Resolve against one snapshot per policy domain, not one database read per row.
  const s=security.status(),d=development.status();
  return {
    security_revision:s.revision,development_revision:d.revision,
    global:{optionalRepositoryAudit:s.global.optionalRepositoryAudit,development:{...d.global}},
    projects:registered.map(p=>({
      ...p,
      optionalRepositoryAudit:resolveOptionalAudit(s,p.project_id),
      development:resolveDevelopmentChecks(d,p.project_id),
    })),
  };
}
