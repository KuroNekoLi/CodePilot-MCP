import { resolveRepositoryIdentity, type GitHubLocator, type RepositoryIdentity } from "./repository-identity.js";

export type ProviderVerification = Readonly<{
  repository: RepositoryIdentity;
  account_id: string;
  repository_owner_id: string;
}>;
export type RepositoryVerifier = (tenantId: string, locator: GitHubLocator) => Promise<ProviderVerification>;
type Fetch = typeof fetch;
function providerId(value: unknown): string {
  if ((typeof value !== "string" && typeof value !== "number") ||
      (typeof value === "number" && !Number.isSafeInteger(value)) ||
      !/^[1-9][0-9]{0,19}$/.test(String(value))) throw Error("MEMORY_PROVIDER_INVALID_RESPONSE");
  return String(value);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("MEMORY_PROVIDER_INVALID_RESPONSE");
  return value as Record<string, unknown>;
}
const maxBytes = 128 * 1024;
async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw Error("MEMORY_PROVIDER_INVALID_RESPONSE");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size=0;
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.byteLength;
      if(size>maxBytes) throw Error("MEMORY_PROVIDER_INVALID_RESPONSE");
      chunks.push(value);
    }
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } finally {
    // Cancellation is best-effort; do not retain response bodies.
    void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
// Only trusted host-side composition supplies a credential accessor. Never
// expose it through an MCP argument, a repository URL, or an enrollment record.
// No redirects, no provider-supplied URL traversal, no raw provider errors.
export function createGitHubVerifier(options: {
  credential: () => Promise<string>;
  transport?: Fetch;
}): RepositoryVerifier {
  const transport=options.transport??fetch;
  return async (tenantId,locator)=>{
    if(locator.host!=="github.com" ||
       !/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9][a-z0-9_.-]{0,99}$/.test(locator.full_name))
      throw Error("MEMORY_PROVIDER_INVALID_LOCATOR");
    let authValue:string;
    try {authValue=await options.credential();} catch {throw Error("MEMORY_PROVIDER_AUTH_REQUIRED");}
    if(typeof authValue!=="string"||!authValue.length||authValue.length>4096||/\s/.test(authValue))
      throw Error("MEMORY_PROVIDER_AUTH_REQUIRED");
    const request=async(path:string)=>{
      let response:Response;
      try {
        response=await transport("https://api.github.com"+path,{
          method:"GET",redirect:"error",cache:"no-store",
          signal:AbortSignal.timeout(10_000),
          headers:{Authorization:"Bearer "+authValue,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"},
        });
      } catch {throw Error("MEMORY_PROVIDER_UNAVAILABLE");}
      if(!response.ok){
        void response.body?.cancel().catch(()=>{});
        if(response.status===401)throw Error("MEMORY_PROVIDER_AUTH_REQUIRED");
        if(response.status===403||response.status===404)throw Error("MEMORY_PROVIDER_ACCESS_DENIED");
        throw Error("MEMORY_PROVIDER_UNAVAILABLE");
      }
      try{return await boundedJson(response);}catch{throw Error("MEMORY_PROVIDER_INVALID_RESPONSE");}
    };
    const user=await request("/user");
    const repo=await request("/repos/"+locator.full_name);
    const owner=object(repo.owner),permissions=object(repo.permissions);
    if(typeof repo.full_name!=="string"||permissions.pull!==true)throw Error("MEMORY_PROVIDER_ACCESS_DENIED");
    const repository=resolveRepositoryIdentity(tenantId,locator,{id:providerId(repo.id),full_name:repo.full_name,can_read:true});
    return Object.freeze({repository,account_id:providerId(user.id),repository_owner_id:providerId(owner.id)});
  };
}
