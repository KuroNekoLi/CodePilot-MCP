import type Database from "better-sqlite3";
import {z} from "zod";
import {YOUTUBE_CHANNELS,isRecentBbcDiscovery,isYoutubeDiscoveryInRange,type YoutubeChannel,type YoutubeDateRange} from "./bbc-retention.js";
import {readDiscoveryRegistry} from "./discovery-registry.js";

const video=z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const channel=z.string().regex(/^UC[A-Za-z0-9_-]{22}$/);
export const youtubeAdmissionSchema=z.object({
 videoId:video,channelId:channel,expectedRevision:z.number().int().nonnegative(),
 enabled:z.boolean(),validUntil:z.iso.datetime({offset:true}),
 evidenceUrl:z.url().max(2048),evidence:z.string().trim().min(30).max(4000),
 scope:z.literal("private_audio_subtitle_learning")
}).strict();
export const youtubeAdmissionBatchSchema=z.object({entries:z.array(youtubeAdmissionSchema).min(1).max(25)}).strict();
type Grant={video_id:string;channel_id:string;source_id:string;revision:number;enabled:number;valid_until_ms:number;evidence_url:string;evidence:string;scope:string};
export type ProductionYoutubeChannel=YoutubeChannel&{policy?:{discovery:"today"|"rolling"|"evergreen";retentionDays:number;approvedVideoIds:string[]}};
const legacy=(id:unknown)=>YOUTUBE_CHANNELS.some(c=>c.enabled&&c.id===id);
const day=(now:number)=>new Date(now+8*3600000).toISOString().slice(0,10);
export function initYoutubeAdmission(db:Database.Database){
 db.exec(`
 CREATE TABLE IF NOT EXISTS coordinator_youtube_admission(
 video_id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,source_id TEXT NOT NULL,revision INTEGER NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),valid_until_ms INTEGER NOT NULL,evidence_url TEXT NOT NULL,
 evidence TEXT NOT NULL,scope TEXT NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_youtube_admission_audit(
 id INTEGER PRIMARY KEY,video_id TEXT NOT NULL,revision INTEGER NOT NULL,detail_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_youtube_daily_admission(
 job_id TEXT PRIMARY KEY,video_id TEXT UNIQUE NOT NULL,channel_id TEXT NOT NULL,source_id TEXT NOT NULL,
 day TEXT NOT NULL,created_at_ms INTEGER NOT NULL
 ) STRICT;
 CREATE INDEX IF NOT EXISTS coordinator_youtube_daily_channel ON coordinator_youtube_daily_admission(channel_id,day);
 `);
}
function lookup(db:Database.Database,id:string){return db.prepare("SELECT * FROM coordinator_youtube_admission WHERE video_id=?").get(id) as Grant|undefined;}
export function updateYoutubeAdmission(db:Database.Database,input:unknown,now=Date.now()){
 const req=youtubeAdmissionSchema.parse(input),url=new URL(req.evidenceUrl),expires=Date.parse(req.validUntil);
 if(url.protocol!=="https:"||url.username||url.password||url.hash||req.enabled&&expires<=now)throw Error("YOUTUBE_ADMISSION_EVIDENCE_INVALID");
 return db.transaction(()=>{
  const s=readDiscoveryRegistry(db).sources.find(x=>x.adapter==="youtube"&&x.channelId===req.channelId);
  if(!s||legacy(req.channelId))throw Error("YOUTUBE_ADMISSION_SOURCE_INVALID");
  if(req.enabled&&!s.enabled)throw Error("YOUTUBE_ADMISSION_SOURCE_DISABLED");
  const old=lookup(db,req.videoId);
  if((old?.revision??0)!==req.expectedRevision)throw Error("YOUTUBE_ADMISSION_REVISION_CONFLICT");
  if(old&&(old.channel_id!==req.channelId||old.source_id!==s.sourceId))throw Error("YOUTUBE_ADMISSION_IDENTITY_CONFLICT");
  const next={video_id:req.videoId,channel_id:req.channelId,source_id:s.sourceId,revision:req.expectedRevision+1,enabled:Number(req.enabled),valid_until_ms:expires,evidence_url:req.evidenceUrl,evidence:req.evidence,scope:req.scope};
  db.prepare("INSERT INTO coordinator_youtube_admission VALUES(@video_id,@channel_id,@source_id,@revision,@enabled,@valid_until_ms,@evidence_url,@evidence,@scope) ON CONFLICT(video_id) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,valid_until_ms=excluded.valid_until_ms,evidence_url=excluded.evidence_url,evidence=excluded.evidence").run(next);
  db.prepare("INSERT INTO coordinator_youtube_admission_audit(video_id,revision,detail_json,created_at_ms) VALUES(?,?,?,?)").run(req.videoId,next.revision,JSON.stringify(next),now);
  return next;
 }).immediate();
}
/** Apply one reviewed batch atomically; reuse the exact single-video checks. */
export function updateYoutubeAdmissionBatch(db:Database.Database,input:unknown,now=Date.now()){
 const {entries}=youtubeAdmissionBatchSchema.parse(input);
 if(new Set(entries.map(entry=>entry.videoId)).size!==entries.length)throw Error("YOUTUBE_ADMISSION_BATCH_DUPLICATE_INVALID");
 return db.transaction(()=>({entries:entries.map(entry=>updateYoutubeAdmission(db,entry,now))})).immediate();
}
export function listYoutubeAdmission(db:Database.Database){return db.prepare("SELECT * FROM coordinator_youtube_admission ORDER BY video_id LIMIT 500").all();}
export function productionYoutubeChannels(db:Database.Database,now=Date.now()):ProductionYoutubeChannel[]{
 const result:ProductionYoutubeChannel[]=[...YOUTUBE_CHANNELS];
 for(const s of readDiscoveryRegistry(db).sources){
  if(s.adapter!=="youtube"||!s.enabled||legacy(s.channelId))continue;
  const rows=db.prepare("SELECT video_id FROM coordinator_youtube_admission WHERE channel_id=? AND source_id=? AND enabled=1 AND valid_until_ms>? ORDER BY video_id LIMIT 500").all(s.channelId,s.sourceId,now) as Array<{video_id:string}>;
  if(rows.length)result.push({id:s.channelId,name:s.name,handle:s.handle,enabled:true,policy:{discovery:s.discovery,retentionDays:s.retentionDays,approvedVideoIds:rows.map(r=>r.video_id)}});
 }
 return result;
}
export function youtubeCandidateAllowed(c:ProductionYoutubeChannel,cp:Record<string,unknown>|undefined,videoId:string,now:number,days:number,range?:YoutubeDateRange){
 if(!c.enabled||cp?.source_channel_id!==c.id)return false;
 if(!c.policy)return range?isYoutubeDiscoveryInRange(cp,now,range):isRecentBbcDiscovery(cp,now,days);
 if(!c.policy.approvedVideoIds.includes(videoId)||["is_live","is_upcoming","post_live"].includes(String(cp.live_status)))return false;
 const stamp=typeof cp.published_at==="string"?Date.parse(cp.published_at):NaN;
 if(!Number.isFinite(stamp)||stamp>now+300000)return false;
 if(range)return isYoutubeDiscoveryInRange(cp,now,range,[c]);
 if(c.policy.discovery==="today")return day(stamp)===day(now);
 if(c.policy.discovery==="rolling")return stamp>=now-c.policy.retentionDays*86400000;
 return true;
}
export function activeYoutubeGrant(db:Database.Database,videoId:string,channelId:unknown,now:number){
 if(typeof channelId!=="string")return undefined;
 const g=lookup(db,videoId);
 if(!g||!g.enabled||g.valid_until_ms<=now||g.channel_id!==channelId)return undefined;
 const s=readDiscoveryRegistry(db).sources.find(x=>x.adapter==="youtube"&&x.enabled&&x.sourceId===g.source_id&&x.channelId===g.channel_id);
 return s?{grant:g,source:s}:undefined;
}
// Called only inside the job-creation immediate transaction. Survives job deletion.
export function reserveYoutubeAdmission(db:Database.Database,jobId:string,videoId:string,channelId:unknown,now:number){
 const a=activeYoutubeGrant(db,videoId,channelId,now);
 if(!a)return false;
 const prior=db.prepare("SELECT job_id FROM coordinator_youtube_daily_admission WHERE video_id=?").get(videoId);
 if(prior)return false;
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM coordinator_youtube_daily_admission WHERE channel_id=? AND day=?").get(channelId,day(now)) as {n:number};
 if(n>=a.source.dailyQuota)return false;
 db.prepare("INSERT INTO coordinator_youtube_daily_admission VALUES(?,?,?,?,?,?)").run(jobId,videoId,channelId,a.source.sourceId,day(now),now);
 return true;
}
export function youtubeJobAdmissionAllowed(db:Database.Database,jobId:string,videoId:string,channelId:unknown,now:number){
 const entry=db.prepare("SELECT video_id,channel_id FROM coordinator_youtube_daily_admission WHERE job_id=?").get(jobId) as {video_id:string;channel_id:string}|undefined;
 if(!entry)return channelId===undefined||legacy(channelId);
 return entry.video_id===videoId&&entry.channel_id===channelId&&Boolean(activeYoutubeGrant(db,videoId,channelId,now));
}
