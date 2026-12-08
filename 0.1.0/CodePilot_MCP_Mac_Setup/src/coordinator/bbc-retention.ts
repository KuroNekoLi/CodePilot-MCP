export const DEFAULT_YOUTUBE_DISCOVERY_DAYS=3;
export function youtubeDiscoveryDays(raw:unknown=process.env.YOUTUBE_DISCOVERY_DAYS??DEFAULT_YOUTUBE_DISCOVERY_DAYS):number{
  const n=typeof raw==="number"?raw:typeof raw==="string"&&/^[0-9]+$/.test(raw)?Number(raw):NaN;
  if(!Number.isSafeInteger(n)||n<1||n>30)throw Error("YOUTUBE_DISCOVERY_DAYS_INVALID");
  return n;
}
export function youtubeDiscoveryPolicy(days:unknown=youtubeDiscoveryDays()){
  return {version:1,retention_days:youtubeDiscoveryDays(days)};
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
