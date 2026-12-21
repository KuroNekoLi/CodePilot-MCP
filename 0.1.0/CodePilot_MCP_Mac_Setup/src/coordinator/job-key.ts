/** YouTube IDs are case-sensitive; a raw 11-character ID may itself start with bbc-. */
export function bbcVideoId(key:string):string|undefined {
  if (/^[A-Za-z0-9_-]{11}$/.test(key)) return key;
  return /^bbc-([A-Za-z0-9_-]{11})$/.exec(key)?.[1];
}

export const JOB_KEY_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,159}|[-_][A-Za-z0-9_-]{10})$/;

/** Original-material jobs (yt_original_create) share the bbc-pipeline-v1
 * workflow but have no YouTube identity: job_key is orig-<script_sha256>
 * and the published material_id is orig_<first 16 hex of script_sha256>. */
export function originalScriptSha(key:string):string|undefined {
  return /^orig-([a-f0-9]{64})$/.exec(key)?.[1];
}
export function originalMaterialId(key:string):string|undefined {
  const sha=originalScriptSha(key);
  return sha?`orig_${sha.slice(0,16)}`:undefined;
}
type CheckpointLike=Record<string,unknown>|undefined|null;
const asObject=(v:unknown):Record<string,unknown>=>v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
/** True only for a well-formed original checkpoint whose provenance hashes
 * agree with the job key; a bare orig- prefix is never enough. */
export function isOriginalJob(jobKey:string,checkpoint:CheckpointLike):boolean {
  const sha=originalScriptSha(jobKey);
  if(!sha||!checkpoint||checkpoint.source_type!=="original")return false;
  const original=asObject(checkpoint.original),rights=asObject(original.rights);
  return original.script_sha256===sha
    &&typeof original.media_sha256==="string"&&/^[a-f0-9]{64}$/.test(original.media_sha256)
    &&original.material_id===`orig_${sha.slice(0,16)}`
    &&rights.script==="original"
    &&typeof rights.voice_license==="string"&&rights.voice_license.length>0
    &&!/unconfirmed|unknown|pending|none/i.test(rights.voice_license)
    &&typeof original.business_date==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(original.business_date);
}
export function taipeiDateString(now:number):string {
  return new Date(now+8*3600_000).toISOString().slice(0,10);
}
/** Original jobs are created for a Taipei business date; downstream work may
 * cross midnight, so claim/active checks accept a bounded recent window. */
export function originalBusinessDateInWindow(checkpoint:CheckpointLike,now:number,windowDays=7):boolean {
  const date=asObject(asObject(checkpoint).original).business_date;
  if(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date))return false;
  const today=taipeiDateString(now);
  const ageDays=(Date.parse(today+"T00:00:00Z")-Date.parse(date+"T00:00:00Z"))/86400_000;
  return Number.isInteger(ageDays)&&ageDays>=0&&ageDays<=windowDays;
}
