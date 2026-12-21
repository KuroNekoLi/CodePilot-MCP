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
  name:z.string().trim().min(1).max(120).optional(),
  topics:z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  // Rights gate: only "confirmed" or "review_required" sources may be used by
  // agents; "review_required" additionally needs a per-episode source_review
  // receipt before publication. Absent means unconfirmed (fail closed).
  rightsStatus:z.enum(["confirmed","review_required","unconfirmed"]).optional(),
  rightsEvidenceUrl:z.string().url().optional(),
  disabledReason:z.string().trim().min(1).max(256).optional(),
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

/** Agent usability is fail-closed on rights: unconfirmed sources are catalog-only. */
export function authenticAgentUsable(source:AuthenticSource):boolean{
  return source.enabled&&(source.rightsStatus==="confirmed"||source.rightsStatus==="review_required");
}
export function assertAuthenticRights(source:AuthenticSource):void{
  if(!authenticAgentUsable(source))throw Error("CONTENT_SOURCE_RIGHTS_UNCONFIRMED");
}
export function authenticSourceView(source:AuthenticSource){
  const usable=authenticAgentUsable(source);
  return {source_id:source.sourceId,name:source.name??source.sourceId,adapter:source.adapter,
    topics:source.topics??[],target_levels:source.targetLevels,discovery:source.discovery,
    daily_quota:source.dailyQuota,enabled:source.enabled,attribution:source.attribution,
    feed_url:source.feedUrl,allowed_hosts:source.allowedHosts,
    rights_policy:source.rightsPolicy,retention_days:source.retentionDays,
    terms_url:source.termsUrl,rights_status:source.rightsStatus??"unconfirmed",
    ...(source.rightsEvidenceUrl?{rights_evidence_url:source.rightsEvidenceUrl}:{}),
    agent_usable:usable,
    ...(usable?{}:{blocked_reason:source.disabledReason??(source.enabled?"rights not confirmed for agent publish":"source disabled")})};
}

/**
 * Default authentic sources whose rights were verified against official terms
 * (2026-12-21). Owner config file (COORDINATOR_AUTHENTIC_SOURCE_CONFIG_FILE)
 * replaces this list entirely when set.
 * - VOA Learning English: VOA-produced text/MP3/video is public domain and may
 *   be reprinted for educational/commercial use with credit to
 *   learningenglish.voanews.com; third-party/vendor segments are NOT covered,
 *   hence review_required with per-episode source review. Feed is an archive
 *   (no new episodes since 2025-03), so discovery is evergreen.
 */
export const DEFAULT_AUTHENTIC_SOURCES:AuthenticSource[]=[
  {sourceId:"voa-learning-english-rss",name:"VOA Learning English",adapter:"rss",enabled:true,
   targetLevels:["A2","B1","B2"],discovery:"evergreen",retentionDays:30,dailyQuota:5,
   rightsPolicy:"review_required",topics:["news","culture","history","business","science","education"],
   feedUrl:"https://learningenglish.voanews.com/podcast/?count=20&zoneId=1689",
   allowedHosts:["learningenglish.voanews.com","av.voanews.com","voa-audio.voanews.eu"],
   attribution:"Source: VOA Learning English (learningenglish.voanews.com). Original VOA material is in the public domain. Subtitles, translation and learning notes added by ELP; not endorsed by VOA.",
   termsUrl:"https://learningenglish.voanews.com/p/6861.html",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://learningenglish.voanews.com/p/6861.html"},
  {sourceId:"voa-learning-science-rss",name:"VOA Learning English: Science & Technology",adapter:"rss",enabled:true,
   targetLevels:["A2","B1","B2"],discovery:"evergreen",retentionDays:30,dailyQuota:5,
   rightsPolicy:"review_required",topics:["science","technology","health","education"],
   feedUrl:"https://learningenglish.voanews.com/podcast/?count=50&zoneId=1579",
   allowedHosts:["learningenglish.voanews.com","av.voanews.com","voa-audio.voanews.eu"],
   attribution:"Source: VOA Learning English (learningenglish.voanews.com). Original VOA material is in the public domain. Subtitles, translation and learning notes added by ELP; not endorsed by VOA.",
   termsUrl:"https://learningenglish.voanews.com/p/6861.html",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://learningenglish.voanews.com/p/6861.html"},
  {sourceId:"voa-words-and-stories-rss",name:"VOA Learning English: Words and Their Stories",adapter:"rss",enabled:true,
   targetLevels:["A2","B1","B2"],discovery:"evergreen",retentionDays:30,dailyQuota:5,
   rightsPolicy:"review_required",topics:["vocabulary","culture","history","education"],
   feedUrl:"https://learningenglish.voanews.com/podcast/?count=50&zoneId=987",
   allowedHosts:["learningenglish.voanews.com","av.voanews.com","voa-audio.voanews.eu"],
   attribution:"Source: VOA Learning English (learningenglish.voanews.com). Original VOA material is in the public domain. Subtitles, translation and learning notes added by ELP; not endorsed by VOA.",
   termsUrl:"https://learningenglish.voanews.com/p/6861.html",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://learningenglish.voanews.com/p/6861.html"},
  // NOAA: nearly all NOAA content is public domain per official FAQ; credit
  // NOAA/program/individuals, mark edits, no endorsement. Per-episode credit
  // check still required for non-NOAA material, hence review_required.
  {sourceId:"noaa-ocean-podcast-rss",name:"NOAA Ocean Podcast",adapter:"rss",enabled:true,
   targetLevels:["B2","C1"],discovery:"rolling",retentionDays:30,dailyQuota:3,
   rightsPolicy:"review_required",topics:["science","environment","climate","ocean"],
   feedUrl:"https://oceanservice.noaa.gov/rss/noaa-ocean-podcast.xml",
   allowedHosts:["oceanservice.noaa.gov","www.noaa.gov"],
   attribution:"Source: NOAA / National Ocean Service (oceanservice.noaa.gov). Edited by ELP with subtitles, translation and learning notes; not endorsed by NOAA.",
   termsUrl:"https://www.noaa.gov/office-education/outreach-communication/faq",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://www.noaa.gov/office-education/outreach-communication/faq"},
  // Catalog-only entries: rights verified or not, but no agent-usable feed yet.
  {sourceId:"nasa-podcasts",name:"NASA Podcasts (Houston We Have a Podcast / Gravity Assist)",adapter:"rss",enabled:false,
   targetLevels:["B2","C1","C2"],discovery:"rolling",retentionDays:30,dailyQuota:3,
   rightsPolicy:"review_required",topics:["science","space","technology"],
   feedUrl:"https://www.nasa.gov/podcasts",
   allowedHosts:["www.nasa.gov","science.nasa.gov"],
   attribution:"Source: NASA. Edited by ELP; not endorsed by NASA.",
   termsUrl:"https://www.nasa.gov/nasa-brand-center/",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://www.nasa.gov/nasa-brand-center/",
   disabledReason:"rights verified (NASA material public domain unless marked) but exact RSS feed/enclosure hosts not yet verified"},
  {sourceId:"librivox-audiobooks",name:"LibriVox Public Domain Audiobooks",adapter:"rss",enabled:false,
   targetLevels:["B1","B2","C1","C2"],discovery:"evergreen",retentionDays:30,dailyQuota:3,
   rightsPolicy:"review_required",topics:["stories","literature","history"],
   feedUrl:"https://librivox.org/api/feed/audiobooks",
   allowedHosts:["librivox.org","archive.org"],
   attribution:"Recording: LibriVox (librivox.org), public domain. Subtitles, translation and learning notes added by ELP.",
   termsUrl:"https://librivox.org/pages/public-domain/",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://librivox.org/pages/public-domain/",
   disabledReason:"rights verified (recordings public domain) but per-book RSS selection not yet implemented"},
  {sourceId:"federal-reserve-speeches",name:"Federal Reserve Board Speeches",adapter:"rss",enabled:false,
   targetLevels:["C1","C2"],discovery:"rolling",retentionDays:30,dailyQuota:3,
   rightsPolicy:"review_required",topics:["business","economy","finance"],
   feedUrl:"https://www.federalreserve.gov/feeds/speeches.xml",
   allowedHosts:["www.federalreserve.gov"],
   attribution:"Source: Board of Governors of the Federal Reserve System. Edited by ELP; not endorsed by the Federal Reserve.",
   termsUrl:"https://www.federalreserve.gov/disclaimer.htm",
   rightsStatus:"review_required",rightsEvidenceUrl:"https://www.federalreserve.gov/disclaimer.htm",
   disabledReason:"rights verified (Board material public domain unless marked) but feed is text-first; audio enclosures not verified"},
  {sourceId:"library-of-congress-podcasts",name:"Library of Congress Podcasts",adapter:"rss",enabled:false,
   targetLevels:["B2","C1","C2"],discovery:"evergreen",retentionDays:30,dailyQuota:3,
   rightsPolicy:"review_required",topics:["history","culture"],
   feedUrl:"https://www.loc.gov/podcasts/our-constitution/?fo=rss",
   allowedHosts:["www.loc.gov","citizen-dj.labs.loc.gov"],
   attribution:"Source: Library of Congress.",
   termsUrl:"https://citizen-dj.labs.loc.gov/guide/",
   rightsStatus:"unconfirmed",
   disabledReason:"no explicit reuse license found for LOC podcasts; third-party recordings included"},
];
