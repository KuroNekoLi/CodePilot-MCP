import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const MFA_VERSION = "3.3.7";
const interval = z.tuple([z.number().finite().nonnegative(),z.number().finite().positive(),z.string()]);
const mfaOutput = z.object({tiers:z.record(z.string(),z.object({entries:z.array(interval).max(20000)}))});
const wordSchema=z.object({word:z.string().min(1),start_ms:z.number().int().nonnegative(),end_ms:z.number().int().positive()}).strict();
export const forcedSummarySchema=z.object({
 schema:z.literal("original-forced-alignment-v1"),engine:z.literal("montreal-forced-aligner"),
 engineVersion:z.literal(MFA_VERSION),media_sha256:hash,script_sha256:hash,
 acousticModelSha256:hash,dictionarySha256:hash,duration_ms:z.number().int().positive().max(600000),
 quality:z.literal("structural-only"),words:z.array(wordSchema).min(1).max(3000),
 segments:z.array(z.object({start_ms:z.number().int().nonnegative(),end_ms:z.number().int().positive(),text:z.string().min(1)}).strict()).min(2).max(40)
}).strict();
type ForcedSummary=z.infer<typeof forcedSummarySchema>;
// Conservative normalization: reject unresolved numbers, non-English symbols and OOV
// rather than inventing a pronunciation or silently dropping a spoken token.
function tokens(text:string):string[]{
 const value=text.toLowerCase().replace(/[\u2018\u2019]/g,"'").replace(/[-\u2010-\u2015]/g," ");
 if(/[\d]/.test(value))throw Error("ORIGINAL_ALIGNMENT_NUMBER_REVIEW_REQUIRED");
 const cleaned=value.replace(/[.,!?;:"()[\]']/g,m=>m==="'"?m:" ").trim();
 if(!/^[a-z' ]+(?:\s+[a-z' ]+)*$/.test(cleaned))throw Error("ORIGINAL_ALIGNMENT_TEXT_REVIEW_REQUIRED");
 return cleaned.split(/\s+/).map(w=>w.replace(/^'+|'+$/g,"")).filter(Boolean);
}
export function parseMfaAlignment(raw:unknown,turns:readonly {text:string}[],durationMs:number,provenance:{media_sha256:string;script_sha256:string;acousticModelSha256:string;dictionarySha256:string}):ForcedSummary{
 const parsed=mfaOutput.parse(raw), tiers=Object.entries(parsed.tiers).filter(([k])=>k==="words"||k.endsWith(" - words"));
 if(tiers.length!==1)throw Error("ORIGINAL_ALIGNMENT_WORD_TIER_REQUIRED");
 const expected=turns.flatMap(t=>tokens(t.text));
 const aligned=tiers[0]![1].entries.filter(([, ,label])=>label.trim()!=="");
 if(aligned.length!==expected.length)throw Error("ORIGINAL_ALIGNMENT_WORD_COUNT");
 const words=aligned.map(([a,b,label],i)=>{
  const normalized=tokens(label);
  const start_ms=Math.round(a*1000),end_ms=Math.round(b*1000);
  if(normalized.length!==1||normalized[0]!==expected[i]||end_ms-start_ms<30||end_ms-start_ms>2000||end_ms>durationMs)throw Error("ORIGINAL_ALIGNMENT_WORD_REVIEW_REQUIRED");
  return {word:expected[i]!,start_ms,end_ms};
 });
 if(!words.length||words[0]!.start_ms>3000||durationMs-words.at(-1)!.end_ms>3000||words.some((w,i)=>i>0&&(w.start_ms<words[i-1]!.end_ms||w.start_ms-words[i-1]!.end_ms>3000)))throw Error("ORIGINAL_ALIGNMENT_TIMING_REVIEW_REQUIRED");
 let offset=0;
 const segments=turns.map(t=>{
  const n=tokens(t.text).length,first=words[offset],last=words[offset+n-1];offset+=n;
  if(!first||!last||last.end_ms-first.start_ms<150)throw Error("ORIGINAL_ALIGNMENT_TURN_REVIEW_REQUIRED");
  return {start_ms:first.start_ms,end_ms:last.end_ms,text:t.text};
 });
 return forcedSummarySchema.parse({schema:"original-forced-alignment-v1",engine:"montreal-forced-aligner",engineVersion:MFA_VERSION,...provenance,duration_ms:durationMs,quality:"structural-only",words,segments});
}
async function fileHash(path:string){
 const h=createHash("sha256");for await(const chunk of createReadStream(path))h.update(chunk);return h.digest("hex");
}
function cleanEnv(env:NodeJS.ProcessEnv){
 return Object.fromEntries(Object.entries(env).filter(([key])=>!/token|secret|password|api.?key|authorization|google_application_credentials/i.test(key)));
}
export async function verifyMfaConfig(env:NodeJS.ProcessEnv=process.env){
 const mfa=env.ORIGINAL_MFA_PATH??"mfa",model=env.ORIGINAL_MFA_ACOUSTIC_MODEL??"",dictionary=env.ORIGINAL_MFA_DICTIONARY??"";
 const acousticModelSha256=hash.parse(env.ORIGINAL_MFA_ACOUSTIC_SHA256),dictionarySha256=hash.parse(env.ORIGINAL_MFA_DICTIONARY_SHA256);
 if(!isAbsolute(model)||!isAbsolute(dictionary)||!(await stat(model)).isFile()||!(await stat(dictionary)).isFile())throw Error("ORIGINAL_MFA_MODEL_REQUIRED");
 if(await fileHash(model)!==acousticModelSha256||await fileHash(dictionary)!==dictionarySha256)throw Error("ORIGINAL_MFA_MODEL_HASH_MISMATCH");
 const result=await exec(mfa,["version"],{env:cleanEnv(env),timeout:20000,maxBuffer:65536,windowsHide:true});
 if(!result.stdout.trim().split(/\s+/).includes(MFA_VERSION))throw Error("ORIGINAL_MFA_VERSION_MISMATCH");
 return {mfa,model,dictionary,acousticModelSha256,dictionarySha256};
}
export async function forceAlignOriginal(media:string,dir:string,turns:readonly {text:string}[],mediaHash:string,scriptHash:string,signal:AbortSignal){
 const config=await verifyMfaConfig(),env=cleanEnv(process.env);
 const wav=join(dir,"alignment.wav"),text=join(dir,"alignment.txt"),output=join(dir,"mfa.json");
 const opts={env,signal,timeout:180000,maxBuffer:1024*1024,windowsHide:true};
 const probe=await exec(process.env.FFPROBE_PATH??"ffprobe",["-v","error","-show_entries","format=duration","-of","default=noprint_wrappers=1:nokey=1",media],opts);
 const durationMs=Math.round(Number(probe.stdout.trim())*1000);
 if(!Number.isSafeInteger(durationMs)||durationMs<150||durationMs>600000)throw Error("ORIGINAL_ALIGNMENT_DURATION_INVALID");
 await exec(process.env.FFMPEG_PATH??"ffmpeg",["-nostdin","-v","error","-xerror","-protocol_whitelist","file,pipe","-i",media,"-ac","1","-ar","16000","-c:a","pcm_s16le","-n",wav],opts);
 await writeFile(text,turns.map(t=>tokens(t.text).join(" ")).join(" "),{flag:"wx",mode:0o600});
 await exec(config.mfa,["align_one",wav,text,config.dictionary,config.model,output,"--output_format","json","--temporary_directory",join(dir,"mfa-temp"),"--num_jobs","1","--no_use_mp","--no_tokenization"],opts);
 return parseMfaAlignment(JSON.parse(await readFile(output,"utf8")),turns,durationMs,{media_sha256:mediaHash,script_sha256:scriptHash,acousticModelSha256:config.acousticModelSha256,dictionarySha256:config.dictionarySha256});
}
