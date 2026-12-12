import { createHash } from "node:crypto";
import { validateBbcSrt } from "../workflows/bbc-quality.js";
export type ContentRef = {scope:"platform";ownerId:null;materialId:string;releaseId:string} |
  {scope:"private";ownerId:string;materialId:string;releaseId:string};
export type Descriptor={slot:string;kind:string;sha256:string;byteLength:number;mediaType:string;schemaVersion:number};
export type Occurrence={lemma:string;segmentId:string;startMs:number;endMs:number};
export const digest=(v:string|Uint8Array)=>createHash("sha256").update(v).digest("hex");
const id=/^[A-Za-z0-9_-]{1,128}$/;
const key=/^[a-z][a-z0-9_-]{0,63}$/;
const word=/^[a-z]+(?:'[a-z]+)*$/;
const sha=/^[a-f0-9]{64}$/;
const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
export function canonicalContentManifest(ref:ContentRef,title:string,artifacts:Descriptor[]){
  if(!id.test(ref.materialId)||!id.test(ref.releaseId)||
    !(ref.scope==="platform"&&ref.ownerId===null||ref.scope==="private"&&typeof ref.ownerId==="string"&&id.test(ref.ownerId))||
    !title.trim()||title.length>1024||artifacts.length<1||artifacts.length>128||
    new Set(artifacts.map(a=>a.slot)).size!==artifacts.length)throw Error("CONTENT_MANIFEST_INVALID");
  const ordered=[...artifacts].sort((a,b)=>cmp(a.slot,b.slot)).map(a=>{
    if(!key.test(a.slot)||!key.test(a.kind)||!sha.test(a.sha256)||!Number.isSafeInteger(a.byteLength)||a.byteLength<1||
       !Number.isSafeInteger(a.schemaVersion)||a.schemaVersion<1||! /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(a.mediaType))throw Error("CONTENT_ARTIFACT_INVALID");
    return {slot:a.slot,kind:a.kind,sha256:a.sha256,byteLength:a.byteLength,mediaType:a.mediaType,schemaVersion:a.schemaVersion};
  });
  return JSON.stringify({schemaVersion:1,scope:ref.scope,ownerId:ref.ownerId,materialId:ref.materialId,releaseId:ref.releaseId,title,artifacts:ordered});
}
/** Versioned, deterministic conservative English token mapping. Explicit
 * reviewed aliases only; no inferred stemming or translation-text matches. */
export function buildOccurrenceArtifact(input:{subtitle:Buffer;expectedSha256:string;aliases?:Readonly<Record<string,string>>;nonEnglish?:number[]}){
  if(input.subtitle.length>2*1024*1024||digest(input.subtitle)!==input.expectedSha256)throw Error("CONTENT_TRANSCRIPT_HASH_OR_SIZE");
  const text=new TextDecoder("utf-8",{fatal:true}).decode(input.subtitle);
  const parsed=validateBbcSrt(text,undefined,input.nonEnglish??[]);
  if(!parsed.ok)throw Error("CONTENT_TRANSCRIPT_INVALID");
  const aliases=input.aliases??{};
  for(const [a,b] of Object.entries(aliases))if(!word.test(a)||!word.test(b)||a.length>128||b.length>128)throw Error("CONTENT_ALIAS_INVALID");
  const postings:Occurrence[]=[];
  for(const cue of parsed.cues){
    if(input.nonEnglish?.includes(cue.index))continue;
    const lines=cue.text.split("\n");
    const split=lines.findIndex(line=>/[\u3400-\u9fff\uf900-\ufaff]/u.test(line));
    if(split<1||lines.slice(split).some(line=>!/[\u3400-\u9fff\uf900-\ufaff]/u.test(line)))throw Error("CONTENT_CUE_PROJECTION_AMBIGUOUS");
    const english=lines.slice(0,split).join(" ").replace(/<\/?(?:b|i|u)>/gi,"").replace(/’/g,"'");
    const lemmas=new Set<string>();
    for(const match of english.matchAll(/[\p{L}\p{N}']+/gu)){
      const surface=match[0].toLowerCase().replace(/^'+|'+$/g,"");
      if(word.test(surface)&&surface.length<=128)lemmas.add(Object.hasOwn(aliases,surface)?aliases[surface]!:surface);
    }
    const segmentId="cue-"+cue.index;
    for(const lemma of lemmas)postings.push({lemma,segmentId,startMs:cue.start_ms,endMs:cue.end_ms});
    if(postings.length>100_000)throw Error("CONTENT_INDEX_LIMIT");
  }
  postings.sort((a,b)=>cmp(a.lemma,b.lemma)||cmp(a.segmentId,b.segmentId));
  const aliasEntries=Object.entries(aliases).sort(([a],[b])=>cmp(a,b));
  const bytes=Buffer.from(JSON.stringify({schemaVersion:1,algorithm:"english-token-v1",aliasSha256:digest(JSON.stringify(aliasEntries)),transcriptSha256:input.expectedSha256,postings}));
  if(bytes.length>12*1024*1024)throw Error("CONTENT_INDEX_BYTE_LIMIT");
  return {bytes,descriptor:{slot:"occurrence-en",kind:"occurrence",sha256:digest(bytes),byteLength:bytes.length,mediaType:"application/json",schemaVersion:1} satisfies Descriptor,postings};
}
export function prepareContentCandidate(input:{ref:ContentRef;title:string;subtitle:Buffer;subtitleSha256:string;artifacts:Descriptor[];aliases?:Readonly<Record<string,string>>;nonEnglish?:number[]}){
  const index=buildOccurrenceArtifact({subtitle:input.subtitle,expectedSha256:input.subtitleSha256,...(input.aliases?{aliases:input.aliases}:{}),...(input.nonEnglish?{nonEnglish:input.nonEnglish}:{})});
  const transcript:Descriptor={slot:"transcript-en",kind:"transcript",sha256:input.subtitleSha256,byteLength:input.subtitle.length,mediaType:"text/plain",schemaVersion:1};
  const manifestJson=canonicalContentManifest(input.ref,input.title,[...input.artifacts,transcript,index.descriptor]);
  return {manifestJson,manifestSha256:digest(manifestJson),indexJson:index.bytes.toString("utf8"),indexSha256:index.descriptor.sha256};
}
