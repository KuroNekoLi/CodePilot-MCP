import { z } from "zod";
import { sourceSchema, contentIdentity, assertSourceAdmission, type ContentIdentity } from "./content-core.js";
const host=z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/).max(253);
const sha=z.string().regex(/^[a-f0-9]{64}$/);
export const authenticSourceSchema=sourceSchema.extend({
  adapter:z.enum(["rss","direct_audio","direct_video"]),
  allowedHosts:z.array(host).min(1).max(20),
  feedUrl:z.string().url().optional(),
  attribution:z.string().trim().min(1).max(256),
  termsUrl:z.string().url(),
}).strict();
export type AuthenticSource=z.infer<typeof authenticSourceSchema>;
export function approvedUrl(raw:string,source:AuthenticSource):URL {
  const u=new URL(raw);
  if(u.protocol!=="https:"||u.username||u.password||u.port||u.hash||!source.allowedHosts.includes(u.hostname))throw Error("CONTENT_SOURCE_URL_FORBIDDEN");
  return u;
}
export function authenticRegistry(raw:unknown):Map<string,AuthenticSource>{
  const result=new Map<string,AuthenticSource>();
  for(const source of z.array(authenticSourceSchema).max(100).parse(raw)){
    if(result.has(source.sourceId)||new Set(source.allowedHosts).size!==source.allowedHosts.length||new Set(source.targetLevels).size!==source.targetLevels.length)throw Error("CONTENT_SOURCE_DUPLICATE");
    if(source.adapter==="rss"&&!source.feedUrl||source.adapter!=="rss"&&source.feedUrl)throw Error("CONTENT_SOURCE_FEED_INVALID");
    if(source.feedUrl)approvedUrl(source.feedUrl,source);
    approvedUrl(source.termsUrl,source);
    result.set(source.sourceId,source);
  }
  return result;
}
export const candidateSchema=z.object({
  externalId:z.string().min(1).max(1024),title:z.string().trim().min(1).max(500),
  mediaUrl:z.string().url().max(4096),sourceUrl:z.string().url().max(4096),
  publishedAt:z.string().datetime({offset:true}).nullable(),
  mimeType:z.enum(["audio/mpeg","audio/mp4","audio/x-m4a","video/mp4"]),
  declaredBytes:z.number().int().positive().max(256*1024*1024).nullable(),
}).strict();
export type AuthenticCandidate=z.infer<typeof candidateSchema>;
const taipeiDay=(ms:number)=>new Date(ms+8*3600000).toISOString().slice(0,10);
export function validateAuthenticCandidate(source:AuthenticSource,identity:ContentIdentity,raw:unknown,now=Date.now()):AuthenticCandidate{
  assertSourceAdmission(new Map([[source.sourceId,source]]),identity);
  const c=candidateSchema.parse(raw);
  if(identity.productionType!=="authentic"||identity.externalId!==c.externalId)throw Error("CONTENT_SOURCE_IDENTITY_MISMATCH");
  approvedUrl(c.mediaUrl,source);approvedUrl(c.sourceUrl,source);
  if(source.adapter==="direct_audio"&&c.mimeType==="video/mp4"||source.adapter==="direct_video"&&c.mimeType!=="video/mp4")throw Error("CONTENT_SOURCE_MEDIA_TYPE");
  if(source.discovery!=="evergreen"){
    const time=c.publishedAt?Date.parse(c.publishedAt):NaN;
    if(!Number.isFinite(time)||time>now+5*60000||source.discovery==="today"&&taipeiDay(time)!==taipeiDay(now)||source.discovery==="rolling"&&time<now-source.retentionDays*86400000)throw Error("CONTENT_SOURCE_DATE_INELIGIBLE");
  }
  return c;
}
export function authenticJobInput(source:AuthenticSource,identity:unknown,candidate:unknown,now=Date.now()){
  const value=contentIdentity(identity);
  const c=validateAuthenticCandidate(source,value.identity,candidate,now);
  return {job_key:value.jobKey,title:c.title,checkpoint:{content_identity:value.identity,source_candidate:c}};
}
export const mediaEvidenceSchema=z.object({sha256:sha,bytes:z.number().int().positive().max(256*1024*1024),durationMs:z.number().int().positive(),mediaType:z.literal("audio/mp4"),originalSha256:sha}).strict();
