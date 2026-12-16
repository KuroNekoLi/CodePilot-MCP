import { createHash } from "node:crypto";
import { digest } from "./schedule-policy.js";
import { P41_PROVIDER } from "./staging-scope.js";

export type CodexAccountScope = {readonly kind:"personal"} | {readonly kind:"workspace";readonly name:string};

export const CODEX_WINDOWS_SCHEMA_SHA="1d44d4274ea35e1f866c4b0e3db64678fab108914c276353bdc3b1b0de286459";
export const CODEX_WINDOWS_EXECUTABLE_SHA="83f5c2dd2ac2902e0d96ba5d8ccdd27d513f57df4a9ab73e06a5a518028e9a2f";

export interface CodexOwnerBinding {
  readonly schema:"workspace-route-v2";
  readonly profileSha256:string;
  readonly scope:CodexAccountScope;
}

export type CodexUsageSample = {
  readonly account:unknown;readonly limits:unknown;readonly observedAtMs:number;readonly profileSha256?:string;
};

export const codexObject=(value:unknown):Record<string,unknown> =>
  value&&typeof value==="object"&&!Array.isArray(value) ? value as Record<string,unknown> : {};

export const codexAccountFingerprint=(email:string,userId:string,workspaceName:string|null)=>
  createHash("sha256").update(JSON.stringify([email.trim().toLowerCase(),userId,workspaceName])).digest("hex");

export const codexUsageAccountFingerprint=(accountId:string)=>createHash("sha256").update(accountId).digest("hex");

export function codexProfileFingerprint(instanceId:string,executableSha256:string,home:string) {
  return createHash("sha256").update(JSON.stringify([P41_PROVIDER,instanceId,executableSha256,home,CODEX_WINDOWS_SCHEMA_SHA])).digest("hex");
}

export function validCodexScope(scope:CodexAccountScope) {
  return scope.kind==="personal" || (scope.kind==="workspace"&&typeof scope.name==="string"&&
    scope.name.trim().length>0&&scope.name.length<=512);
}

export function codexPlan(plan:unknown) {
  if(plan==="plus")return "plus";
  if(plan==="pro"||plan==="prolite"||plan==="promax")return "pro";
}

function officialOrigin(value:unknown) {
  return typeof value==="string" && /^https:\/\/chatgpt\.com(?:\/backend-api)?\/?$/.test(value);
}

/** Mint a proposal for an explicitly selected scope. The caller must pin these hashes in the grant. */
export function readCodexOwner(sample:CodexUsageSample,binding?:CodexOwnerBinding) {
  const envelope=codexObject(sample.account),account=codexObject(envelope.account),payload=codexObject(sample.limits);
  const {email,workspaceName}=account;
  if(account.type!=="chatgpt"||typeof email!=="string"||!email.trim()||
    (workspaceName!=null&&(typeof workspaceName!=="string"||!workspaceName.trim()))||
    typeof payload.accountId!=="string"||!payload.accountId.trim()) throw Error("BBC_CODEX_ACCOUNT_MISMATCH");
  const usageAccountSha256=codexUsageAccountFingerprint(payload.accountId);
  const plan=codexPlan(account.planType);
  if(!binding) {
    if(typeof envelope.userId!=="string"||!envelope.userId.trim()||envelope.workspaceRouting!=null)
      throw Error("BBC_CODEX_ACCOUNT_MISMATCH");
    return {accountSha256:codexAccountFingerprint(email,envelope.userId,workspaceName??null),usageAccountSha256,plan};
  }
  if(binding.schema!=="workspace-route-v2"||!digest(binding.profileSha256)||!validCodexScope(binding.scope)||
    binding.profileSha256!==sample.profileSha256||envelope.userId!=null||envelope.requiresOpenaiAuth!==true)
    throw Error("BBC_CODEX_ACCOUNT_MISMATCH");
  const routing=codexObject(envelope.workspaceRouting);
  if(!officialOrigin(routing.backendOrigin)||routing.chatgptAccountId!==payload.accountId||
    !["NO_CONSTRAINT","us","us_cr"].includes(String(routing.accountRoutingOverride)))
    throw Error("BBC_CODEX_ACCOUNT_MISMATCH");
  const {scope}=binding;
  if(scope.kind==="personal" ? workspaceName!=null||!plan||routing.accountRoutingOverride!=="NO_CONSTRAINT"
    : workspaceName!==scope.name) throw Error("BBC_CODEX_SCOPE_UNVERIFIED");
  const accountSha256=createHash("sha256").update(JSON.stringify([binding.schema,binding.profileSha256,
    email.trim().toLowerCase(),scope.kind,workspaceName??null,routing.accountRoutingOverride])).digest("hex");
  return {accountSha256,usageAccountSha256,plan};
}
