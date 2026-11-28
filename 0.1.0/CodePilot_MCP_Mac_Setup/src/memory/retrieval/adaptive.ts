import { CANDIDATE_POOL_SIZE, SEMANTIC_CANDIDATE_FLOOR, isExactLookup, type RetrievalCandidate } from "./candidates.js";
import type Database from "better-sqlite3";
import { configuredEmbeddingProvider } from "../embedding/llama.js";
import { embeddingStatus } from "../embedding/store.js";
import { embedSearchQuery, fuseMemoryRanks, searchSemantic } from "../embedding/search.js";
import { normalizeQuery } from "./normalize.js";
import { scrubMemoryText } from "./redaction.js";
import { searchLexical, type LexicalHit } from "./search.js";
import type { VisibilityParams } from "./policy.js";

type Mode = "auto" | "lexical" | "hybrid";
export type AdaptiveDiagnostics = {
  strategy_used: "lexical" | "hybrid"; semantic_invoked: boolean; semantic_ready: boolean;
  reason: string; degraded: boolean; index_coverage?: number; expansion_count: number;
  relevance_review_required?: boolean; candidate_count?: number; expansions_skipped?: boolean;
};
type SemanticAttempt = (db: Database.Database, scope: VisibilityParams, query: string, hits: LexicalHit[], limit: number) =>
  Promise<{ hits?: LexicalHit[]; candidates?: RetrievalCandidate[]; reason: string; invoked: boolean; coverage?: number }>;

export function assessLexical(query: string, hits: readonly LexicalHit[]) {
  const plan = normalizeQuery(query);
  const first = hits[0];
  if (!first) return "NO_LEXICAL_HITS";
  const exactOnly = isExactLookup(query);
  if (exactOnly && first.match_kind === "exact_identifier") return "EXACT_IDENTIFIER_FAST_PATH";
  // Heuristic, not a calibrated probability.
  if (plan.terms.length >= 2 && (first.match_kind === "phrase" || first.match_kind === "all_terms") &&
      !plan.identifiers.length) return "SUFFICIENT_LEXICAL_RELEVANCE";
  return "LOW_LEXICAL_CONFIDENCE";
}

export async function semanticAttempt(db: Database.Database, scope: VisibilityParams, query: string, hits: LexicalHit[], limit: number, loadProvider = configuredEmbeddingProvider) {
  let invoked = false;
  let coverage: number | undefined;
  try {
    const provider = await loadProvider();
    if (!provider) return { reason: "SEMANTIC_PROVIDER_UNAVAILABLE", invoked };
    const status = embeddingStatus(db, { ...scope, historical: 0 }, provider);
    coverage = status.coverage;
    if (!status.total || status.ready !== status.total) return { reason: "SEMANTIC_INDEX_INCOMPLETE", invoked, coverage };
    invoked = true;
    const vector = await embedSearchQuery(scope.projectId, provider, query, undefined, 1500);
    const semantic = searchSemantic(db, scope, provider, vector, {minSimilarity:SEMANTIC_CANDIDATE_FLOOR,topK:CANDIDATE_POOL_SIZE});
    if (semantic.reason) return { reason: semantic.reason, invoked, coverage };
    // RRF ranks candidates; it is not a relevance or answerability verifier.
    const lexRank=new Map(hits.map((h,i)=>[h.id,i+1]));
    const semRank=new Map(semantic.hits.map((h,i)=>[h.id,{rank:i+1,similarity:h.similarity}]));
    const byId=new Map(hits.map(h=>[h.id,h]));
    const candidates:RetrievalCandidate[]=fuseMemoryRanks(hits,semantic.hits,CANDIDATE_POOL_SIZE).map(h=>{
      const lexical_rank=lexRank.get(h.id), sem=semRank.get(h.id);
      return {id:h.id,fusion_score:h.score,match_kind:byId.get(h.id)?.match_kind??"semantic",
        ...(lexical_rank===undefined?{}:{lexical_rank}),...(sem?{semantic_rank:sem.rank,similarity:sem.similarity}:{})};
    });
    return { hits:hits.slice(0,limit),candidates,reason:"SEMANTIC_CANDIDATES_REQUIRE_REVIEW",invoked,coverage };
  } catch (error) {
    const reason = error instanceof Error && /^(EMBEDDING|SEMANTIC)_[A-Z_]+$/.test(error.message)
      ? error.message : "SEMANTIC_PROVIDER_UNAVAILABLE";
    return { reason, invoked, ...(coverage === undefined ? {} : { coverage }) };
  }
}

export async function routeAdaptive(db: Database.Database, scope: VisibilityParams, query: string, limit: number,
    mode: Mode, expansions: readonly string[] = [], attempt: SemanticAttempt = semanticAttempt) {
  const plan=normalizeQuery(query);
  if (expansions.length > 3) throw new Error("INVALID_MEMORY_QUERY");
  const unique=new Map<string,string>();
  for(const text of expansions){
    const p=normalizeQuery(text);
    if(scrubMemoryText(text)!==text)throw Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
    if(p.phrase!==plan.phrase&&!unique.has(p.phrase))unique.set(p.phrase,text);
  }
  const pool=searchLexical(db,scope,query,Math.max(limit,CANDIDATE_POOL_SIZE));
  const quality=assessLexical(query,pool);
  const exact=isExactLookup(query);
  const strong=quality==="EXACT_IDENTIFIER_FAST_PATH"||quality==="SUFFICIENT_LEXICAL_RELEVANCE";
  const diagnostics:AdaptiveDiagnostics={strategy_used:"lexical",semantic_invoked:false,semantic_ready:false,reason:quality,degraded:false,expansion_count:0};
  // An identifier-only lookup is not a semantic paraphrase. Missing identifiers
  // cannot be replaced by a similarly named memory, even in explicit hybrid mode.
  if(exact&&mode!=="lexical"&&(pool.some(h=>h.match_kind==="exact_identifier")||/^[A-Z0-9]+(?:_[A-Z0-9]+)+$/i.test(plan.phrase.replace(/^["']|["']$/g,""))||plan.phrase.startsWith("/"))){
    diagnostics.reason=pool.some(h=>h.match_kind==="exact_identifier")?"EXACT_IDENTIFIER_FAST_PATH":"EXACT_IDENTIFIER_NOT_FOUND";
    if(unique.size)diagnostics.expansions_skipped=true;
    return {hits:pool.filter(h=>h.match_kind==="exact_identifier").slice(0,limit),diagnostics};
  }
  const merged=new Map(pool.map(h=>[h.id,h]));
  let expansionStrong=false;
  if(strong&&mode==="auto"&&unique.size)diagnostics.expansions_skipped=true;
  else for(const text of unique.values()){
    const found=searchLexical(db,scope,text,Math.max(limit,CANDIDATE_POOL_SIZE));
    if(found.length&&["SUFFICIENT_LEXICAL_RELEVANCE","EXACT_IDENTIFIER_FAST_PATH"].includes(assessLexical(text,found)))expansionStrong=true;
    for(const hit of found)if(!merged.has(hit.id))merged.set(hit.id,{...hit,match_kind:"expansion"});
    diagnostics.expansion_count++;
  }
  const candidates=[...merged.values()].slice(0,Math.max(limit,CANDIDATE_POOL_SIZE));
  const hits=candidates.slice(0,limit);
  if(mode==="lexical"){diagnostics.reason="LEXICAL_REQUESTED";return {hits,diagnostics};}
  if(mode==="auto"&&strong)return {hits,diagnostics};
  // Expansion is caller-supplied search intent, not evidence. It can avoid
  // inference if it yielded a strong lexical match; final facts still require WP03.
  if(mode==="auto"&&expansionStrong){diagnostics.reason="SUFFICIENT_EXPANDED_LEXICAL_RELEVANCE";return {hits,diagnostics};}
  const flag = process.env.CODEPILOT_MEMORY_SEMANTIC;
  const unavailable = !normalizeQuery(query).terms.length ? "SEMANTIC_QUERY_NO_TERMS"
    : scope.historical ? "SEMANTIC_HISTORICAL_UNSUPPORTED"
    : scrubMemoryText(query) !== query ? "EMBEDDING_QUERY_SENSITIVE"
    : flag === "shadow" ? "SEMANTIC_SHADOW_ONLY"
    : flag !== "active" ? "SEMANTIC_DISABLED"
    : !scope.evidenceAware || process.env.CODEPILOT_MEMORY_FRESHNESS_V2 !== "1" ? "SEMANTIC_FRESHNESS_REQUIRED" : null;
  if (unavailable) {
    diagnostics.reason = unavailable;
    diagnostics.degraded = mode === "hybrid" || flag === "active";
    return { hits, diagnostics };
  }
  try {
    const result = await attempt(db, scope, query, candidates, limit);
    diagnostics.semantic_invoked = result.invoked;
    diagnostics.reason = result.reason;
    if (result.coverage !== undefined) diagnostics.index_coverage = result.coverage;
    if (result.hits) {
      diagnostics.strategy_used = "hybrid";
      diagnostics.semantic_ready = true;
      if(result.candidates){
        diagnostics.relevance_review_required=true;
        diagnostics.candidate_count=result.candidates.length;
        return {hits:result.hits,diagnostics,candidates:result.candidates};
      }
      // The injected test/legacy adapter may supply hits, but semantic-only
      // matches must never be treated as selected answers without review.
      return {hits:result.hits.filter(h=>h.match_kind!=="semantic"),diagnostics};
    }
  } catch { diagnostics.reason = "SEMANTIC_PROVIDER_UNAVAILABLE"; }
  diagnostics.degraded = true;
  return { hits, diagnostics };
}
