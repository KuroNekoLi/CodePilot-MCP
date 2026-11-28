import type Database from "better-sqlite3";
import { foldText, normalizeQuery } from "./normalize.js";
import { visibleMemorySql, type VisibilityParams } from "./policy.js";
import { scrubMemoryText } from "./redaction.js";
import type { LexicalHit } from "./search.js";

export const CANDIDATE_POOL_SIZE = 20;
export const SEMANTIC_CANDIDATE_FLOOR = 0.0;
export const CANDIDATE_PREVIEW_BYTES = 12000;
export type RetrievalCandidate = {
  id: string; lexical_rank?: number; semantic_rank?: number; similarity?: number;
  fusion_score: number; match_kind: LexicalHit["match_kind"];
};
export type CandidateLead = RetrievalCandidate & {
  memory_id: string; title: string; excerpt: string;
  relevance_status: "unreviewed"; usable_as_current_fact: false;
  preview_truncated?: true;
};
export function isExactLookup(query: string) {
  const p=normalizeQuery(query);
  return p.identifiers.length===1&&p.phrase.replace(/^["']|["']$/g,"")===foldText(p.identifiers[0]!);
}
export function candidateLeads(db:Database.Database,scope:VisibilityParams,candidates:readonly RetrievalCandidate[]):CandidateLead[]{
  const limited=candidates.slice(0,CANDIDATE_POOL_SIZE);
  const rows=db.prepare(`SELECT m.id,m.title,m.body FROM memories m JOIN json_each(@ids) i ON i.value=m.id WHERE ${visibleMemorySql} ORDER BY CAST(i.key AS INTEGER)`)
    .all({...scope,historical:0,ids:JSON.stringify(limited.map(c=>c.id))}) as Array<{id:string;title:string;body:string}>;
  const byId=new Map(limited.map(c=>[c.id,c]));
  const leads:CandidateLead[]=rows.map(r=>{
    const title=[...scrubMemoryText(r.title)],body=[...scrubMemoryText(r.body)];
    return {...byId.get(r.id)!,memory_id:r.id,title:title.slice(0,160).join(""),excerpt:body.slice(0,640).join(""),
      relevance_status:"unreviewed",usable_as_current_fact:false,...(title.length>160||body.length>640?{preview_truncated:true as const}:{})};
  });
  // Bound serialized UTF-8 rather than characters. Keep ranked IDs and scores
  // before allocating excerpt space; round-robin reduction preserves coverage.
  const bytes=()=>Buffer.byteLength(JSON.stringify(leads),"utf8");
  while(bytes()>CANDIDATE_PREVIEW_BYTES){
    let reduced=false;
    for(const lead of leads){
      const chars=[...lead.excerpt];
      if(chars.length){lead.excerpt=chars.slice(0,Math.floor(chars.length/2)).join("");lead.preview_truncated=true;reduced=true;}
    }
    if(!reduced){
      for(const lead of leads){const chars=[...lead.title];if(chars.length>16){lead.title=chars.slice(0,Math.max(16,Math.floor(chars.length/2))).join("");lead.preview_truncated=true;reduced=true;}}
    }
    if(!reduced){leads.pop();if(!leads.length)break;}
  }
  return leads;
}
