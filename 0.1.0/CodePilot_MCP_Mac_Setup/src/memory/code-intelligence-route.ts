import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,realpath,stat} from "node:fs/promises";
import {extname} from "node:path";
import {runOwnedProcess} from "../trust/process.js";
import {centralTrust,currentTrustSignal} from "../trust/manager.js";
import {getApprovedProject,resolveProjectFilePath} from "../workspace/registry.js";
import {sourceSearch} from "../adapters/source-search.js";
import {graphMetadata} from "./code-intelligence.js";
import {knowledgeGuidance} from "./knowledge-guidance.js";
import {graphGroup,readGraphRoutingConfig,type GraphMember,type GraphRoutingConfig} from "./graph-routing-config.js";
import {memoryRevision} from "./retrieval/revision.js";
import {scrubMemoryText} from "./retrieval/redaction.js";
import {checkEvidencePath,fingerprintFile,stampOf} from "./evidence/files.js";

type Intent="call_chain"|"impact"|"enterprise_trace";
type Anchor={project_id:string;symbol:string;path:string};
type Request={project_id:string;intent:Intent;query:string;anchors?:Anchor[]};
type Project=Awaited<ReturnType<typeof getApprovedProject>>;
const codeExtensions=new Set([".java",".kt",".ts",".tsx",".js",".jsx",".py",".go",".rs",".cs",".cpp",".c",".h",".dart"]);
function cleanText(s:unknown,max:number):s is string{return typeof s==="string"&&s.length>0&&s.length<=max&&!/[\x00-\x1f\x7f]/.test(s)&&scrubMemoryText(s)===s;}
function errorCode(e:unknown){return e instanceof Error&&/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:"GRAPH_PROVIDER_UNAVAILABLE";}
function object(v:unknown):Record<string,any>{return v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,any>:{};}
function queryText(s:string,max:number){if(!cleanText(s,max)||s.trim().startsWith("-")||!s.trim())throw Error("INVALID_GRAPH_QUERY");return s.trim();}
async function hashFile(path:string,max:number,signal:AbortSignal){
 if(await realpath(path)!==path)throw Error("GRAPH_ARTIFACT_PATH_UNSAFE");
 const before=await lstat(path,{bigint:true});if(!before.isFile()||before.size>BigInt(max))throw Error("GRAPH_ARTIFACT_UNSAFE");
 const hash=createHash("sha256");
 for await(const chunk of createReadStream(path,{signal}))hash.update(chunk);
 if(stampOf(before)!==stampOf(await lstat(path,{bigint:true})))throw Error("GRAPH_ARTIFACT_CHANGED");
 return hash.digest("hex");
}
function signalFor(timeout:number){const own=AbortSignal.timeout(timeout),trust=currentTrustSignal();return trust?AbortSignal.any([trust,own]):own;}
const env={GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1",GITNEXUS_LBUG_EXTENSION_INSTALL:"load-only",GITNEXUS_DISABLE_TELEMETRY:"1",GITNEXUS_EMBEDDING_URL:"",GITNEXUS_EMBEDDING_MODEL:""};
async function git(p:Project,args:string[],signal:AbortSignal){
 const r=await runOwnedProcess("git",["-C",p.canonical_root,...args],{cwd:p.canonical_root,signal,timeout:5000,maxBytes:1024*1024,env});
 if(r.exit_code!==0)throw Error("GRAPH_GIT_CHECK_FAILED");return r.stdout.trim();
}
async function invoke(p:Project,c:GraphRoutingConfig,args:string[],signal:AbortSignal){
 signal.throwIfAborted();
 const r=await runOwnedProcess(c.runtime.node,[c.runtime.cli,...args],{cwd:p.canonical_root,signal,timeout:25000,maxBytes:2*1024*1024,env});
 if(r.exit_code!==0)throw Error("GRAPH_CLI_UNAVAILABLE");
 try{return object(JSON.parse(r.stdout));}catch{throw Error("GRAPH_RESPONSE_INVALID");}
}
async function checkProvider(p:Project,m:GraphMember,c:GraphRoutingConfig,signal:AbortSignal){
 const revision=memoryRevision(p.canonical_root);
 if(p.canonical_root!==m.root||revision.branch!==m.branch||!revision.head)throw Error("GRAPH_REPOSITORY_MISMATCH");
 const meta=await graphMetadata(p.canonical_root,revision);
 if(meta.state!=="revision_match_unverified"&&meta.reason!=="WORKING_TREE_CHANGED_OR_UNATTESTED")throw Error("GRAPH_INDEX_NOT_CURRENT");
 if(!("indexed_embeddings" in meta)||meta.indexed_embeddings!==0)throw Error("GRAPH_EMBEDDING_INDEX_NOT_ALLOWED");
 if(await git(p,["status","--porcelain=v1","--untracked-files=no","--ignore-submodules=none"],signal))throw Error("GRAPH_TRACKED_SOURCE_DIRTY");
 const dirty=Boolean(await git(p,["status","--porcelain=v1","--untracked-files=normal","--ignore-submodules=none"],signal));
 if(m.parent_jar){
  if(dirty||revision.head!==m.parent_jar.snapshot_head)throw Error("GRAPH_ARTIFACT_SNAPSHOT_DIRTY");
  if(await hashFile(m.parent_jar.path,1024*1024*1024,signal)!==m.parent_jar.sha256)throw Error("GRAPH_PARENT_JAR_CHANGED");
 }
 if(await hashFile(c.runtime.cli,16*1024*1024,signal)!==c.runtime.cli_sha256||await realpath(c.runtime.node)!==c.runtime.node||!(await stat(c.runtime.node)).isFile())throw Error("GRAPH_RUNTIME_CHANGED");
 const status=await invoke(p,c,["status","--json"],signal);
 if(status.repository!==p.canonical_root||status.status!=="up-to-date"||status.current?.commit!==revision.head||status.index?.commit!==revision.head||status.index?.runnerIdentityStatus!=="current")throw Error("GRAPH_PROVIDER_IDENTITY_UNVERIFIED");
 return {revision,metadata:meta,tracked_clean:true,untracked_present:dirty,parent_jar_verified:Boolean(m.parent_jar),provider_identity:"current",usable_as_current_fact:false};
}
async function anchorPath(p:Project,path:string,signal:AbortSignal){
 checkEvidencePath(path);
 if(!cleanText(path,4096)||path.startsWith(":")||path.includes("\\")||/(^|\/)\.git(\/|$)/.test(path)||!codeExtensions.has(extname(path)))throw Error("GRAPH_PATH_DENIED");
 const f=await resolveProjectFilePath(p.project_id,path);
 if(f.normalized!==path||await git(p,["--literal-pathspecs","ls-files","--error-unmatch","--",path],signal)!==path)throw Error("GRAPH_SOURCE_NOT_TRACKED");
 return f.normalized;
}
async function row(p:Project,v:unknown,signal:AbortSignal){
 const x=object(v);if(!cleanText(x.name,300)||!cleanText(x.filePath,4096))return null;
 try{
  const path=await anchorPath(p,x.filePath,signal);
  return {name:x.name,path,...(cleanText(x.kind,50)?{kind:x.kind}:{}),...(Number.isSafeInteger(x.startLine)&&x.startLine>=0?{start_line_provider:x.startLine}:{}),...(Number.isSafeInteger(x.endLine)&&x.endLine>=0?{end_line_provider:x.endLine}:{})};
 }catch(e){signal.throwIfAborted();currentTrustSignal()?.throwIfAborted();return null;}
}
async function rows(p:Project,v:unknown,signal:AbortSignal){
 const out=[];for(const x of (Array.isArray(v)?v:[]).slice(0,5)){const r=await row(p,x,signal);if(r)out.push(r);}return out;
}
async function context(p:Project,c:GraphRoutingConfig,a:Anchor,signal:AbortSignal){
 await anchorPath(p,a.path,signal);
 const before=await fingerprintFile(p.project_id,a.path,"source_code",signal);
 const data=await invoke(p,c,["context",queryText(a.symbol,300),"--file",a.path,"--limit","5"],signal);
 const symbol=await row(p,data.symbol,signal);
 if(data.status!=="found"||!symbol||symbol.name!==a.symbol||symbol.path!==a.path)throw Error("GRAPH_SYMBOL_UNCONFIRMED");
 const incoming:Record<string,unknown>={},outgoing:Record<string,unknown>={};
 for(const [target,v] of [[incoming,data.incoming],[outgoing,data.outgoing]] as const){
  for(const [kind,items] of Object.entries(object(v)).slice(0,8)){if(/^[a-z_]{1,40}$/.test(kind))target[kind]=await rows(p,items,signal);}
 }
 const after=await fingerprintFile(p.project_id,a.path,"source_code",signal);
 if(before.hash!==after.hash||before.stamp!==after.stamp)throw Error("GRAPH_SOURCE_CHANGED");
 return {symbol,source_sha256:before.hash,incoming,outgoing};
}
async function discover(p:Project,c:GraphRoutingConfig,query:string,signal:AbortSignal){
 const data=await invoke(p,c,["query","--query",query,"--limit","5"],signal);
 if(!Array.isArray(data.definitions)&&!Array.isArray(data.process_symbols))throw Error("GRAPH_QUERY_UNCONFIRMED");
 return {definitions:await rows(p,data.definitions,signal),process_symbols:await rows(p,data.process_symbols,signal)};
}
export async function codeIntelligenceRoute(input:Request){
 const query=queryText(input.query,300);
 if(!["call_chain","impact","enterprise_trace"].includes(input.intent)||input.anchors&&input.anchors.length>5)throw Error("INVALID_GRAPH_QUERY");
 const trust=centralTrust.assertRunning().revision;
 const primary=await getApprovedProject(input.project_id);
 const loaded=await readGraphRoutingConfig(),candidateGroup=graphGroup(loaded.config,primary.project_id);
 const group=candidateGroup?.members.find(m=>m.project_id===primary.project_id)?.root===primary.canonical_root?candidateGroup:null;
 const members=group?.members??[];
 const ids=[primary.project_id,...members.map(m=>m.project_id).filter(id=>id!==primary.project_id)];
 const anchors=new Map<string,Anchor>();
 for(const a of input.anchors??[]){
  if(!ids.includes(a.project_id)||anchors.has(a.project_id))throw Error("GRAPH_ANCHOR_SCOPE_DENIED");
  queryText(a.symbol,300);checkEvidencePath(a.path);
  anchors.set(a.project_id,a);
 }
 // Retrieve relevant registered research before any graph-provider call.
 const guidance=await knowledgeGuidance(primary.project_id,query,ids);
 const guidedAnchors=new Set<string>();
 for(const a of guidance?.anchors??[]){if(!anchors.has(a.project_id)){anchors.set(a.project_id,a);guidedAnchors.add(a.project_id);}}
 const exactIdentifier=Boolean(guidance);
 const deadline=signalFor(60000);
 // Isolate each repository; one provider failure must not suppress other members.
 const results=await Promise.all(ids.map(async id=>{
  let p:Project;
  try{p=await getApprovedProject(id);}catch(e){if(id===primary.project_id)throw e;return {project_id:id,state:"scope_denied",reason:"GRAPH_PROJECT_NOT_APPROVED"};}
  const m=members.find(m=>m.project_id===id),revision=memoryRevision(p.canonical_root),a=anchors.get(id);
  const signal=AbortSignal.any([deadline,AbortSignal.timeout(45000)]);
  let reason=exactIdentifier&&!a?"KNOWLEDGE_GUIDANCE_NO_UNIQUE_ANCHOR":"GRAPH_ROUTE_NOT_CONFIGURED";
  if(m&&loaded.config&&(!exactIdentifier||a)){
   try{
    const before=await checkProvider(p,m,loaded.config,signal);
    const data=a?await context(p,loaded.config,a,signal):await discover(p,loaded.config,query,signal);
    if(!a&&"definitions" in data&&!data.definitions.length&&!data.process_symbols.length)throw Error("GRAPH_NO_VERIFIED_PATH_LEADS");
    const after=await checkProvider(p,m,loaded.config,signal);
    if(JSON.stringify(before)!==JSON.stringify(after))throw Error("GRAPH_SNAPSHOT_CHANGED");
    const now=await getApprovedProject(id);
    if(now.approval_id!==p.approval_id||now.canonical_root!==p.canonical_root||centralTrust.assertRunning().revision!==trust)throw Error("GRAPH_SCOPE_CHANGED");
    return {project_id:id,state:"graph_leads",provider:"managed_gitnexus_cli",anchor_origin:a?(guidedAnchors.has(id)?"prior_research":"caller"):"query",probe:"read_pass",freshness:after,data,coverage:"bounded_graph_discovery",usable_as_current_fact:false};
   }catch(e){currentTrustSignal()?.throwIfAborted();reason=errorCode(e);}
  }
  try{
   deadline.throwIfAborted();
   if(centralTrust.assertRunning().revision!==trust)throw Error("GRAPH_SCOPE_CHANGED");
   const data=await sourceSearch(id,a?.symbol??guidance?.identifier??query,"",10,"");
   const now=await getApprovedProject(id);
   if(now.approval_id!==p.approval_id||now.canonical_root!==p.canonical_root||JSON.stringify(memoryRevision(now.canonical_root))!==JSON.stringify(revision))throw Error("GRAPH_SCOPE_CHANGED");
   return {project_id:id,state:"source_fallback",provider:data.provider,reason,data,...(guidance?{prior_research_paths:guidance.source_leads.filter(l=>l.project_id===id).map(l=>l.path)}:{}),usable_as_current_fact:false};
  }catch(e){currentTrustSignal()?.throwIfAborted();return {project_id:id,state:"unavailable",reason,fallback_reason:errorCode(e),usable_as_current_fact:false};}
 }));
 currentTrustSignal()?.throwIfAborted();
 if(centralTrust.assertRunning().revision!==trust||(await readGraphRoutingConfig()).fingerprint!==loaded.fingerprint)throw Error("GRAPH_ROUTING_SNAPSHOT_CHANGED");
 return {intent:input.intent,association:group?.name??null,configuration:loaded.state,...(guidance?{knowledge_guidance:guidance}:{}),execution:"managed_local_cli_explicit_route",standalone_provider_attested:false,results,cross_repository_edges_verified:false,usable_as_current_fact:false,instruction:"Graph results are bounded discovery leads, never verified dynamic cross-repository calls. Validate paths, source, JAR, XML/BPMN and authorized runtime evidence. Impact uses context/discovery, not exhaustive blast radius."};
}
