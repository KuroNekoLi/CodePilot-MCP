export const BBC_RETENTION_MS=168*60*60*1000;
export const BBC_CHANNEL_ID="UC16niRr50-MSBwiO3YDb3RA";
export function isRecentBbcDiscovery(checkpoint:Record<string,unknown>|undefined,now:number):boolean{
  const date=checkpoint?.published_at;
  if(typeof date!=="string"||checkpoint?.source_channel_id!==BBC_CHANNEL_ID)return false;
  const timestamp=Date.parse(date);
  return Number.isFinite(timestamp)&&timestamp>=now-BBC_RETENTION_MS&&timestamp<=now+60*60*1000;
}
