import {sourceSearch} from "../adapters/source-search.js";
import {artifactLinks} from "./evidence/provenance.js";
import {evidenceInventory} from "./evidence/inventory.js";
import {observationLinks} from "./evidence/observation-links.js";
import {artifactIdSchema,fingerprintExternalArtifact} from "./evidence/artifacts.js";
import {archiveEntriesSchema} from "./evidence/archive.js";
import type {McpServer} from "@modelcontextprotocol/server";
import {z} from "zod";
import {codeIntelligencePlan,memoryCodeLinks} from "./code-intelligence.js";
import {codeIntelligenceHealth,codeIntelligenceLookup} from "./code-intelligence-runtime.js";
import {codeIntelligenceRoute} from "./code-intelligence-route.js";
export function registerCodeIntelligenceTools(server:McpServer){
 const response=async(project_id:string,fn:()=>Promise<unknown>)=>{
  try{const result={ok:true,project_id,data:await fn()};return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
  catch(e){const code=e instanceof Error&&/^[A-Z][A-Z0-9_]{2,60}$/.test(e.message)?e.message:"CODE_INTELLIGENCE_UNAVAILABLE";const result={ok:false,project_id,error:{code,message:"Code intelligence lookup rejected or unavailable."}};return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result,isError:true};}
 };
 server.registerTool("memory_artifact_links",{
  title:"Trace external artifact provenance and impact",
  description:"Read-only trace by artifact ID or memory ID, optionally pinned SHA-256 version. Verify current registered bytes, list exact archive members and related knowledge impact leads. No automatic mutation. Historical observation integrity is not live state.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),artifact_id:z.string().max(100).optional(),memory_id:z.string().max(100).optional(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional(),limit:z.number().int().min(1).max(50).default(20),after_id:z.string().max(100).default(""),include_related:z.boolean().default(false)}),
 },async(input)=>response(input.project_id,()=>artifactLinks({project_id:input.project_id,limit:input.limit,after_id:input.after_id,include_related:input.include_related,...(input.artifact_id===undefined?{}:{artifact_id:input.artifact_id}),...(input.memory_id===undefined?{}:{memory_id:input.memory_id}),...(input.fingerprint===undefined?{}:{fingerprint:input.fingerprint})})));
 server.registerTool("memory_artifact_inspect",{
  title:"Verify an approved artifact or exact archive member",
  description:"Verify pinned local bytes by artifact ID and optional nested member chain. Use before proposing evidence. Reports hashes only and does not attest the IDE classpath or deployed version.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),artifact_id:artifactIdSchema,archive_entries:archiveEntriesSchema.optional()})
 },async({project_id,artifact_id,archive_entries})=>response(project_id,async()=>{
  const observed=await fingerprintExternalArtifact(project_id,artifact_id,AbortSignal.timeout(2500),archive_entries);
  if(observed.hash!==observed.expected)throw Error("ARTIFACT_FINGERPRINT_CHANGED");
  return {artifact_id,archive_entries:archive_entries??null,artifact_sha256:observed.hash,member_sha256:observed.memberHash??null,
    evidence_class:"verified_static_bytes",usable_as_current_fact:false};
 }));
 server.registerTool("memory_evidence_inventory",{
  title:"Inventory evidence structure for enrichment",
  description:"Read-only current project/branch evidence inventory, including legacy databases. Counts missing/legacy/mixed/typed shapes and returns paginated review leads; does not verify evidence or mutate records.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:{project_id:z.string().min(1).max(100),limit:z.number().int().min(1).max(50).default(20),after_id:z.string().max(100).default("")}
 },async({project_id,limit,after_id})=>response(project_id,()=>evidenceInventory(project_id,limit,after_id)));
 server.registerTool("memory_observation_links",{
  title:"Trace Oracle receipt evidence and possible impact",
  description:"Find historical receipt links by visible memory ID or observation ID. A direct successor receipt can be compared for possible impact without connecting to Oracle or changing memory.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),memory_id:z.string().min(1).max(100).optional(),
    observation_id:z.string().uuid().optional(),comparison_id:z.string().uuid().optional(),
    limit:z.number().int().min(1).max(50).default(20),after_id:z.string().max(100).default(""),include_related:z.boolean().default(false)}),
 },async(input)=>response(input.project_id,()=>observationLinks(input)));
 server.registerTool("code_source_search",{
  title:"Search scoped source files by exact literal",
  description:"Cross-language Git source discovery for large enterprise projects: Java, TypeScript, XML, BPMN, YAML, SQL and configuration. Optional directory scope, paginated file paths only. No semantic or runtime claim.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),query:z.string().min(1).max(300),directory:z.string().max(300).default(""),limit:z.number().int().min(1).max(50).default(20),after_path:z.string().max(1000).default("")})
 },async(i)=>response(i.project_id,()=>sourceSearch(i.project_id,i.query,i.directory,i.limit,i.after_path)));
 server.registerTool("code_intelligence_plan",{
  title:"Plan multi-source code intelligence",
  description:"Plan research for an approved project. Graph-heavy intents discover owner-configured repository associations and advertise code_intelligence_route for bounded managed local graph reads if configured. Enterprise trace also accepts explicit related projects. Exact enterprise identifiers trigger bounded Memory and registered Markdown research, with current source candidates before graph discovery. Planning does not invoke graph providers or attest availability.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:{project_id:z.string().min(1).max(100),intent:z.enum(["memory","symbol","call_chain","impact","simple_edit","enterprise_trace"]),goal:z.string().trim().min(1).max(500),related_project_ids:z.array(z.string().min(1).max(100)).max(4).optional()}
 },async({project_id,intent,goal,related_project_ids})=>response(project_id,()=>codeIntelligencePlan(project_id,intent,goal,related_project_ids)));
 server.registerTool("code_intelligence_route",{
  title:"Execute cross-repository graph discovery",
  description:"For call_chain, impact or enterprise_trace, automatically select owner-configured associated approved repositories; run bounded local GitNexus query/context only after independent revision, runtime and JAR checks. Exact enterprise identifiers consult existing Memory and registered research before graph discovery; use unique source-backed anchors where available and avoid broad graph queries when prior research provides no safe anchor. Explicit project-relative anchors take precedence. On graph failure use scoped source candidates. No cross-repository edge or runtime attestation; this explicit managed CLI is not standalone MCP. Use when standalone provider is unavailable, as owner-enabled alternative.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),intent:z.enum(["call_chain","impact","enterprise_trace"]),query:z.string().trim().min(1).max(300),anchors:z.array(z.strictObject({project_id:z.string().min(1).max(100),symbol:z.string().min(1).max(300),path:z.string().min(1).max(4096)})).max(5).optional()}),
 },async(i)=>response(i.project_id,()=>codeIntelligenceRoute({project_id:i.project_id,intent:i.intent,query:i.query,...(i.anchors===undefined?{}:{anchors:i.anchors})})));
 server.registerTool("code_intelligence_health",{
  title:"Check managed provider health and graph freshness",
  description:"Optional exact file/symbol probe executes bounded managed Serena lookup; standalone host MCP availability is not attested. GitNexus metadata is not a runtime probe.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),probe:z.strictObject({path:z.string().min(1).max(4096),symbol:z.string().min(1).max(300)}).optional()})
 },async(i)=>response(i.project_id,()=>codeIntelligenceHealth(i.project_id,i.probe)));
 server.registerTool("code_intelligence_lookup",{
  title:"Route a scoped managed symbol or reference lookup",
  description:"Explicit managed lookup: exact TS/JS native first, bounded managed Serena for other cases, scoped literal source leads on provider failure. Does not replace standalone host MCPs.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),kind:z.enum(["symbol","references"]),symbol:z.string().min(1).max(300),path:z.string().min(1).max(4096)})
 },async(i)=>response(i.project_id,()=>codeIntelligenceLookup(i.project_id,i.kind,i.symbol,i.path)));
 server.registerTool("memory_code_links",{
  title:"Navigate between memory and source-code evidence",
  description:"Read scoped source evidence anchors for a memory ID, or find potentially impacted memories by exact project-relative paths or symbol. Deleted paths supported. Returns review leads only; file fingerprints do not verify external graph edges. Optionally include_related follows reviewed one-hop impact relations from changed anchors (max three seeds); no automatic mutation.",
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:{project_id:z.string().min(1).max(100),memory_id:z.string().min(1).max(100).optional(),paths:z.array(z.string().min(1).max(4096)).min(1).max(20).optional(),symbol:z.string().trim().min(1).max(300).optional(),limit:z.number().int().min(1).max(50).default(20),include_related:z.boolean().default(false)}
 },async(input)=>response(input.project_id,()=>memoryCodeLinks({project_id:input.project_id,limit:input.limit,include_related:input.include_related,...(input.memory_id===undefined?{}:{memory_id:input.memory_id}),...(input.paths===undefined?{}:{paths:input.paths}),...(input.symbol===undefined?{}:{symbol:input.symbol})})));
}
