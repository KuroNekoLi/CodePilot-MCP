import {withRegisteredMarkdown,MAX_KNOWLEDGE_FILE_BYTES} from "../memory/evidence/artifacts.js";
import {foldText,normalizeQuery,boundedExcerpt} from "../memory/retrieval/normalize.js";
import Database from "better-sqlite3";
import {getDatabasePath} from "../memory/tasks.js";
import {expandProjectAliases} from "../memory/retrieval/aliases.js";
import {scrubMemoryText} from "../memory/retrieval/redaction.js";

const MAX_SCAN_BYTES=8*1024*1024,MAX_SECTIONS=12000,MAX_READ_CHARS=12000;
type Section={heading:string;start_line:number;end_line:number};
function markdownLines(bytes:Buffer){
 const raw=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
 if(raw.includes("\0"))throw Error("KNOWLEDGE_INVALID_TEXT");
 const lines=raw.split(/\r?\n/),redacted=scrubMemoryText(raw).split(/\r?\n/);
 // Never return misleading line locators after multiline redaction.
 if(lines.length!==redacted.length)throw Error("KNOWLEDGE_REDACTION_RANGE_CHANGED");
 return redacted;
}
function sections(lines:string[]):Section[]{
 const out:Section[]=[];let start=1,heading="Preamble",fence:string|undefined;
 for(let i=0;i<lines.length;i++){
  const line=lines[i]!,marker=line.match(/^ {0,3}(`{3,}|~{3,})/);
  if(marker){const m=marker[1]!;if(!fence)fence=m;else if(m[0]===fence[0]&&m.length>=fence.length&&/^ {0,3}[`~]+\s*$/.test(line))fence=undefined;continue;}
  if(fence)continue;
  const h=line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
  if(h){if(i+1>start){if(out.length>=MAX_SECTIONS)throw Error("KNOWLEDGE_SECTION_LIMIT");out.push({heading,start_line:start,end_line:i});}start=i+1;heading=boundedExcerpt(h[1]!,200);}
 }
 if(start<=lines.length)out.push({heading,start_line:start,end_line:lines.length});
 return out;
}
function reason(e:unknown){
 return e instanceof Error&&/^KNOWLEDGE_[A-Z_]+$/.test(e.message)?e.message:"KNOWLEDGE_DOCUMENT_UNAVAILABLE";
}
export async function knowledgeSearch(input:{project_id:string;query:string;limit:number;artifact_id?:string},signal:AbortSignal){
 if(scrubMemoryText(input.query)!==input.query)throw Error("KNOWLEDGE_QUERY_REJECTED");
 const q=normalizeQuery(input.query),ids=q.identifiers.map(foldText);
 if(!q.terms.length&&!ids.length)throw Error("KNOWLEDGE_EMPTY_QUERY");
 const identifierPatterns=ids.map(id=>new RegExp("(?<![a-z0-9_])"+id.replace(/[.*+?^$\{\}()|[\]\\]/g,"\\$&")+"(?![a-z0-9_])","u"));
 return withRegisteredMarkdown(input.project_id,signal,async scope=>{
  let aliases:string[][]=[],alias_state="unavailable";
  let db:Database.Database|undefined;
  try{db=new Database(getDatabasePath(),{readonly:true,fileMustExist:true,timeout:100});aliases=expandProjectAliases(db,input.project_id,q.phrase);alias_state="available";}catch{}finally{db?.close();}
  if(input.artifact_id&&!scope.ids.includes(input.artifact_id))throw Error("KNOWLEDGE_ARTIFACT_NOT_AUTHORIZED");
  const candidates=input.artifact_id?[input.artifact_id]:scope.ids;
  const hits:Array<Section&{artifact_id:string;file:string;sha256:string;score:number;matched_terms:string[];excerpt:string;excerpt_line:number}>=[];
  const skipped:Record<string,number>={};let scanned=0,bytes=0,chargedBytes=0,sectionCount=0,matched=0;
  for(const id of candidates){
   signal.throwIfAborted();
   // Reserve the worst-case file size before opening another document.
   if(chargedBytes+MAX_KNOWLEDGE_FILE_BYTES>MAX_SCAN_BYTES||sectionCount>=MAX_SECTIONS){skipped.KNOWLEDGE_SCAN_BUDGET=candidates.length-scanned-Object.values(skipped).reduce((a,b)=>a+b,0);break;}
   chargedBytes+=MAX_KNOWLEDGE_FILE_BYTES;
   try{
    const doc=await scope.read(id);bytes+=doc.bytes.length;chargedBytes+=doc.bytes.length-MAX_KNOWLEDGE_FILE_BYTES;
    const lines=markdownLines(doc.bytes),parts=sections(lines);
    if(sectionCount+parts.length>MAX_SECTIONS)throw Error("KNOWLEDGE_SECTION_LIMIT");
    scanned++;sectionCount+=parts.length;
    for(const section of parts){
     signal.throwIfAborted();
     const body=foldText(lines.slice(section.start_line-1,section.end_line).join("\n"));
     const heading=foldText(section.heading),file=foldText(doc.file);
     const terms=q.terms.filter(t=>body.includes(t)||heading.includes(t));
     const exact=ids.filter((_t,i)=>identifierPatterns[i]!.test(body));
     const phrase=body.includes(q.phrase);
     const aliasHits=aliases.filter(a=>a.length>0&&a.every(t=>body.includes(t)));
     // Full technical identifiers are anchors, not their common numeric/name
     // fragments. For natural-language queries require meaningful coverage.
     if(ids.length&&!exact.length&&!phrase)continue;
     if(!ids.length&&!phrase&&!aliasHits.length&&terms.length<Math.max(1,Math.ceil(q.terms.length*.6)))continue;
     const score=terms.length*3+exact.length*32+q.terms.filter(t=>heading.includes(t)).length*5+q.terms.filter(t=>file.includes(t)).length*2+(phrase?35:0)+(heading.includes(q.phrase)?20:0)+Math.min(2,aliasHits.length)*15+(aliasHits.some(a=>a.every(t=>heading.includes(t)))?18:0);
     let best=section.start_line,bestScore=-1;
     for(let i=section.start_line;i<=section.end_line;i++){
      const line=foldText(lines[i-1]!);
      const s=terms.filter(t=>line.includes(t)).length+exact.filter(t=>line.includes(t)).length*4+aliasHits.flat().filter(t=>line.includes(t)).length*2+(line.includes(q.phrase)?10:0);
      if(s>bestScore){best=i;bestScore=s;}
     }
     const row=lines[best-1]!;
     // Crop near the first matching token rather than dumping a large SQL row.
     const pos=Math.max(0,row.toLowerCase().indexOf(exact[0]??terms[0]??""));
     const excerpt=boundedExcerpt(row.slice(Math.max(0,pos-80),Math.max(0,pos-80)+480),320);
     hits.push({...section,artifact_id:id,file:doc.file,sha256:doc.sha256,score,matched_terms:[...new Set([...exact,...terms,...aliasHits.flat()])].slice(0,12),excerpt,excerpt_line:best});matched++;
    }
   }catch(e){signal.throwIfAborted();const code=reason(e);skipped[code]=(skipped[code]??0)+1;}
  }
  hits.sort((a,b)=>b.score-a.score||a.artifact_id.localeCompare(b.artifact_id)||a.start_line-b.start_line);
  return {mode:"bounded_markdown_section_lexical",registered_documents:candidates.length,scanned_documents:scanned,scanned_bytes:bytes,scan_budget_charged_bytes:chargedBytes,alias_expansion_state:alias_state,scanned_sections:sectionCount,matched_sections:matched,skipped,complete_scan:scanned===candidates.length,results: hits.slice(0,input.limit),content_class:"registered_document_research_leads",usable_as_current_fact:false};
 });
}
export async function knowledgeRead(input:{project_id:string;artifact_id:string;sha256?:string;start_line:number;start_column:number;max_lines:number},signal:AbortSignal){
 return withRegisteredMarkdown(input.project_id,signal,async scope=>{
  const doc=await scope.read(input.artifact_id);
  if(input.sha256&&input.sha256!==doc.sha256)throw Error("KNOWLEDGE_ARTIFACT_CHANGED");
  const lines=markdownLines(doc.bytes);
  if(input.start_line>lines.length)throw Error("KNOWLEDGE_RANGE_INVALID");
  const first=lines[input.start_line-1]!;
  if(input.start_column>first.length+1)throw Error("KNOWLEDGE_RANGE_INVALID");
  const output:Array<{line:number;start_column:number;text:string}>=[];
  let line=input.start_line,column=input.start_column,remaining=MAX_READ_CHARS;
  while(line<=lines.length&&output.length<input.max_lines&&remaining>0){
   signal.throwIfAborted();
   const text=lines[line-1]!,offset=column-1;
   if(offset>0&&offset<text.length&&/[\uDC00-\uDFFF]/.test(text[offset]!))throw Error("KNOWLEDGE_RANGE_INVALID");
   let end=Math.min(text.length,offset+remaining);
   if(end<text.length&&end>offset&&/[\uDC00-\uDFFF]/.test(text[end]!))end--;
   if(end===offset&&offset<text.length)break;
   const part=text.slice(offset,end);output.push({line,start_column:column,text:part});remaining-=part.length+1;
   if(end<text.length){column=end+1;break;}
   line++;column=1;
  }
  return {artifact_id:doc.artifact_id,file:doc.file,sha256:doc.sha256,total_lines:lines.length,lines:output,next_cursor:line<=lines.length?{start_line:line,start_column:column}:null,column_unit:"utf16_1_based_after_redaction",content_class:"verified_document_bytes_not_live_fact",usable_as_current_fact:false};
 });
}
