const HASH = /^[a-f0-9]{64}$/;
const obj = (v:unknown):Record<string,any> => v && typeof v==="object" && !Array.isArray(v) ? v as Record<string,any> : {};
const requireHash = (v:unknown):string => {if(typeof v!=="string"||!HASH.test(v))throw Error("BBC_V3_HASH_REQUIRED");return v;};

/** Apply evidence-bound edits to a copy; the source ASR artifact remains immutable. */
export function applyTranscriptCorrections(candidate:Record<string,any>,corrections:Record<string,any>,candidateSha:string){
  requireHash(candidateSha);
  if(candidate.schema!=="bbc-full-asr-summary-v3"||!Array.isArray(candidate.segments)||!candidate.segments.length||candidate.decoded_coverage!=="full"||!HASH.test(String(candidate.media_sha256)))throw Error("BBC_ASR_CANDIDATE_INVALID");
  if(corrections.schema!=="bbc-transcript-corrections-v1"||corrections.original_artifact_sha256!==candidateSha||corrections.media_sha256!==candidate.media_sha256||!Array.isArray(corrections.corrections)||!corrections.corrections.length)throw Error("BBC_ASR_CORRECTION_DEPENDENCY_MISMATCH");
  const seen=new Set<number>(),rows=corrections.corrections as Array<Record<string,any>>;
  const segments=candidate.segments.map((raw:unknown,index:number)=>({...obj(raw)}));
  for(const row of rows){
    const id=String(row.segment_id??""),i=/^segment:(0|[1-9]\d*)$/.test(id)?Number(id.slice(8)):NaN,original=segments[i];
    if(!Number.isSafeInteger(i)||i<0||!original||seen.has(i)||row.original_text!==original.text||typeof row.corrected_text!=="string"||!row.corrected_text.trim()||row.corrected_text.length>2000||row.corrected_text===original.text||typeof row.reason!=="string"||row.reason.trim().length<12||row.reason.length>2000||!Array.isArray(row.evidence)||!row.evidence.length)throw Error("BBC_ASR_CORRECTION_ROW_INVALID");
    seen.add(i);
    for(const e0 of row.evidence){const e=obj(e0);if(!["official_caption","video_title","proper_noun","original_audio","other"].includes(e.type)||typeof e.reference!=="string"||!e.reference.trim()||e.reference.length>1000||typeof e.observation!=="string"||e.observation.trim().length<8||e.observation.length>2000)throw Error("BBC_ASR_CORRECTION_EVIDENCE_INVALID");}
    segments[i]={...original,text:row.corrected_text};
  }
  return {schema:"bbc-full-asr-corrected-v1",media_sha256:candidate.media_sha256,duration_ms:candidate.duration_ms,windows:candidate.windows,segments,decoded_coverage:"full",limitations:candidate.limitations,original_artifact_sha256:candidateSha,corrections};
}

