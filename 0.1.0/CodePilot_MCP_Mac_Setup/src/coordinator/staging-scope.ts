import { commandDigest, type AutomaticScope } from "./schedule-policy.js";

export const P41_ENVIRONMENT="staging-local";
export const P41_PROVIDER="codex-chatgpt-staging";
export const P41_COORDINATOR_PORT=18741;
export const P41_BASE="b635186a3c8e07b2a1d96fdd0854f75dab7e5dd5";

export function p41Scope(instanceId:string):AutomaticScope {
  if(!/^p41-local-[0-9a-f]{12}$/.test(instanceId)) throw Error("STAGING_SCOPE_INVALID");
  return {environment:P41_ENVIRONMENT,workflowId:"bbc-pipeline-v1",
    target:{project:instanceId,database:"coordinator-local",bucket:instanceId+"-private",ownerUid:instanceId+"-owner"}};
}

export function isP41Scope(scope:AutomaticScope,epoch:string):boolean {
  return /^p41-local-[0-9a-f]{12}$/.test(epoch)&&commandDigest(scope)===commandDigest(p41Scope(epoch));
}
