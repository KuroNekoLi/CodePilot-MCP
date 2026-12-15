import { createHash } from "node:crypto";
import { z } from "zod";
import type { ContentRef } from "./contract.js";

/** Source identity SSOT shared by Coordinator and Publisher. */
export const CONTENT_WORKFLOWS = ["authentic-content-v1", "original-content-v1"] as const;
export type ContentWorkflow = typeof CONTENT_WORKFLOWS[number];
export function isContentWorkflow(id:string):id is ContentWorkflow {
  return (CONTENT_WORKFLOWS as readonly string[]).includes(id);
}
export const contentSourceKeySchema=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const owner=z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const contentLevelSchema=z.enum(["A1","A2","B1","B2","C1","C2"]);
export const contentDigest=(value:readonly unknown[])=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const scope=z.discriminatedUnion("scope",[
  z.object({scope:z.literal("platform"),ownerId:z.null()}).strict(),
  z.object({scope:z.literal("private"),ownerId:owner}).strict(),
]);
const base={schemaVersion:z.literal(1),sourceId:contentSourceKeySchema,access:scope,revision:contentSourceKeySchema};
const authentic=z.object({...base,productionType:z.literal("authentic"),
  acquisitionType:z.enum(["rss","direct_audio","direct_video"]),externalId:z.string().min(1).max(1024),languageLevel:contentLevelSchema}).strict();
const original=z.object({...base,productionType:z.literal("ai_generated"),
  acquisitionType:z.literal("tts"),topicId:contentSourceKeySchema,languageLevel:contentLevelSchema}).strict();
export const contentIdentitySchema=z.discriminatedUnion("productionType",[authentic,original]);
export type ContentIdentity=z.infer<typeof contentIdentitySchema>;

export function contentIdentity(input:unknown):{identity:ContentIdentity;workflowId:ContentWorkflow;jobKey:string;ref:ContentRef}{
  const identity=contentIdentitySchema.parse(input);
  const workflowId=identity.productionType==="authentic"?"authentic-content-v1":"original-content-v1";
  const entity=identity.productionType==="authentic"?identity.externalId:identity.topicId;
  // Stable formula: preserve the Phase 2 identity namespace exactly.
  const hash=contentDigest([1,identity.productionType,identity.acquisitionType,identity.sourceId,entity,
    identity.languageLevel,identity.access.scope,identity.access.ownerId]);
  const materialId="content_"+hash;
  const releaseId="release_"+contentDigest([materialId,identity.revision]);
  const ref:ContentRef={...identity.access,materialId,releaseId};
  return {identity,workflowId,jobKey:"content:"+contentDigest([materialId,releaseId]),ref};
}
