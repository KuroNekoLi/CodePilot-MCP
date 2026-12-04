import {getApprovedProject,resolveProjectFilePath} from "../workspace/registry.js";
import {memoryRevision} from "./retrieval/revision.js";
import {graphMetadata} from "./code-intelligence.js";
import {connectSerena} from "../adapters/serena.js";
import {findLocalSyntaxSymbol} from "../adapters/local-symbol.js";
import {findReferenceLeads} from "../adapters/reference-leads.js";
import {sourceSearch} from "../adapters/source-search.js";
import {currentTrustSignal} from "../trust/manager.js";
import {stat} from "node:fs/promises";
import {scrubMemoryText} from "./retrieval/redaction.js";
import {stampOf,checkEvidencePath} from "./evidence/files.js";
function reason(e:unknown){return e instanceof Error&&/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:"PROVIDER_UNAVAILABLE";}
async function scope(id:string,path:string){checkEvidencePath(path);const f=await resolveProjectFilePath(id,path);checkEvidencePath(f.normalized);return f;}
function validateSymbol(s:string){if(!s.trim()||s.length>300||/[\x00-\x1f\x7f]/.test(s)||scrubMemoryText(s)!==s)throw Error("INVALID_CODE_INTELLIGENCE_INPUT");}
async function snapshot(id:string,path:string){const f=await scope(id,path);return {...f,stamp:stampOf(await stat(f.realFile,{bigint:true}))};}
async function verifyFile(id:string,path:string,before:Awaited<ReturnType<typeof snapshot>>){const after=await snapshot(id,path);if(after.realFile!==before.realFile||after.stamp!==before.stamp||after.project.approval_id!==before.project.approval_id)throw Error("CODE_INTELLIGENCE_SOURCE_CHANGED");}
async function check(id:string,p:Awaited<ReturnType<typeof getApprovedProject>>,rev:ReturnType<typeof memoryRevision>){
 currentTrustSignal()?.throwIfAborted();
 const now=await getApprovedProject(id);
 if(now.approval_id!==p.approval_id||now.canonical_root!==p.canonical_root||JSON.stringify(memoryRevision(now.canonical_root))!==JSON.stringify(rev))throw Error("CODE_INTELLIGENCE_SNAPSHOT_CHANGED");
}
function decode(raw:unknown):unknown{return raw&&typeof raw==="object"&&"result" in raw&&typeof raw.result==="string"?JSON.parse(raw.result):raw;}
export async function codeIntelligenceHealth(id:string,probe?:{path:string;symbol:string}){
 const p=await getApprovedProject(id),rev=memoryRevision(p.canonical_root);
 if(probe)validateSymbol(probe.symbol);
 const before=probe?await snapshot(id,probe.path):undefined;
 let serena:Record<string,unknown>={configured:Boolean(process.env.CODEPILOT_SERENA_COMMAND),state:process.env.CODEPILOT_SERENA_COMMAND?"configured_not_probed":"not_configured"};
 if(probe&&serena.configured){
  const start=performance.now();let adapter:Awaited<ReturnType<typeof connectSerena>>|undefined;
  try{
   adapter=await connectSerena(id,5000);
   const result=decode(await adapter.findSymbol(probe.symbol,before!.normalized,8000));
   const matched=Array.isArray(result)&&result.some(x=>x&&x.relative_path===before!.normalized&&typeof x.name_path==="string"&&(x.name_path===probe.symbol||x.name_path.endsWith("/"+probe.symbol)));
   serena={configured:true,state:matched?"read_probe_pass":"read_probe_unconfirmed",elapsed_ms:Math.round(performance.now()-start)};
  }catch(e){currentTrustSignal()?.throwIfAborted();serena={configured:true,state:"unavailable",reason:reason(e),elapsed_ms:Math.round(performance.now()-start)};}
  finally{await adapter?.close();}
 }
 const graph=await graphMetadata(p.canonical_root,rev);await check(id,p,rev);if(probe&&before)await verifyFile(id,probe.path,before);
 return {revision:rev,managed_serena:serena,standalone_serena:"host_not_probed",gitnexus:{metadata:graph,standalone_mcp:"host_not_probed",state:graph.state==="revision_match_unverified"?"probe_required":"not_current"},usable_as_current_fact:false};
}
/** Explicit managed lookup, not a substitute for a standalone host MCP. */
export async function codeIntelligenceLookup(id:string,kind:"symbol"|"references",symbol:string,path:string){
 validateSymbol(symbol);
 const file=await snapshot(id,path),rev=memoryRevision(file.project.canonical_root);
 const attempts:Array<{provider:string;state:string;reason?:string}>=[];
 const finish=async(provider:string,data:unknown)=>{
  await check(id,file.project,rev);await verifyFile(id,path,file);
  return {provider,attempts,data,revision:rev,usable_as_current_fact:false};
 };
 if(/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i.test(path)){
  const native=kind==="symbol"?await findLocalSyntaxSymbol(id,symbol,path):await findReferenceLeads(id,symbol,path);
  attempts.push({provider:"native",state:native?"returned":"no_match"});
  if(native)return finish(native.provider,native);
 }
 let adapter:Awaited<ReturnType<typeof connectSerena>>|undefined;
 try{
  adapter=await connectSerena(id,5000);
  const data=kind==="symbol"?await adapter.findSymbol(symbol,file.normalized,8000):await adapter.findReferences(symbol,file.normalized,true,8000);
  const result=decode(data);
  if((Array.isArray(result)&&result.length===0)||(result&&typeof result==="object"&&"references" in result&&Array.isArray(result.references)&&result.references.length===0))attempts.push({provider:"managed_serena",state:"no_match"});
  else {attempts.push({provider:"managed_serena",state:"returned"});return await finish("managed_serena",data);}
 }catch(e){currentTrustSignal()?.throwIfAborted();const code=reason(e);if(/SCOPE|APPROVAL|DENIED|SNAPSHOT_CHANGED|SOURCE_CHANGED|CANCELLED/.test(code))throw e;attempts.push({provider:"managed_serena",state:"unavailable",reason:code});}
 finally{await adapter?.close();}
 const leads=await sourceSearch(id,symbol.split("/").at(-1)??symbol,"",20,"");
 attempts.push({provider:leads.provider,state:"candidate_only"});
 return finish(leads.provider,leads);
}
