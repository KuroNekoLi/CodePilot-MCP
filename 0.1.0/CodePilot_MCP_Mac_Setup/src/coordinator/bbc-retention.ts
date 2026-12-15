export const DEFAULT_YOUTUBE_DISCOVERY_DAYS=3;
export function youtubeDiscoveryDays(raw:unknown=process.env.YOUTUBE_DISCOVERY_DAYS??DEFAULT_YOUTUBE_DISCOVERY_DAYS):number{
  const n=typeof raw==="number"?raw:typeof raw==="string"&&/^[0-9]+$/.test(raw)?Number(raw):NaN;
  if(!Number.isSafeInteger(n)||n<1||n>30)throw Error("YOUTUBE_DISCOVERY_DAYS_INVALID");
  return n;
}
export function youtubeDiscoveryPolicy(days:unknown=youtubeDiscoveryDays()){
  return {version:1,retention_days:youtubeDiscoveryDays(days),date_range_version:1};
}
export const BBC_CHANNEL_ID="UC16niRr50-MSBwiO3YDb3RA";
export type YoutubeChannel={id:string;handle:string;name:string;enabled:boolean};
export const YOUTUBE_CHANNELS:readonly YoutubeChannel[]=[
  {id:BBC_CHANNEL_ID,handle:"@BBCNews",name:"BBC News",enabled:true},
  {id:"UCIALMKvObZNtJ6AmdCLP7Lg",handle:"@markets",name:"Bloomberg Television",enabled:true},
  {id:"UCK7tptUDHh-RYDsdxO1-5QQ",handle:"@wsj",name:"The Wall Street Journal",enabled:true},
  {id:"UCupvZG-5ko_eiXAupbDfxWw",handle:"@CNN",name:"CNN",enabled:true},
];
export function isRecentBbcDiscovery(checkpoint:Record<string,unknown>|undefined,now:number,days=youtubeDiscoveryDays()):boolean{
  const date=checkpoint?.published_at;
  const channel=YOUTUBE_CHANNELS.find(x=>x.enabled&&x.id===checkpoint?.source_channel_id);
  if(typeof date!=="string"||!channel)return false;
  if(checkpoint?.live_status==="is_live"||checkpoint?.live_status==="is_upcoming"||checkpoint?.live_status==="post_live")return false;
  const timestamp=Date.parse(date);
  return Number.isFinite(timestamp)&&timestamp>=now-youtubeDiscoveryDays(days)*86400000&&timestamp<=now+60*60*1000;
}


// Calendar dates are inclusive in Asia/Taipei, independent of host timezone.
export type YoutubeDateRange={start_date:string;end_date:string};
const DAY=86400000,TAIPEI_OFFSET=8*3600000;
function taipeiDay(now:number){return new Date(now+TAIPEI_OFFSET).toISOString().slice(0,10);}
function dayStart(day:string):number{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error("COORDINATOR_DATE_RANGE_INVALID");
  const utc=Date.parse(day+"T00:00:00Z");
  if(!Number.isFinite(utc)||new Date(utc).toISOString().slice(0,10)!==day)throw Error("COORDINATOR_DATE_RANGE_INVALID");
  return utc-TAIPEI_OFFSET;
}
export function youtubeDateBounds(range:YoutubeDateRange,now:number){
  const from=dayStart(range.start_date),until=dayStart(range.end_date)+DAY;
  if(from>=until||until-from>31*DAY||range.end_date>taipeiDay(now))throw Error("COORDINATOR_DATE_RANGE_INVALID");
  return {from,until};
}
export function resolveYoutubeDateRange(mode:"today"|"yesterday"|"range",start:string|undefined,end:string|undefined,now=Date.now()):YoutubeDateRange{
  if(mode!=="range"&&(start!==undefined||end!==undefined))throw Error("COORDINATOR_DATE_RANGE_INVALID");
  const day=taipeiDay(now-(mode==="yesterday"?DAY:0));
  const range=mode==="range"?{start_date:start??"",end_date:end??""}:{start_date:day,end_date:day};
  youtubeDateBounds(range,now);return range;
}
export function isYoutubeDiscoveryInRange(checkpoint:Record<string,unknown>|undefined,now:number,range:YoutubeDateRange,channels:readonly YoutubeChannel[]=YOUTUBE_CHANNELS):boolean{
  const {from,until}=youtubeDateBounds(range,now);
  const channel=channels.some(c=>c.enabled&&c.id===checkpoint?.source_channel_id);
  const date=checkpoint?.published_at;
  if(!channel||typeof date!=="string"||["is_live","is_upcoming","post_live"].includes(String(checkpoint?.live_status)))return false;
  const stamp=Date.parse(date);
  return Number.isFinite(stamp)&&stamp>=from&&stamp<until&&stamp<=now+3600000;
}
