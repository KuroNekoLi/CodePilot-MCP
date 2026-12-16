import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import { commandDigest, type Budget, type SourceEvidence } from "./schedule-policy.js";
import { normalizeWorkflowDefinition } from "./store.js";
import type { ProviderUsageWindows } from "./codex-usage-policy.js";

export const BBC_SKILL_STAGES = ["DISCOVERY","DOWNLOAD","CLASSIFICATION","TRANSCRIPTION","SUBTITLE_GENERATION",
  "SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION"] as const;
export type BbcSkillStage = typeof BBC_SKILL_STAGES[number];
export const BBC_SKILL_CAPABILITY = "bbc.skill.execute";
export const BBC_SKILL_CONTRACT = Object.freeze({
  version: "bbc-elp-autonomous-skill-1",
  workflowDigest: commandDigest(normalizeWorkflowDefinition(BBC_COORDINATOR_WORKFLOW)),
  workflowVersion: BBC_COORDINATOR_WORKFLOW.version,
  skillVersion: "1.0",
  kitVersion: "1.2",
  qualityVersion: 3,
  terminalStage: "NATIVE_VALIDATION",
  workflowSha256: "60c6dfc5778c57d5d6238a164fd080952d2a1252ae1d78a3c7847cf107d0c101",
  workflowDriverSha256: "6aafb75d4fb2fdd1c28153a3e0c65ff22b7a30e5fd4138ea9cc9ddaff68ad1e6",
  kitProvenanceSha256: "5568c6fa36706276f900effa7317246a20bd14acd32b3dc30d9db9c1e19ff0df",
  kitManifestSha256: "252fdb2952824366ac4de10c54fba8172e8f8ed62dae1ae7385eea98a5ea060b",
});
export const BBC_SKILL_DIGEST = commandDigest(BBC_SKILL_CONTRACT);

export async function verifyBbcSkillFiles(): Promise<void> {
  const root = new URL("../../skills/learning-content/",import.meta.url);
  for (const [path,digest] of [
    ["WORKFLOW.md",BBC_SKILL_CONTRACT.workflowSha256],
    ["workflow.py",BBC_SKILL_CONTRACT.workflowDriverSha256],
    ["PROVENANCE.json",BBC_SKILL_CONTRACT.kitProvenanceSha256],
    ["chatgpt-learning-kit/BUILD-MANIFEST.json",BBC_SKILL_CONTRACT.kitManifestSha256],
  ] as const) {
    if (createHash("sha256").update(await readFile(new URL(path,root))).digest("hex")!==digest) throw Error("BBC_SKILL_DIGEST_MISMATCH");
  }
}

export type VerifiedBbcSource = SourceEvidence & { readonly title: string; readonly evidenceSha256: string };
export type SkillBudget = {
  readonly id:string;
  readonly capability:"SYNTHETIC"|"CHATGPT_CODEPILOT"|"MCP_TOOLS"|"INTERACTIVE";
  readonly daily:Budget;
  readonly windows?: readonly { readonly id:string;readonly stopRemaining:number }[];
};
export type StageArtifact = { readonly type:string; readonly bytes:Buffer; readonly dependency:string };
export type StageReceipt = { readonly type:string; readonly dependency:string; readonly validator:string; readonly payload:Record<string,unknown> };
export type SkillOutput = {
  readonly checkpoint?:Record<string,unknown>;
  readonly artifacts?:readonly StageArtifact[];
  readonly receipts?:readonly StageReceipt[];
  readonly providerUsage?:Readonly<Record<string,unknown>>;
};
export type SkillExecutionIntent = {
  readonly id:string;
  readonly jobId:string;
  readonly runId:string;
  readonly stage:BbcSkillStage;
  readonly fence:number;
  readonly inputDigest:string;
  readonly skillDigest:string;
  readonly deadlineMs:number;
  readonly leaseUntilMs?:number;
  readonly qualificationStart?:boolean;
  readonly providerId:string|null;
};
export interface SkillExecutionInput {
  readonly intent:SkillExecutionIntent;
  readonly source:VerifiedBbcSource;
  readonly checkpoint:Record<string,unknown>;
  readonly transcriptPath?:"PUBLISHER"|"ASR";
  readonly learningPlan?: {readonly jobId:string;readonly requests:readonly unknown[]};
  readArtifact(sha256:string):Promise<Buffer>;
}
export interface SkillProviderAdapter {
  readonly id:string;
  readonly capability:SkillBudget["capability"];
  readonly qualification?:{
    readonly instanceId:string; readonly reference:string; readonly contract:object;
    readonly daily:Budget; readonly maximum:Budget; readonly kind:"qualification-double"|"official-account-only"|"official-cli";
  };
  admit?(initial?:boolean):Promise<ProviderUsageWindows&{readonly observedAtMs:number}>;
  execute(input:SkillExecutionInput,onUsage?:(observedTokens:number)=>void,beforeDispatch?:()=>void):Promise<SkillOutput>;
}
