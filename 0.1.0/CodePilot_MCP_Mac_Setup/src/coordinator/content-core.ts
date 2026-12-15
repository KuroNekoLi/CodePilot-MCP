import { z } from "zod";
import { contentIdentity, contentSourceKeySchema as key, contentLevelSchema as level, contentDigest as digest, type ContentIdentity, type ContentWorkflow } from "../publisher/content-identity.js";
import type { WorkflowDefinition, StageDefinition } from "./store.js";
export {CONTENT_WORKFLOWS,isContentWorkflow,contentIdentitySchema,contentIdentity} from "../publisher/content-identity.js";
export type {ContentIdentity,ContentWorkflow} from "../publisher/content-identity.js";

/** Registration is explicit; no automatic publication. */
export const sourceSchema=z.object({
  sourceId:key, adapter:z.enum(["youtube","rss","direct_audio","direct_video","tts"]),
  enabled:z.boolean(), targetLevels:z.array(level).min(1).max(6),
  discovery:z.enum(["today","rolling","evergreen"]), retentionDays:z.number().int().min(1).max(30),
  dailyQuota:z.number().int().min(1).max(100),
  // Configuration is not a rights receipt. Public publishing remains fail closed.
  rightsPolicy:z.enum(["review_required","private_only"]),
}).strict();
export type SourceConfig=z.infer<typeof sourceSchema>;
export function validateSourceRegistry(raw:unknown): Map<string,SourceConfig> {
  const rows=z.array(sourceSchema).max(500).parse(raw), result=new Map<string,SourceConfig>();
  for(const row of rows){
    if(result.has(row.sourceId)||new Set(row.targetLevels).size!==row.targetLevels.length)throw Error("CONTENT_SOURCE_DUPLICATE");
    result.set(row.sourceId,row);
  }
  return result;
}
export function assertSourceAdmission(registry:ReadonlyMap<string,SourceConfig>, identity:ContentIdentity):void {
  const source=registry.get(identity.sourceId);
  if(!source?.enabled||source.adapter!==identity.acquisitionType||!source.targetLevels.includes(identity.languageLevel))
    throw Error("CONTENT_SOURCE_NOT_ADMITTED");
  if(source.rightsPolicy==="private_only"&&identity.access.scope!=="private")throw Error("CONTENT_SOURCE_SCOPE_FORBIDDEN");
}
const stage=(id:string, capability:string, artifacts:string[]=[], receipts:string[]=[]):StageDefinition=>({
  id,required_capabilities:["artifact.read","artifact.write",capability],completion_artifacts:artifacts,completion_receipts:receipts,
});
export function contentWorkflowDefinition(id:ContentWorkflow):WorkflowDefinition {
  const stages=id==="authentic-content-v1"?[
    stage("DISCOVERY","content.discover",["source_metadata"]),
    stage("SOURCE_VALIDATION","content.rights.review",[],["source_review"]),
    stage("MEDIA_ACQUISITION","content.media.acquire",["media"],["media_validation"]),
    stage("TRANSCRIPT_ACQUISITION","content.transcript.acquire",["transcript"],["transcript_review"]),
  ]:[
    stage("TOPIC_DISCOVERY","content.discover",["source_metadata"]),
    stage("FACT_VERIFICATION","content.fact.review",["fact_sources"],["fact_review"]),
    stage("SCRIPT_GENERATION","content.script.generate",["script"],["script_review"]),
    stage("AUDIO_GENERATION","content.audio.generate",["media"],["media_validation","generation_usage"]),
  ];
  return {workflow_id:id,version:"1.0.0",stages:[...stages,
    stage("ALIGNMENT","content.align",["aligned_transcript"],["alignment_review"]),
    stage("SUBTITLE_GENERATION","content.subtitle.generate",["bilingual_srt"]),
    stage("SUBTITLE_REVIEW","content.subtitle.review",[],["subtitle_review"]),
    stage("LEARNING_CONTENT_GENERATION","content.learning.generate",["learning_content"],["learning_review"]),
    stage("CONTENT_VALIDATION","content.validate",[],["content_validation","native_validation"]),
    stage("PUBLICATION","content.publish",[],["firebase_readback"]),
    stage("FINAL_VERIFICATION","content.verify",[],["final_verification"]),
  ]};
}
export const CONTENT_ARTIFACT_ROLES=["media","bilingual_srt","learning_content"] as const;
const artifactDescriptor=z.object({
  role:z.enum(CONTENT_ARTIFACT_ROLES), sha256:z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes:z.number().int().positive().max(256*1024*1024),
  mediaType:z.enum(["audio/mp4","audio/mpeg","text/plain","application/json"]),
}).strict();
export function contentPublicationCandidate(identity:unknown, raw:unknown) {
  const {ref,jobKey}=contentIdentity(identity), descriptors=z.array(artifactDescriptor).length(3).parse(raw);
  const sorted=[...descriptors].sort((a,b)=>a.role<b.role?-1:a.role>b.role?1:0);
  const validTypes:Record<string,string[]>={media:["audio/mp4","audio/mpeg"],bilingual_srt:["text/plain"],learning_content:["application/json"]};
  if(new Set(sorted.map(a=>a.role)).size!==3||sorted.some(a=>!validTypes[a.role]?.includes(a.mediaType)))
    throw Error("CONTENT_PUBLICATION_ARTIFACTS_INVALID");
  return {schemaVersion:1 as const,ref,jobKey,artifacts:sorted,manifestSha256:digest([1,jobKey,sorted.map(a=>[a.role,a.sha256,a.sizeBytes,a.mediaType])])};
}
