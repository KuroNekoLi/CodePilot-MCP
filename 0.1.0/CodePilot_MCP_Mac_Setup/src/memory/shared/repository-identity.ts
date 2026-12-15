import { createHash } from "node:crypto";

// Pure contract only. The caller must be a trusted provider adapter;
// neither a Git URL nor a client-supplied repository ID is authorization.
export type GitHubLocator = Readonly<{ host: "github.com"; full_name: string }>;
export type ProviderRepository = Readonly<{
  id: string | number; full_name: string; can_read: boolean;
}>;
export type RepositoryIdentity = Readonly<{
  provider: "github"; host: "github.com"; repository_id: string;
  tenant_id: string; repository_key: string; full_name: string;
}>;
const segment = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const tenant = /^[A-Za-z0-9_-]{1,100}$/;
function name(owner: string, repo: string): string {
  const short = repo.replace(/\.git$/i, "");
  if (!segment.test(owner) || !segment.test(short) || short === "." || short === "..")
    throw Error("UNSUPPORTED_REPOSITORY_LOCATOR");
  return (owner + "/" + short).toLowerCase();
}
export function parseGitHubOrigin(origin: string): GitHubLocator {
  // Do not echo raw origins, which may contain credential material.
  if (typeof origin !== "string" || origin.length > 512 || origin !== origin.trim())
    throw Error("UNSUPPORTED_REPOSITORY_LOCATOR");
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+)\/?$/i.exec(origin);
  if (!match?.[1] || !match[2]) throw Error("UNSUPPORTED_REPOSITORY_LOCATOR");
  return Object.freeze({ host:"github.com", full_name:name(match[1],match[2]) });
}
function providerName(fullName: string): string {
  const parts = fullName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !segment.test(parts[0]) || !segment.test(parts[1]))
    throw Error("INVALID_PROVIDER_REPOSITORY");
  return fullName.toLowerCase();
}
export function resolveRepositoryIdentity(
  tenantId: string, locator: GitHubLocator, result: ProviderRepository
): RepositoryIdentity {
  if (!tenant.test(tenantId)) throw Error("INVALID_MEMORY_TENANT");
  if (locator.host !== "github.com" || providerName(result.full_name) !== locator.full_name || result.can_read !== true)
    throw Error("REPOSITORY_IDENTITY_UNVERIFIED");
  if (typeof result.id === "number" && !Number.isSafeInteger(result.id))
    throw Error("INVALID_PROVIDER_REPOSITORY_ID");
  const id = String(result.id);
  if (!/^[1-9][0-9]{0,19}$/.test(id)) throw Error("INVALID_PROVIDER_REPOSITORY_ID");
  // Separate service tenancy from repository identity; a matching public
  // repository does not grant access to another tenant's private memory.
  const key = createHash("sha256").update(JSON.stringify(["memory-v3","github","github.com",tenantId,id])).digest("hex");
  return Object.freeze({provider:"github",host:"github.com",repository_id:id,tenant_id:tenantId,repository_key:"repo_"+key,full_name:locator.full_name});
}
export type WorkspaceIdentity = Readonly<{
  device_id: string; project_id: string; approval_id: string;
  locator: GitHubLocator;
}>;
export type RepositoryBinding = Readonly<{
  workspace: WorkspaceIdentity; repository: RepositoryIdentity;
}>;
export function bindWorkspace(workspace: WorkspaceIdentity, repository: RepositoryIdentity): RepositoryBinding {
  if (![workspace.device_id,workspace.project_id,workspace.approval_id].every(v=>tenant.test(v)))
    throw Error("INVALID_WORKSPACE_IDENTITY");
  if (workspace.locator.host!==repository.host || workspace.locator.full_name!==repository.full_name)
    throw Error("REPOSITORY_BINDING_LOCATOR_MISMATCH");
  return Object.freeze({workspace:Object.freeze({...workspace,locator:Object.freeze({...workspace.locator})}),repository});
}
// This detects stale local bindings; it is NOT a permission grant. The
// service must independently reauthorize current repository and device access.
export function assertBindingCurrent(binding: RepositoryBinding, current: WorkspaceIdentity, verified: RepositoryIdentity): void {
  const old=binding.workspace;
  if (old.device_id!==current.device_id || old.project_id!==current.project_id ||
      old.approval_id!==current.approval_id || old.locator.host!==current.locator.host ||
      old.locator.full_name!==current.locator.full_name ||
      binding.repository.repository_key!==verified.repository_key ||
      binding.repository.tenant_id!==verified.tenant_id ||
      verified.full_name!==current.locator.full_name)
    throw Error("REPOSITORY_BINDING_CHANGED");
}
