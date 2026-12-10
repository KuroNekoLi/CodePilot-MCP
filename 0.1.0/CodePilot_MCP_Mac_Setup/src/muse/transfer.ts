import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const hash=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const integer=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ticketSchema=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("skill"),name:z.string().max(250),sha256:hash,exp:integer}),
  z.strictObject({kind:z.literal("artifact"),method:z.enum(["GET","PUT"]),job_id:id,sha256:hash,size_bytes:integer.max(256*1024*1024),fencing_token:integer.positive(),agent_slot:z.number().int().min(1).max(5),exp:integer}),
]);
export type Ticket=z.infer<typeof ticketSchema>;
export const sha=(value:Buffer|string)=>createHash("sha256").update(value).digest("hex");
export function signTicket(ticket:Ticket,key:string){
  const data=Buffer.from(JSON.stringify(ticketSchema.parse(ticket))).toString("base64url");
  return data+"."+createHmac("sha256",key).update("muse-transfer-v1:"+data).digest("base64url");
}
export function verifyTicket(value:string,key:string,now=Date.now()):Ticket{
  if(value.length>2048||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value))throw Error("MUSE_TICKET_INVALID");
  const [body,signature]=value.split(".") as [string,string];
  const expected=createHmac("sha256",key).update("muse-transfer-v1:"+body).digest();
  if(Buffer.from(signature,"base64url").toString("base64url")!==signature||!timingSafeEqual(Buffer.from(signature,"base64url"),expected))throw Error("MUSE_TICKET_INVALID");
  const ticket=ticketSchema.parse(JSON.parse(Buffer.from(body,"base64url").toString("utf8")));
  if(ticket.exp<=now||ticket.exp>now+10*60_000)throw Error("MUSE_TICKET_EXPIRED");
  return ticket;
}
const kit="skills/learning-content/chatgpt-learning-kit/";
const kitNames=["PROMPT.md","README.md","SKILL.md","candidate-contract.json","engine.cjs","engine.compiled.js","examples/batch_samples.json","learning-v1.schema.json","learning_kit.py"];
const extra=["skills/bbc-news-pipeline/SKILL.md","skills/bbc-news-pipeline/MUSE.md","skills/youtube-download/SKILL.md","skills/learning-content/WORKFLOW.md","docs/BBC_PIPELINE_V3.md","docs/BBC_QUALITY_POLICY_V2.md",kit+"BUILD-MANIFEST.json"];
export function loadSkillBundle(root:string){
  const manifest=JSON.parse(readFileSync(join(root,kit+"BUILD-MANIFEST.json"),"utf8")) as {kitVersion:string;distributionVersion:string;distributionSha256:Record<string,string>};
  const files=new Map<string,{bytes:Buffer;sha256:string}>();
  for(const name of [...extra,...kitNames.map(n=>kit+n)]){
    const bytes=readFileSync(join(root,name));
    if(bytes.length>2*1024*1024)throw Error("MUSE_SKILL_SIZE_LIMIT");
    const digest=sha(bytes);
    if(kitNames.includes(name.slice(kit.length))&&digest!==manifest.distributionSha256[name.slice(kit.length)])throw Error("MUSE_KIT_INTEGRITY_FAILED");
    files.set(name,{bytes,sha256:digest});
  }
  const entries=Array.from(files,([name,v])=>({name,sha256:v.sha256,size_bytes:v.bytes.length}));
  return {files,entries,version:sha(JSON.stringify(entries)),kit_version:manifest.kitVersion,distribution_version:manifest.distributionVersion};
}
