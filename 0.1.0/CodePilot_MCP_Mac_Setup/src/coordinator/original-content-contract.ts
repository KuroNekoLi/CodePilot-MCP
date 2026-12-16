import { z } from "zod";
import { createHash } from "node:crypto";
export const TTS_MODEL="gemini-3.8-flash-tts";
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const short=z.string().trim().min(1).max(500);
const source=z.object({url:z.url().refine(u=>new URL(u).protocol==="https:"&&!new URL(u).username&&!new URL(u).password),publisher:short,publishedAt:z.iso.datetime({offset:true}).optional(),retrievedAt:z.iso.datetime({offset:true}).optional(),evidence: z.string().trim().min(1).max(2000)}).strict().refine(s=>s.publishedAt!==undefined||s.retrievedAt!==undefined);
export const topicSchema=z.object({topicId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),title:short,sources:z.array(source).min(1).max(8),facts:z.array(z.object({id:short,text:short,sourceUrls:z.array(z.string()).min(1).max(8)}).strict()).min(1).max(20)}).strict().superRefine((t,ctx)=>{
 const urls=new Set(t.sources.map(s=>s.url));const ids=new Set(t.facts.map(f=>f.id));
 if(ids.size!==t.facts.length||t.facts.some(f=>f.sourceUrls.some(u=>!urls.has(u))))ctx.addIssue({code:"custom",message:"ORIGINAL_FACT_REFERENCE_INVALID"});
});
export const scriptSchema=z.object({level:z.enum(["A1","A2"]),title:short,factSha256:hash,turns:z.array(z.object({speaker:z.enum(["Alex","Maya"]),text:short,factIds:z.array(short).max(20)}).strict()).min(2).max(40)}).strict().superRefine((s,ctx)=>{
 if(new Set(s.turns.map(t=>t.speaker)).size!==2)ctx.addIssue({code:"custom",message:"ORIGINAL_TWO_SPEAKERS_REQUIRED"});
 const count=s.turns.reduce((a,t)=>a+t.text.split(/\s+/).length,0);
 if(count>(s.level==="A1"?220:420))ctx.addIssue({code:"custom",message:"ORIGINAL_WORD_BUDGET"});
 if(s.turns.some(t=>t.text.split(/[.!?]+/).some(v=>v.trim().split(/\s+/).length>(s.level==="A1"?20:30))))ctx.addIssue({code:"custom",message:"ORIGINAL_SENTENCE_BUDGET"});
});
export type Script=z.infer<typeof scriptSchema>;
export function ttsPayload(input:unknown){
 const s=scriptSchema.parse(input);
 return {contents:[{role:"user",parts:s.turns.map(t=>({text:t.text,speechMetadata:{speaker:t.speaker,style:"Natural, clear adult educational podcast conversation."}}))}],generationConfig:{responseModalities:["AUDIO"],speechConfig:{multiSpeakerVoiceConfig:{speakerVoiceConfigs:[{speaker:"Alex",voiceConfig:{voice:"Puck"}},{speaker:"Maya",voiceConfig:{voice:"Kore"}}]}}}};
}
export const generationRequestSchema=z.object({scriptSha256:hash,model:z.literal(TTS_MODEL),requestSha256:hash}).strict();
export const usageSchema=z.object({promptTokens:z.number().int().nonnegative().max(1000000),audioTokens:z.number().int().positive().max(1000000),textTokens:z.number().int().nonnegative().max(1000000),totalTokens:z.number().int().positive().max(3000000)}).strict();
export const generationCaptureSchema=z.object({requestSha256:hash,rawSha256:hash,usage:usageSchema}).strict();
export const generationResultSchema=generationCaptureSchema.extend({mediaSha256:hash}).strict();
export const sha256=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
export function canonicalHash(v:unknown):string{
 const ordered=(x:unknown):unknown=>Array.isArray(x)?x.map(ordered):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,ordered((x as Record<string,unknown>)[k])])):x;
 return sha256(Buffer.from(JSON.stringify(ordered(v))));
}
export function verifyScript(topic:unknown,script:unknown,factSha256:string,level:string){
 const t=topicSchema.parse(topic),s=scriptSchema.parse(script);
 const ids=new Set(t.facts.map(f=>f.id));
 if(s.level!==level||s.factSha256!==factSha256||s.turns.some(x=>x.factIds.some(id=>!ids.has(id)))||!s.turns.some(x=>x.factIds.length))throw Error("ORIGINAL_SCRIPT_FACT_MISMATCH");
 return s;
}
