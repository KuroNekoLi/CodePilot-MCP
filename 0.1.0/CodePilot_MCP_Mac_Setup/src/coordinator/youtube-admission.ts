import type Database from "better-sqlite3";
import {z} from "zod";
import {YOUTUBE_CHANNELS,isRecentBbcDiscovery,isYoutubeDiscoveryInRange,type YoutubeChannel,type YoutubeDateRange} from "./bbc-retention.js";
import {readDiscoveryRegistry} from "./discovery-registry.js";

const channel=z.string().regex(/^UC[A-Za-z0-9_-]{22}$/);
export const youtubeAdmissionSchema=z.object({
 channelId:channel,expectedRevision:z.number().int().nonnegative(),
 enabled:z.boolean(),
 validUntil:z.iso.datetime({offset:true}).nullable().optional(),
 note:z.string().trim().max(4000).optional(),
 evidenceUrl:z.url().max(2048).nullable().optional(),
 evidence:z.string().trim().max(4000).nullable().optional(),
 scope:z.enum(["production_learning","private_audio_subtitle_learning"]).optional()
}).strict();
type ChannelGrant={channel_id:string;source_id:string;revision:number;enabled:number;valid_until_ms:number|null;note:string;evidence_url:string|null;evidence:string|null;scope:string};
export type ProductionYoutubeChannel=YoutubeChannel&{policy?:{discovery:"today"|"rolling"|"evergreen";retentionDays:number}};
const legacy=(id:unknown)=>YOUTUBE_CHANNELS.some(c=>c.enabled&&c.id===id);
const day=(now:number)=>new Date(now+8*3600000).toISOString().slice(0,10);
export function initYoutubeAdmission(db:Database.Database){
 db.exec(`
 CREATE TABLE IF NOT EXISTS coordinator_youtube_channel_admission(
 channel_id TEXT PRIMARY KEY,source_id TEXT NOT NULL,revision INTEGER NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),valid_until_ms INTEGER,
 note TEXT NOT NULL DEFAULT '',evidence_url TEXT,evidence TEXT,scope TEXT NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_youtube_channel_admission_audit(
 id INTEGER PRIMARY KEY,channel_id TEXT NOT NULL,revision INTEGER NOT NULL,detail_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_youtube_daily_admission(
 job_id TEXT PRIMARY KEY,video_id TEXT UNIQUE NOT NULL,channel_id TEXT NOT NULL,source_id TEXT NOT NULL,
 day TEXT NOT NULL,created_at_ms INTEGER NOT NULL
 ) STRICT;
 CREATE INDEX IF NOT EXISTS coordinator_youtube_daily_channel ON coordinator_youtube_daily_admission(channel_id,day);
 `);
}
function lookupChannel(db:Database.Database,id:string){return db.prepare("SELECT * FROM coordinator_youtube_channel_admission WHERE channel_id=?").get(id) as ChannelGrant|undefined;}
function grantActive(g:ChannelGrant,now:number){return g.enabled===1&&(g.valid_until_ms===null||g.valid_until_ms>now);}
export function updateYoutubeAdmission(db:Database.Database,input:unknown,now=Date.now()){
 const req=youtubeAdmissionSchema.parse(input);
 let expires:number|null=null;
 if(req.validUntil!==undefined&&req.validUntil!==null){
  expires=Date.parse(req.validUntil);
  if(!Number.isFinite(expires)||req.enabled&&expires<=now)throw Error("YOUTUBE_ADMISSION_EVIDENCE_INVALID");
 }
 const evidenceUrl=req.evidenceUrl??null;
 if(evidenceUrl!==null){
  const url=new URL(evidenceUrl);
  if(url.protocol!=="https:"||url.username||url.password||url.hash)throw Error("YOUTUBE_ADMISSION_EVIDENCE_INVALID");
 }
 return db.transaction(()=>{
  const s=readDiscoveryRegistry(db).sources.find(x=>x.adapter==="youtube"&&x.channelId===req.channelId);
  if(!s)throw Error("YOUTUBE_ADMISSION_SOURCE_INVALID");
  if(req.enabled&&!s.enabled)throw Error("YOUTUBE_ADMISSION_SOURCE_DISABLED");
  const old=lookupChannel(db,req.channelId);
  if((old?.revision??0)!==req.expectedRevision)throw Error("YOUTUBE_ADMISSION_REVISION_CONFLICT");
  if(old&&old.source_id!==s.sourceId)throw Error("YOUTUBE_ADMISSION_IDENTITY_CONFLICT");
  const next:ChannelGrant={
   channel_id:req.channelId,source_id:s.sourceId,revision:req.expectedRevision+1,
   enabled:Number(req.enabled),valid_until_ms:expires,
   note:req.note??old?.note??"",
   evidence_url:req.evidenceUrl!==undefined?evidenceUrl:(old?.evidence_url??null),
   evidence:req.evidence!==undefined?(req.evidence??null):(old?.evidence??null),
   scope:req.scope??old?.scope??"production_learning"
  };
  db.prepare(`INSERT INTO coordinator_youtube_channel_admission(channel_id,source_id,revision,enabled,valid_until_ms,note,evidence_url,evidence,scope)
   VALUES(@channel_id,@source_id,@revision,@enabled,@valid_until_ms,@note,@evidence_url,@evidence,@scope)
   ON CONFLICT(channel_id) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,valid_until_ms=excluded.valid_until_ms,note=excluded.note,evidence_url=excluded.evidence_url,evidence=excluded.evidence,scope=excluded.scope`).run(next);
  db.prepare("INSERT INTO coordinator_youtube_channel_admission_audit(channel_id,revision,detail_json,created_at_ms) VALUES(?,?,?,?)").run(req.channelId,next.revision,JSON.stringify(next),now);
  return next;
 }).immediate();
}
export function listYoutubeAdmission(db:Database.Database){return db.prepare("SELECT * FROM coordinator_youtube_channel_admission ORDER BY channel_id LIMIT 500").all();}
export function productionYoutubeChannels(db:Database.Database,now=Date.now()):ProductionYoutubeChannel[]{
 const registry=readDiscoveryRegistry(db).sources;
 const result:ProductionYoutubeChannel[]=[];
 for(const c of YOUTUBE_CHANNELS){
  if(!c.enabled)continue;
  const s=registry.find(x=>x.adapter==="youtube"&&x.channelId===c.id);
  if(s&&!s.enabled)continue;
  const g=lookupChannel(db,c.id);
  if(g&&!grantActive(g,now))continue;
  result.push(c);
 }
 for(const s of registry){
  if(s.adapter!=="youtube"||!s.enabled||legacy(s.channelId))continue;
  const g=lookupChannel(db,s.channelId);
  if(g&&g.source_id===s.sourceId&&grantActive(g,now)){
   result.push({id:s.channelId,name:s.name,handle:s.handle,enabled:true,policy:{discovery:s.discovery,retentionDays:s.retentionDays}});
  }
 }
 return result;
}
export function youtubeCandidateAllowed(c:ProductionYoutubeChannel,cp:Record<string,unknown>|undefined,_videoId:string,now:number,days:number,range?:YoutubeDateRange){
 if(!c.enabled||cp?.source_channel_id!==c.id)return false;
 if(!c.policy)return range?isYoutubeDiscoveryInRange(cp,now,range):isRecentBbcDiscovery(cp,now,days);
 if(["is_live","is_upcoming","post_live"].includes(String(cp.live_status)))return false;
 const stamp=typeof cp.published_at==="string"?Date.parse(cp.published_at):NaN;
 if(!Number.isFinite(stamp)||stamp>now+300000)return false;
 if(range)return isYoutubeDiscoveryInRange(cp,now,range,[c]);
 if(c.policy.discovery==="today")return day(stamp)===day(now);
 if(c.policy.discovery==="rolling")return stamp>=now-c.policy.retentionDays*86400000;
 return true;
}
export function activeYoutubeChannelAdmission(db:Database.Database,channelId:unknown,now:number){
 if(typeof channelId!=="string")return undefined;
 const s=readDiscoveryRegistry(db).sources.find(x=>x.adapter==="youtube"&&x.enabled&&x.channelId===channelId);
 const g=lookupChannel(db,channelId);
 if(g){
  if(!s||g.source_id!==s.sourceId||!grantActive(g,now))return undefined;
  return {grant:g,source:s};
 }
 if(legacy(channelId)){
  // Legacy production channels stay enabled by default unless disabled in the registry or channel admission table.
  const registered=readDiscoveryRegistry(db).sources.find(x=>x.adapter==="youtube"&&x.channelId===channelId);
  if(registered&&!registered.enabled)return undefined;
  return {grant:undefined,source:registered};
 }
 return undefined;
}
// Called only inside the job-creation immediate transaction. Survives job deletion.
export function reserveYoutubeAdmission(db:Database.Database,jobId:string,videoId:string,channelId:unknown,now:number){
 const a=activeYoutubeChannelAdmission(db,channelId,now);
 if(!a?.source)return false;
 const prior=db.prepare("SELECT job_id FROM coordinator_youtube_daily_admission WHERE video_id=?").get(videoId);
 if(prior)return false;
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_daily_admission WHERE channel_id=? AND day=?").get(channelId,day(now)) as {n:number};
 if(n>=a.source.dailyQuota)return false;
 db.prepare("INSERT INTO coordinator_youtube_daily_admission VALUES(?,?,?,?,?,?)").run(jobId,videoId,channelId,a.source.sourceId,day(now),now);
 return true;
}
export function youtubeJobAdmissionAllowed(db:Database.Database,jobId:string,videoId:string,channelId:unknown,now:number){
 const entry=db.prepare("SELECT video_id,channel_id FROM coordinator_youtube_daily_admission WHERE job_id=?").get(jobId) as {video_id:string;channel_id:string}|undefined;
 if(!entry)return channelId===undefined||(legacy(channelId)&&Boolean(activeYoutubeChannelAdmission(db,channelId,now)));
 return entry.video_id===videoId&&entry.channel_id===channelId&&Boolean(activeYoutubeChannelAdmission(db,channelId,now));
}
