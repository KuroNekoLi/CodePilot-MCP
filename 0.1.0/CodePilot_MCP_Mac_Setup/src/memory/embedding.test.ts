import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getShadowState } from "./embedding/maintenance.js";
import { embeddingDeadline, type EmbeddingProvider } from "./embedding/provider.js";
import { embedSearchQuery, fuseMemoryRanks, purgeEmbeddingQueryCache, searchSemantic } from "./embedding/search.js";
import { backfillEmbeddings, embeddingStatus, registerEmbeddingModel, removeEmbeddingModel } from "./embedding/store.js";
import { chunkMemory, encodeVector, vectorSimilarity } from "./embedding/vector.js";
import { memoryVisibility } from "./retrieval/policy.js";
import { openDatabase } from "./tasks.js";

const revision = { branch: "main", head: null };
const project = memoryVisibility("project-one", revision);
const otherProject = memoryVisibility("project-two", revision);
function fixtureProvider(overrides: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
  return {
    id: "test/canned-vectors", modelRevision: "test-1", dimension: 3, normalizeVersion: 1,
    health: async () => ({ ready: true }),
    embedQuery: async () => [1, 0, 0],
    embedDocuments: async (texts) => texts.map((text) => text.startsWith("First") ? [1, 0, 0] : [0, 1, 0]),
    ...overrides,
  };
}

async function fixture<T>(run: () => Promise<T>) {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-embedding-test-"));
  const prior = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  try { return await run(); }
  finally {
    if (prior === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = prior;
    await rm(scratch, { recursive: true, force: true });
  }
}
function seed(db: ReturnType<typeof openDatabase>, id: string, projectId: string, title: string, { status = "approved", branch = null }:
  { status?: string; branch?: string | null } = {}) {
  db.prepare(`INSERT INTO memories(id,project_id,category,title,body,status,confidence,sensitivity,source_kind,source_ref,scope,branch_scope,created_at,updated_at)
    VALUES(?,?,'decision',?,'Synthetic document.',?,1,'internal','user','synthetic',?,?,datetime('now'),datetime('now'))`)
    .run(id, projectId, title, status, branch ? "branch" : "project", branch);
}

test("chunking preserves graphemes, removes sensitive inputs, and hashes content/version", () => {
  const title = "Operation Finder 🐈‍⬛";
  const body = Array.from({ length: 180 }, (_, n) => n < 179 ? "合成段落保留上下文。" : "末尾句也會收錄。").join("")
    + ' {"password":"redacted-fixture"}';
  const result = chunkMemory(title, body);
  assert.ok(result.chunks.length > 1);
  assert.ok(result.chunks.every((chunk) => chunk.startsWith(title)));
  assert.match(result.chunks.at(-1)!, /末尾句也會收錄/);
  assert.notEqual(result.contentHash, chunkMemory(title, body, 2).contentHash);
  assert.notEqual(result.contentHash, chunkMemory(title + "!", body).contentHash);
  assert.ok(result.chunks.every((chunk) => !chunk.includes("redacted-fixture")));
  assert.ok(chunkMemory("含有".repeat(100), "長".repeat(3999) + "末").chunks.at(-1)!.endsWith("末"));
  assert.throws(() => encodeVector([1, 0], 3), /EMBEDDING_INVALID_VECTOR/);
  assert.throws(() => encodeVector([NaN], 1), /EMBEDDING_INVALID_VECTOR/);
  assert.throws(() => encodeVector([0], 1), /EMBEDDING_INVALID_VECTOR/);
  assert.equal(vectorSimilarity(encodeVector([3, 0, 0], 3), encodeVector([0, 2, 0], 3)), 0);
  assert.equal(encodeVector([3, 0, 0], 3).toString("hex"), "0000803f0000000000000000");
});

test("semantic index is resumable, model scoped, and filters project, branch and lifecycle before vector matching", async () => fixture(async () => {
  const provider = fixtureProvider();
  let db = openDatabase();
  try {
    seed(db, "local-one", project.projectId, "First local");
    seed(db, "local-two", project.projectId, "Second local");
    seed(db, "other-one", otherProject.projectId, "First foreign");
    seed(db, "wrong-branch", project.projectId, "First secret branch", { branch: "other" });
    seed(db, "superseded", project.projectId, "First old", { status: "superseded" });
    seed(db, "candidate", project.projectId, "First candidate", { status: "candidate" });
    assert.equal((await backfillEmbeddings(db, project, provider, { limit: 1 })).completed, 1);
    assert.equal(searchSemantic(db, project, provider, encodeVector([1, 0, 0], 3)).reason, "SEMANTIC_INDEX_INCOMPLETE");
  } finally { db.close(); }
  db = openDatabase();
  try {
    assert.equal((await backfillEmbeddings(db, project, provider, { limit: 1 })).index.coverage, 1);
    assert.equal((await backfillEmbeddings(db, project, provider, { limit: 1 })).completed, 0);
    await backfillEmbeddings(db, otherProject, provider);
    await backfillEmbeddings(db, memoryVisibility(project.projectId, { ...revision, branch: "other" }), provider);
    const result = searchSemantic(db, { ...project, historical: 1 }, provider, encodeVector([1, 0, 0], 3));
    assert.deepEqual(result.hits, [{ id: "local-one", similarity: 1 }]);
    assert.equal(result.coverage, 1);
    assert.equal(searchSemantic(db, project, fixtureProvider({ modelRevision: "test-2" }), encodeVector([1, 0, 0], 3)).reason, "SEMANTIC_INDEX_INCOMPLETE");
    assert.throws(() => registerEmbeddingModel(db, project.projectId, fixtureProvider({ dimension: 2 })), /EMBEDDING_DIMENSION_MISMATCH/);
    const exact = { id: "local-two", match_kind: "exact_identifier" as const, matched_terms: ["fixture"] };
    assert.deepEqual(fuseMemoryRanks([exact], result.hits, 2).map(({ id }) => id), ["local-two", "local-one"]);
    let elapsed = 0;
    assert.equal(searchSemantic(db, project, provider, encodeVector([1, 0, 0], 3), {
      now: () => (elapsed += 100), timeBudgetMs: 10,
    }).reason, "SEMANTIC_SCAN_TIMEOUT");
    db.prepare("UPDATE memories SET status='stale' WHERE id='local-one'").run();
    assert.equal(db.prepare("SELECT count(*) FROM memory_embedding_chunks WHERE memory_id='local-one'").pluck().get(), 0);
    db.prepare("DELETE FROM memories WHERE id='local-two'").run();
    assert.equal(db.prepare("SELECT count(*) FROM embedding_jobs WHERE memory_id='local-two'").pluck().get(), 0);
    assert.equal(removeEmbeddingModel(db, project.projectId, provider), true);
    assert.equal(embeddingStatus(db, otherProject, provider).coverage, 1);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { db.close(); }
}));

test("transient provider failure retries, and a changed source cannot save a previously leased vector", async () => fixture(async () => {
  const db = openDatabase();
  try {
    seed(db, "retry-one", project.projectId, "First retry");
    let now = 1_000;
    const stalled = fixtureProvider({ embedDocuments: () => new Promise(() => {}) });
    const timedOut = await backfillEmbeddings(db, project, stalled, { now: () => now, timeoutMs: 10 });
    assert.equal(timedOut.retry, 1);
    assert.deepEqual(db.prepare("SELECT status,last_error_class FROM embedding_jobs").get(), { status: "retry", last_error_class: "EMBEDDING_TIMEOUT" });
    assert.equal((await backfillEmbeddings(db, project, fixtureProvider(), { now: () => now })).completed, 0);
    now += 1_000;
    const raced = fixtureProvider({
      embedDocuments: async (texts) => {
        const writer = openDatabase();
        try { writer.prepare("UPDATE memories SET title='Second after race' WHERE id='retry-one'").run(); }
        finally { writer.close(); }
        return texts.map(() => [1, 0, 0]);
      },
    });
    assert.equal((await backfillEmbeddings(db, project, raced, { now: () => now })).skipped, 1);
    assert.equal(db.prepare("SELECT count(*) FROM memory_embedding_chunks").pluck().get(), 0);
    assert.equal((await backfillEmbeddings(db, project, fixtureProvider(), { now: () => now })).completed, 1);
    assert.deepEqual(searchSemantic(db, project, fixtureProvider(), encodeVector([1, 0, 0], 3)).hits, []);
  } finally { db.close(); }
}));

test("query cache is scoped to project/model with cancellation and dry shadow behavior", async () => fixture(async () => {
  const db = openDatabase();
  const prior = process.env.CODEPILOT_MEMORY_SEMANTIC;
  const priorManifest = process.env.CODEPILOT_MEMORY_EMBEDDING_MANIFEST;
  try {
    let calls = 0;
    const provider = fixtureProvider({ embedQuery: async () => { calls++; return [1, 0, 0]; } });
    await embedSearchQuery(project.projectId, provider, "a fixture query");
    await embedSearchQuery(project.projectId, provider, "a fixture query");
    assert.equal(calls, 1);
    await embedSearchQuery(otherProject.projectId, provider, "a fixture query");
    assert.equal(calls, 2);
    await embedSearchQuery(project.projectId, fixtureProvider({ modelRevision: "test-3", embedQuery: provider.embedQuery }), "a fixture query");
    assert.equal(calls, 3);
    purgeEmbeddingQueryCache(project.projectId);
    await embedSearchQuery(project.projectId, provider, "a fixture query");
    assert.equal(calls, 4);
    await assert.rejects(embedSearchQuery(project.projectId, provider, "password=secret-fixture"), /EMBEDDING_QUERY_SENSITIVE/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(embeddingDeadline(abort.signal, 1000, async () => "success"), /EMBEDDING_CANCELLED/);
    delete process.env.CODEPILOT_MEMORY_SEMANTIC;
    assert.equal((await getShadowState(db, project)).reason, "SEMANTIC_DISABLED");
    process.env.CODEPILOT_MEMORY_SEMANTIC = "shadow";
    delete process.env.CODEPILOT_MEMORY_EMBEDDING_MANIFEST;
    assert.equal((await getShadowState(db, project)).reason, "SEMANTIC_PROVIDER_UNAVAILABLE");
  } finally {
    if (prior === undefined) delete process.env.CODEPILOT_MEMORY_SEMANTIC; else process.env.CODEPILOT_MEMORY_SEMANTIC = prior;
    if (priorManifest === undefined) delete process.env.CODEPILOT_MEMORY_EMBEDDING_MANIFEST; else process.env.CODEPILOT_MEMORY_EMBEDDING_MANIFEST = priorManifest;
    purgeEmbeddingQueryCache(project.projectId);
    purgeEmbeddingQueryCache(otherProject.projectId);
    db.close();
  }
}));


test("adaptive router skips expensive work for exact and strong lexical hits and falls back safely", async () => fixture(async () => {
  const { routeAdaptive } = await import("./retrieval/adaptive.js");
  const { syncLexicalIndex } = await import("./retrieval/lexical-index.js");
  const db = openDatabase();
  const flags = [process.env.CODEPILOT_MEMORY_SEMANTIC, process.env.CODEPILOT_MEMORY_FRESHNESS_V2];
  try {
    seed(db, "exact", project.projectId, "LEDGER_API_002");
    seed(db, "matrix", project.projectId, "Authorization Matrix");
    seed(db, "foreign", otherProject.projectId, "Authorization Matrix");
    seed(db, "hidden", project.projectId, "Authorization Matrix", { status: "candidate" });
    syncLexicalIndex(db, project.projectId);
    const scope = { ...project, evidenceAware: 1 };
    process.env.CODEPILOT_MEMORY_SEMANTIC = "active";
    process.env.CODEPILOT_MEMORY_FRESHNESS_V2 = "1";
    let calls = 0;
    const fail = async () => { calls++; return { reason: "EMBEDDING_TIMEOUT", invoked: true }; };
    for (const query of ["LEDGER_API_002", "Authorization Matrix"]) {
      const got = await routeAdaptive(db, scope, query, 5, "auto", [], fail);
      assert.equal(got.diagnostics.semantic_invoked, false);
      assert.equal(got.hits.length, 1);
    }
    assert.equal(calls, 0);
    const expanded = await routeAdaptive(db, scope, "核決矩陣", 5, "auto", ["Authorization Matrix", "Authorization Matrix"], fail);
    assert.equal(expanded.hits[0]?.id, "matrix");
    assert.equal(expanded.diagnostics.expansion_count, 1);
    assert.equal(expanded.diagnostics.reason, "SUFFICIENT_EXPANDED_LEXICAL_RELEVANCE");
    assert.equal(expanded.diagnostics.degraded, false);
    assert.equal(calls, 0);
    const explicit = await routeAdaptive(db, scope, "Authorization Matrix", 5, "hybrid", [], fail);
    assert.equal(explicit.diagnostics.semantic_invoked, true);
    assert.equal(explicit.hits[0]?.id, "matrix");
    assert.equal(calls, 1);
    const lexical = await routeAdaptive(db, scope, "未知概念", 5, "lexical", [], fail);
    assert.equal(lexical.diagnostics.reason, "LEXICAL_REQUESTED");
    const historical = await routeAdaptive(db, {...scope,historical:1}, "未知概念", 5, "hybrid", [], fail);
    assert.equal(historical.diagnostics.reason, "SEMANTIC_HISTORICAL_UNSUPPORTED");
    assert.equal(calls, 1);
    process.env.CODEPILOT_MEMORY_SEMANTIC = "shadow";
    const shadow = await routeAdaptive(db, scope, "未知概念", 5, "hybrid", [], fail);
    assert.equal(shadow.diagnostics.reason, "SEMANTIC_SHADOW_ONLY");
    assert.equal(calls, 1);
    delete process.env.CODEPILOT_MEMORY_SEMANTIC;
    const disabled = await routeAdaptive(db, scope, "未知概念", 5, "auto", [], fail);
    assert.equal(disabled.diagnostics.reason, "SEMANTIC_DISABLED");
    assert.equal(disabled.diagnostics.degraded, false);
    assert.equal(calls, 1);
    await assert.rejects(routeAdaptive(db, scope, "未知", 5, "auto", ["a","b","c","d"]), /INVALID_MEMORY_QUERY/);
  } finally {
    for (const [index,key] of ["CODEPILOT_MEMORY_SEMANTIC","CODEPILOT_MEMORY_FRESHNESS_V2"].entries()) {
      const value=flags[index];
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    db.close();
  }
}));

test("adaptive hybrid uses real index and rank fusion with a synthetic provider and reports missing model", async () => fixture(async () => {
  const { routeAdaptive, semanticAttempt } = await import("./retrieval/adaptive.js");
  const { syncLexicalIndex } = await import("./retrieval/lexical-index.js");
  const db = openDatabase();
  const previous = [process.env.CODEPILOT_MEMORY_SEMANTIC, process.env.CODEPILOT_MEMORY_FRESHNESS_V2];
  try {
    seed(db, "local-one", project.projectId, "First settlement");
    seed(db, "local-two", project.projectId, "Second local");
    seed(db, "foreign", otherProject.projectId, "First foreign");
    seed(db, "hidden", project.projectId, "First candidate", { status: "candidate" });
    syncLexicalIndex(db, project.projectId);
    const scope = {...project,evidenceAware:1};
    const provider = fixtureProvider();
    await backfillEmbeddings(db, scope, provider);
    await backfillEmbeddings(db, otherProject, provider);
    process.env.CODEPILOT_MEMORY_SEMANTIC = "active";
    process.env.CODEPILOT_MEMORY_FRESHNESS_V2 = "1";
    const result = await routeAdaptive(db, scope, "交易不能重複", 5, "auto", [],
      (db,scope,query,hits,limit) => semanticAttempt(db,scope,query,hits,limit,async () => provider));
    assert.equal(result.diagnostics.strategy_used, "hybrid");
    assert.equal(result.diagnostics.semantic_ready, true);
    assert.deepEqual(result.hits, []);
    assert.equal(result.diagnostics.relevance_review_required,true);
    assert.equal(result.candidates?.[0]?.id,"local-one");
    assert.equal(result.candidates?.[0]?.semantic_rank,1);
    assert.equal(result.candidates?.[0]?.similarity,1);
    assert.ok(result.candidates?.every(c=>c.id!=="foreign"&&c.id!=="hidden"));
    const {candidateLeads}=await import("./retrieval/candidates.js");
    const leads=candidateLeads(db,scope,result.candidates??[]);
    assert.ok(leads.length>0&&leads.every(c=>c.relevance_status==="unreviewed"&&!c.usable_as_current_fact));
    const missingId=await routeAdaptive(db,scope,"MISSING_UNDEFINED_009",5,"hybrid",["First settlement"],()=>{throw Error("must not invoke");});
    assert.equal(missingId.diagnostics.reason,"EXACT_IDENTIFIER_NOT_FOUND");
    assert.deepEqual(missingId.hits,[]);
    assert.equal(missingId.diagnostics.semantic_invoked,false);
    const strong=await routeAdaptive(db,scope,"First settlement",5,"auto",["Second local"],()=>{throw Error("must not invoke");});
    assert.deepEqual(strong.hits.map(h=>h.id),["local-one"]);
    assert.equal(strong.diagnostics.expansions_skipped,true);
    assert.equal(strong.diagnostics.expansion_count,0);
    const weak=await routeAdaptive(db,scope,"完全陌生問題",5,"auto",[],async()=>({reason:"EMBEDDING_TIMEOUT",invoked:true}));
    assert.equal(weak.diagnostics.degraded,true);
    const missing = await routeAdaptive(db, scope, "First settlement", 5, "hybrid", [],
      (db,scope,query,hits,limit) => semanticAttempt(db,scope,query,hits,limit,async () => undefined));
    assert.equal(missing.diagnostics.reason, "SEMANTIC_PROVIDER_UNAVAILABLE");
    assert.equal(missing.hits[0]?.id, "local-one");
    assert.equal(missing.diagnostics.semantic_invoked, false);
    const incomplete = await routeAdaptive(db, scope, "First settlement", 5, "hybrid", [],
      (db,scope,query,hits,limit) => semanticAttempt(db,scope,query,hits,limit,async () => fixtureProvider({modelRevision:"unindexed"})));
    assert.equal(incomplete.diagnostics.reason, "SEMANTIC_INDEX_INCOMPLETE");
    process.env.CODEPILOT_MEMORY_FRESHNESS_V2 = "0";
    const gated = await routeAdaptive(db, scope, "First settlement", 5, "hybrid", [],
      () => { throw Error("must not run"); });
    assert.equal(gated.diagnostics.reason, "SEMANTIC_FRESHNESS_REQUIRED");
  } finally {
    for (const [i,key] of ["CODEPILOT_MEMORY_SEMANTIC","CODEPILOT_MEMORY_FRESHNESS_V2"].entries()) {
      const value=previous[i]; if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    purgeEmbeddingQueryCache(project.projectId);
    db.close();
  }
}));

test("agent candidate previews retain ranked IDs within serialized UTF-8 budget and scope",async()=>fixture(async()=>{
  const {candidateLeads,CANDIDATE_PREVIEW_BYTES}=await import("./retrieval/candidates.js");
  const db=openDatabase();
  try{
    for(let i=0;i<20;i++){
      seed(db,"rank-"+i,project.projectId,"多語知識標題".repeat(20)+i);
      db.prepare("UPDATE memories SET body=? WHERE id=?").run("中文與英文內容🐈‍⬛".repeat(200),"rank-"+i);
    }
    seed(db,"foreign-preview",otherProject.projectId,"Hidden");
    const rank=Array.from({length:20},(_,i)=>({id:"rank-"+i,match_kind:"semantic" as const,fusion_score:1/(61+i),semantic_rank:i+1,similarity:.8}));
    const leads=candidateLeads(db,project,rank);
    assert.equal(leads.length,20);
    assert.deepEqual(leads.map(x=>x.id),rank.map(x=>x.id));
    assert.ok(Buffer.byteLength(JSON.stringify(leads),"utf8")<=CANDIDATE_PREVIEW_BYTES);
    assert.ok(leads.every(x=>x.preview_truncated&&!x.usable_as_current_fact&&x.relevance_status==="unreviewed"));
    assert.deepEqual(candidateLeads(db,project,[{...rank[0]!,id:"foreign-preview"}]),[]);
  }finally{db.close();}
}));
