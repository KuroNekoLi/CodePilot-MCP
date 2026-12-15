import type Database from "better-sqlite3";
import {z} from "zod";
import {YOUTUBE_CHANNELS} from "./bbc-retention.js";

/** Catalog and discovery only. Never infer media acquisition or redistribution rights. */
const key=z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
const regions=["global","europe","north-america","asia","middle-east","africa","oceania","latin-america"] as const;
const topics=["world","politics","business","technology","science","health","culture","education","environment","society"] as const;
const levels=["A1","A2","B1","B2","C1","C2"] as const;
const base={sourceId:key,name:z.string().trim().min(1).max(100),publisherGroup:key,region:z.enum(regions),topics:z.array(z.enum(topics)).min(1).max(10),targetLevels:z.array(z.enum(levels)).min(1).max(6),enabled:z.boolean(),dailyQuota:z.number().int().min(1).max(20),discovery:z.enum(["today","rolling","evergreen"]),retentionDays:z.number().int().min(1).max(30)};
const youtube=z.object({...base,adapter:z.literal("youtube"),channelId:z.string().regex(/^UC[A-Za-z0-9_-]{22}$/),handle:z.string().regex(/^@[A-Za-z0-9_.-]{1,80}$/)}).strict();
const rss=z.object({...base,adapter:z.literal("rss"),feedUrl:z.url().max(2048)}).strict();
const tts=z.object({...base,adapter:z.literal("tts")}).strict();
export const discoverySourceSchema=z.discriminatedUnion("adapter",[youtube,rss,tts]);
export type DiscoverySource=z.infer<typeof discoverySourceSchema>;
const sourceList=z.array(discoverySourceSchema).min(1).max(100);
export const discoveryUpdateSchema=z.object({expectedRevision:z.number().int().positive(),sources:sourceList}).strict();
const sourceDefaults={enabled:true,dailyQuota:2,discovery:"today" as const,retentionDays:3};
function yt(sourceId:string,name:string,channelId:string,handle:string,publisherGroup:string,region:typeof regions[number],tags:Array<typeof topics[number]>,targetLevels:Array<typeof levels[number]> = ["B1","B2","C1","C2"]):DiscoverySource{
 return {...sourceDefaults,sourceId,name,adapter:"youtube",channelId,handle,publisherGroup,region,topics:tags,targetLevels};
}
export const DEFAULT_DISCOVERY_SOURCES:readonly DiscoverySource[]=[
 yt("bbc-news",YOUTUBE_CHANNELS[0]!.name,YOUTUBE_CHANNELS[0]!.id,YOUTUBE_CHANNELS[0]!.handle,"bbc","europe",["world","politics","society"]),
 yt("bloomberg",YOUTUBE_CHANNELS[1]!.name,YOUTUBE_CHANNELS[1]!.id,YOUTUBE_CHANNELS[1]!.handle,"bloomberg","north-america",["business","world"]),
 yt("wsj",YOUTUBE_CHANNELS[2]!.name,YOUTUBE_CHANNELS[2]!.id,YOUTUBE_CHANNELS[2]!.handle,"wsj","north-america",["business","technology"]),
 yt("cnn",YOUTUBE_CHANNELS[3]!.name,YOUTUBE_CHANNELS[3]!.id,YOUTUBE_CHANNELS[3]!.handle,"cnn","north-america",["world","politics","society"]),
 yt("reuters","Reuters","UChqUTb7kYRX8-EiaN3XFrSQ","@Reuters","reuters","global",["world","business","politics"]),
 yt("ap","Associated Press","UC52X5wxOL_s5yw0dQk7NtgA","@AssociatedPress","ap","north-america",["world","politics","society"]),
 yt("dw","DW News","UCknLrEdhRCp1aegoMqRaCZg","@dwnews","dw","europe",["world","politics","science"]),
 yt("al-jazeera","Al Jazeera English","UCNye-wNBqNL5ZzHSJj3l8Bg","@aljazeeraenglish","al-jazeera","middle-east",["world","politics","society"]),
 yt("cna","CNA","UC83jt4dlz1Gjl58fzQrrKZg","@channelnewsasia","mediacorp","asia",["world","business","society"]),
 {...yt("bbc-learning","BBC Learning English","UCHaHD477h-FeBbVh9Sh7syA","@bbclearningenglish","bbc","europe",["education"],["A1","A2","B1","B2"]),discovery:"rolling"},
 {...yt("voa-learning","VOA Learning English","UCKyTokYo0nK2OA-az-sDijA","@voalearningenglish","voa","north-america",["education","science","health"],["A1","A2","B1"]),discovery:"evergreen"},
 yt("abc-australia","ABC Australia","UC5iLnYoF4Ryb63YdGD9RfWQ","@abcaustralia","abc-au","oceania",["culture","society","environment"]),
 yt("africanews","Africanews","UC1_E8NeF5QHY2dtdLRBCCLA","@africanews","africanews","africa",["world","politics","society","environment"]),
 yt("telesur-english","TeleSUR English","UCmuTmpLY35O3csvhyA6vrkg","@telesurenglish","telesur","latin-america",["world","politics","society","business"]),
 {...sourceDefaults,sourceId:"voa-rss-1689",name:"VOA Learning English audio",adapter:"rss",feedUrl:"https://learningenglish.voanews.com/podcast/?zoneId=1689",publisherGroup:"voa",region:"north-america",topics:["education","world","science"],targetLevels:["A2","B1"],discovery:"rolling"},
 {...sourceDefaults,sourceId:"elp-original",name:"ELP Gemini original",adapter:"tts",publisherGroup:"elp",region:"global",topics:["world","science","technology","business"],targetLevels:["A1","A2"]},
];
function validateSources(raw:unknown){
 const sources=sourceList.parse(raw),ids=new Set<string>(),locators=new Set<string>();
 for(const s of sources){
  const locator=s.adapter==="youtube"?s.channelId:s.adapter==="rss"?s.feedUrl:"tts:"+s.sourceId;
  if(ids.has(s.sourceId)||locators.has(locator)||new Set(s.topics).size!==s.topics.length||new Set(s.targetLevels).size!==s.targetLevels.length)throw Error("DISCOVERY_SOURCE_DUPLICATE");
  if(s.adapter==="rss"){const u=new URL(s.feedUrl);if(u.protocol!=="https:"||u.username||u.password||u.port||u.hash)throw Error("DISCOVERY_SOURCE_URL_INVALID");}
  ids.add(s.sourceId);locators.add(locator);
 }
 return sources;
}
export type DiscoveryRegistry={revision:number;sources:DiscoverySource[]};
export function initDiscoveryRegistry(db:Database.Database){
 db.exec("CREATE TABLE IF NOT EXISTS coordinator_discovery_registry(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,sources_json TEXT NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS coordinator_discovery_registry_audit(revision INTEGER PRIMARY KEY,prior_json TEXT NOT NULL,next_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL) STRICT;");
 db.prepare("INSERT OR IGNORE INTO coordinator_discovery_registry VALUES(1,1,?)").run(JSON.stringify(validateSources(DEFAULT_DISCOVERY_SOURCES)));
}
export function readDiscoveryRegistry(db:Database.Database):DiscoveryRegistry{
 const row=db.prepare("SELECT revision,sources_json FROM coordinator_discovery_registry WHERE id=1").get() as {revision:number;sources_json:string};
 return {revision:row.revision,sources:validateSources(JSON.parse(row.sources_json))};
}
export function updateDiscoveryRegistry(db:Database.Database,input:unknown,now=Date.now()){
 const update=discoveryUpdateSchema.parse(input),sources=validateSources(update.sources);
 return db.transaction(()=>{
  const current=readDiscoveryRegistry(db);
  if(current.revision!==update.expectedRevision)throw Error("DISCOVERY_REGISTRY_REVISION_CONFLICT");
  const revision=current.revision+1;
  // Source identity is immutable when retained. New IDs can be added or retired.
  for(const s of sources){
   const old=current.sources.find(x=>x.sourceId===s.sourceId);
   if(old&&(old.adapter!==s.adapter||old.adapter==="youtube"&&s.adapter==="youtube"&&old.channelId!==s.channelId||old.adapter==="rss"&&s.adapter==="rss"&&old.feedUrl!==s.feedUrl))throw Error("DISCOVERY_SOURCE_IDENTITY_CONFLICT");
  }
  db.prepare("UPDATE coordinator_discovery_registry SET revision=?,sources_json=? WHERE id=1").run(revision,JSON.stringify(sources));
  db.prepare("INSERT INTO coordinator_discovery_registry_audit VALUES(?,?,?,?)").run(revision,JSON.stringify(current.sources),JSON.stringify(sources),now);
  return {revision,sources};
 }).immediate();
}
const candidate=z.object({sourceId:key,externalId:z.string().min(1).max(256),title:z.string().trim().min(1).max(500),publishedAt:z.iso.datetime({offset:true}).nullable(),liveStatus:z.enum(["none","is_live","is_upcoming","post_live","was_live"]).default("none"),captionHint:z.enum(["official_en","auto_en","unknown"]).default("unknown"),topic:z.enum(topics).optional(),storyKey:key.optional()}).strict();
export type DiscoveryCandidate=z.input<typeof candidate>;
export const discoveryPreviewSchema=z.object({revision:z.number().int().positive(),limit:z.number().int().min(1).max(50),candidates:z.array(candidate).max(500),targetLevel:z.enum(levels).optional(),todayOnly:z.boolean().default(false)}).strict();
const day=(n:number)=>new Date(n+8*3600000).toISOString().slice(0,10);
function titleKey(s:string){return s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();}
const captionRank={official_en:2,auto_en:1,unknown:0};
const titleTopics:Array<[typeof topics[number],RegExp]>=[
 ["health",/\b(health|medicine|hospital|vaccine|disease|cancer)\b/i],
 ["technology",/\b(tech|technology|artificial intelligence|ai|chip|cyber|software|robot)\b/i],
 ["business",/\b(economy|economic|market|markets|investment|inflation|finance|trade|business|stocks)\b/i],
 ["science",/\b(science|scientist|research|space|astronomy|discovery)\b/i],
 ["environment",/\b(climate|environment|wildfire|flood|emissions|wildlife)\b/i],
 ["education",/\b(english|grammar|pronunciation|schools|universities|education|learning)\b/i],
 ["culture",/\b(culture|art|film|museum|music|festival|food)\b/i],
 ["politics",/\b(election|parliament|government|president|minister|g20|protest|leaders|throne|war)\b/i],
 ["society",/\b(housing|workers|families|community|police|transport)\b/i],
];
function inferTitleTopic(title:string,source:DiscoverySource){
 return titleTopics.find(([topic,re])=>source.topics.includes(topic)&&re.test(title))?.[0]??source.topics[0]!;
}
export function previewDiscovery(registry:DiscoveryRegistry,input:unknown,now=Date.now()){
 const req=discoveryPreviewSchema.parse(input);
 if(req.revision!==registry.revision)throw Error("DISCOVERY_REGISTRY_REVISION_CONFLICT");
 const sources=new Map(registry.sources.map(s=>[s.sourceId,s])),excluded:Record<string,number>={};
 const skip=(why:string)=>{excluded[why]=(excluded[why]??0)+1;};
 const eligible:Array<{c:z.output<typeof candidate>;s:DiscoverySource;stamp:number;topic:string}>=[];
 for(const c of req.candidates){
  const s=sources.get(c.sourceId);
  if(!s?.enabled||req.targetLevel&&!s.targetLevels.includes(req.targetLevel)){skip("source_or_level");continue;}
  if(s.adapter==="youtube"&&!/^[A-Za-z0-9_-]{11}$/.test(c.externalId)||["is_live","is_upcoming","post_live"].includes(c.liveStatus)){skip("identity_or_live");continue;}
  const stamp=c.publishedAt?Date.parse(c.publishedAt):0,mode=req.todayOnly?"today":s.discovery;
  if(stamp>now+300000||mode!=="evergreen"&&(!stamp||mode==="today"&&day(stamp)!==day(now)||mode==="rolling"&&stamp<now-s.retentionDays*86400000)){skip("date");continue;}
  if(/\b(graphic content|graphic footage|viewer discretion advised|disturbing footage)\b/i.test(c.title)){skip("graphic_title");continue;}
  if(c.topic&&!s.topics.includes(c.topic)){skip("topic");continue;}
  eligible.push({c,s,stamp,topic:c.topic??inferTitleTopic(c.title,s)});
 }
 // Deterministic shortlist: prefer new publishers/regions/topics and source diversity.
 // Same normalized title is a heuristic, storyKey must be supplied by a reviewer.
 // Quotas constrain this preview batch, not paid calls or the production queue.
 const selected:typeof eligible=[],sourceCounts=new Map<string,number>(),publisherCounts=new Map<string,number>(),regionCounts=new Map<string,number>(),topicCounts=new Map<string,number>(),ids=new Set<string>(),titles=new Set<string>(),stories=new Set<string>();
 const count=(map:Map<string,number>,k:string)=>map.get(k)??0;
 const inc=(map:Map<string,number>,k:string)=>map.set(k,count(map,k)+1);
 const id=(x:typeof eligible[number])=>x.s.adapter==="youtube"?"youtube:"+x.c.externalId:x.s.sourceId+":"+x.c.externalId;
 while(eligible.length&&selected.length<req.limit){
  eligible.sort((a,b)=>count(publisherCounts,a.s.publisherGroup)-count(publisherCounts,b.s.publisherGroup)||count(regionCounts,a.s.region)-count(regionCounts,b.s.region)||count(topicCounts,a.topic)-count(topicCounts,b.topic)||count(sourceCounts,a.s.sourceId)-count(sourceCounts,b.s.sourceId)||captionRank[b.c.captionHint]-captionRank[a.c.captionHint]||b.stamp-a.stamp||a.s.sourceId.localeCompare(b.s.sourceId)||a.c.externalId.localeCompare(b.c.externalId));
  const x=eligible.shift()!,title=titleKey(x.c.title);
  if(count(sourceCounts,x.s.sourceId)>=x.s.dailyQuota){skip("source_quota");continue;}
  if(ids.has(id(x))||title&&titles.has(title)||x.c.storyKey&&stories.has(x.c.storyKey)){skip("duplicate");continue;}
  ids.add(id(x));if(title)titles.add(title);if(x.c.storyKey)stories.add(x.c.storyKey);
  inc(sourceCounts,x.s.sourceId);inc(publisherCounts,x.s.publisherGroup);inc(regionCounts,x.s.region);inc(topicCounts,x.topic);selected.push(x);
 }
 return {revision:registry.revision,selected:selected.map(({c,s,topic})=>({...c,topic,topicPrecision:c.topic?"submitted_hint":"heuristic",publishedAtPrecision:"estimated",sourceName:s.name,region:s.region,publisherGroup:s.publisherGroup,adapter:s.adapter,publicationAuthorized:false as const,acquisitionAuthorized:false as const})),excluded,counts:{sources:sourceCounts.size,publishers:publisherCounts.size,regions:regionCounts.size,topics:topicCounts.size},unselected:eligible.length,mode:"DISCOVERY_PREVIEW_ONLY" as const};
}
