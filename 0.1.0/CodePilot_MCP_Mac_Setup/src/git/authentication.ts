/** No credential values or raw Git output may cross the MCP boundary. */
export function approvedSystemCredentialHelpers(raw:string,platform:NodeJS.Platform):string[]{
  const allowed=platform==="win32"?new Set(["manager","manager-core","wincred"]):platform==="darwin"?new Set(["osxkeychain","manager","manager-core"]):new Set<string>();
  let helpers:string[]=[];
  for(const line of raw.replace(/\r\n/g,"\n").replace(/\n$/,"").split("\n")){
    if(line===""){helpers=[];continue;}
    // Never execute a system-configured shell fragment, custom path or arguments.
    if(!allowed.has(line))return [];
    if(!helpers.includes(line))helpers.push(line);
  }
  return helpers;
}

export function classifyGitFailure(stderr:string,stdout:string,spawnCode?:string):string{
  if(spawnCode==="ENOENT")return "GIT_NOT_AVAILABLE";
  if(spawnCode==="ETIMEDOUT")return "GIT_NETWORK_TIMEOUT";
  if(spawnCode==="ENOBUFS")return "GIT_DIFF_TOO_LARGE";
  if(spawnCode)return "GIT_COMMAND_FAILED";
  const detail=stderr+"\n"+stdout;
  if(/could not read (username|password)|terminal prompts disabled|authentication failed|invalid username or password|invalid username or token|permission denied \(publickey\)|credential.*(?:unavailable|not found)|HTTP 401/i.test(detail))return "GIT_AUTHENTICATION_REQUIRED";
  if(/non-fast-forward|fetch first|stale info/i.test(detail))return "GIT_NON_FAST_FORWARD";
  if(/GH00[67]|GH013|protected branch|repository rule violations/i.test(detail))return "GIT_REMOTE_POLICY_REJECTED";
  if(/403|write access to repository not granted|permission to .* denied|repository not found|access denied/i.test(detail))return "GIT_REMOTE_ACCESS_DENIED";
  if(/could not resolve host|failed to connect|connection (?:reset|refused|timed out)|network is unreachable|SSL certificate|TLS|RPC failed/i.test(detail))return "GIT_NETWORK_FAILED";
  if(/(?:^|[\\/])PUSH-DISABLED(?:['"\s]|$)/im.test(detail)&&/could not read from remote repository|does not appear to be a git repository|does not exist|not a git repository/i.test(detail))return "GIT_REMOTE_PUSH_DISABLED";
  if(/does not appear to be a git repository|could not read from remote repository|not a git repository/i.test(detail))return "GIT_REMOTE_DESTINATION_UNAVAILABLE";
  if(/timed out|timeout/i.test(detail))return "GIT_NETWORK_TIMEOUT";
  return "GIT_WRITE_FAILED_REVIEW_STATE";
}
export function gitRecoveryMessage(code:string):string|undefined{
  switch(code){
    case "GIT_AUTHENTICATION_REQUIRED":return "Existing non-interactive Git credentials unavailable. Sign in through the OS-approved Git Credential Manager or Keychain, then create a new preview. Never paste credentials into chat.";
    case "GIT_CREDENTIAL_CONFIG_UNAVAILABLE":return "Git credential configuration could not be inspected safely. Review local Git configuration before creating a new preview.";
    case "GIT_NON_FAST_FORWARD":return "Remote branch differs. Inspect and integrate changes without force-push, then create a new preview.";
    case "GIT_REMOTE_POLICY_REJECTED":return "Remote branch policy rejected the operation. Use the repository's approved review process.";
    case "GIT_REMOTE_PUSH_DISABLED":return "The configured push destination is disabled. Preserve the current restriction and use the repository owner-approved release process.";
    case "GIT_REMOTE_DESTINATION_UNAVAILABLE":return "The configured remote destination is unavailable or is not a Git repository. Review the destination with the repository owner before retrying.";
    case "GIT_REMOTE_ACCESS_DENIED":return "GitHub did not grant the requested repository access. Verify the existing account and repository write permission.";
    case "GIT_NETWORK_FAILED":case "GIT_NETWORK_TIMEOUT":return "Network or TLS failure. Check connectivity and remote status before creating a new preview.";
    case "GIT_WORKER_OUTPUT_INVALID":return "Git worker response was invalid. Verify local and remote state before retrying.";
    default:return undefined;
  }
}

/** Identify the component reporting a failure without exposing Git output. */
export function gitErrorSource(code:string):"codepilot"|"git"|"remote"|"network"|"unknown" {
  if (["GIT_WRITE_FAILED_REVIEW_STATE","GIT_OPERATION_FAILED","GIT_WORKER_OUTPUT_INVALID"].includes(code)) return "unknown";
  if (/^GIT_(REMOTE_|AUTHENTICATION_REQUIRED|NON_FAST_FORWARD)/.test(code)) return "remote";
  if (/^GIT_NETWORK_/.test(code)) return "network";
  if (/^(TRUST_|PROJECT_|GIT_(PROPOSAL_|STATE_|REPOSITORY_|CURRENT_BRANCH_|COMMIT_MESSAGE_POLICY_|OPERATION_BUSY|FILTERS_REQUIRE_|GLOBAL_))/.test(code)) return "codepilot";
  return "git";
}
