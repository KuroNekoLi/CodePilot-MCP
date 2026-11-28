import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { configuredEmbeddingProvider } from "../dist/memory/embedding/llama.js";
import { chunkMemory, encodeVector, vectorSimilarity } from "../dist/memory/embedding/vector.js";
import { normalizeText } from "../dist/memory/retrieval/normalize.js";
import { fuseMemoryRanks } from "../dist/memory/embedding/search.js";
import { summarize } from "./memory-evaluation-metrics.mjs";
const src=await readFile(new URL("memory-semantic-benchmark.mjs",import.meta.url),"utf8");
const {docs,queries}=runInNewContext(src.slice(src.indexOf("const docs ="),src.indexOf("const real ="))+";({docs,queries})");
const local=docs.filter(d=>d[0]!=="m-other"),texts=local.map(d=>chunkMemory(d[1],d[2]).chunks[0]);
const manifest=JSON.parse(await readFile(process.env.CODEPILOT_MEMORY_EMBEDDING_MANIFEST,"utf8"));
const provider=await configuredEmbeddingProvider();
if(!(await provider.health(AbortSignal.timeout(30000))).ready)throw Error("ARTIFACT_INVALID");
const scratch=await mkdtemp(join(tmpdir(),"codepilot-sem-audit-"));
const signal=()=>AbortSignal.timeout(30000);
const norm=v=>Math.hypot(...v);
const sim=(a,b)=>vectorSimilarity(encodeVector(a,384),encodeVector(b,384));
const input=join(scratch,"input");
let metadata;
function direct(items,pooling="mean",normalization="2"){
 const separator="<#audit#>";
 return (async()=>{await writeFile(input,items.join(separator),{mode:0o600});const stderr=join(scratch,"stderr");
 const {open}=await import("node:fs/promises");const fd=await open(stderr,"w");
 try{
 const raw=execFileSync(manifest.runner_path,["--offline","--model",manifest.model_path,"--file",input,"--embd-separator",separator,"--embd-normalize",normalization,"--embd-output-format","array","--ctx-size","4096","--batch-size","4096","--ubatch-size","4096","--n-gpu-layers","0","--pooling",pooling],{encoding:"utf8",timeout:30000,maxBuffer:2*1024*1024,stdio:["ignore","pipe",fd.fd]});
 if(!metadata)metadata=(await readFile(stderr,"utf8")).split("\n").filter(l=>/general.architecture|context_length|pooling_type|tokenizer.ggml.model|tokenizer.ggml.pre|n_vocab|n_embd|n_ctx_train|n_ctx_per_seq/.test(l));
 return JSON.parse(raw);
 }finally{await fd.close();}})();
}
function matrix(q,d){return queries.map((row,i)=>({id:row.id,expected:row.expected,exact:!!row.exact,scores:local.map((doc,j)=>({id:doc[0],similarity:sim(q[i],d[j])})).sort((a,b)=>b.similarity-a.similarity)}));}
function metrics(rows,threshold,topK=5,margin=0){
 const cases=rows.map(row=>{let hits=row.scores.filter(s=>s.similarity>=threshold);if(row.scores[0].similarity-row.scores[1].similarity<margin)hits=[];return {relevant:row.expected?{[row.expected]:3}:{},retrieved:fuseMemoryRanks(row.exact?[{id:row.expected,match_kind:"exact_identifier",matched_terms:[]}]:[],hits.slice(0,topK),5).map(h=>h.id),exact:row.exact};});
 return summarize(cases);
}
try{
 const passages=await provider.embedDocuments(texts,signal());
 const q=[];for(const row of queries)q.push(await provider.embedQuery(normalizeText(row.text),signal()));
 const base=matrix(q,passages);
 const batched=await direct(queries.map(row=>"query: "+normalizeText(row.text)));
 const single=await direct(["passage: "+texts[0]]);
 const directDocs=await direct(texts.map(t=>"passage: "+t));
 const noPrefixQ=await direct(queries.map(row=>normalizeText(row.text)));
 const noPrefixD=await direct(texts);
 const wrongQ=await direct(queries.map(row=>"passage: "+normalizeText(row.text)));
 const clsQ=await direct(queries.map(row=>"query: "+normalizeText(row.text)),"cls");
 const clsD=await direct(texts.map(t=>"passage: "+t),"cls");
 const raw=await direct(["query: "+normalizeText(queries[0].text)],"mean","-1");
 const variants={base,no_prefix:matrix(noPrefixQ,noPrefixD),wrong_query_prefix:matrix(wrongQ,directDocs),cls:matrix(clsQ,clsD)};
 const thresholds=[.65,.68,.70,.72,.74,.75,.76,.77,.78,.79,.80,.81,.82,.83,.84,.85,.86,.88,.90];
 const sweep=thresholds.map(t=>({threshold:t,...metrics(base,t)}));
 const policySweep=thresholds.flatMap(t=>[1,2,3,5].flatMap(k=>[0,.01,.02,.03,.05].map(m=>({threshold:t,topK:k,margin:m,...metrics(base,t,k,m)}))));
 const variantsSummary=Object.fromEntries(Object.entries(variants).map(([k,v])=>[k,{threshold_08:metrics(v,.8),unfiltered_top1:metrics(v,0,1),rows:v}]));
 console.log(JSON.stringify({provider:{id:provider.id,revision:provider.modelRevision,dimension:provider.dimension},corpus_sha256:createHash("sha256").update(JSON.stringify({docs,queries})).digest("hex"),metadata,preprocessing:{chunks:texts,chunk_counts:local.map(d=>chunkMemory(d[1],d[2]).chunks.length),max_norm_error:Math.max(...[...q,...passages].map(v=>Math.abs(norm(v)-1))),batch_query_min_cos:Math.min(...q.map((v,i)=>sim(v,batched[i]))),batch_document_min_cos:Math.min(...passages.map((v,i)=>sim(v,directDocs[i]))),single_document_cos:sim(passages[0],single[0]),raw_norm:norm(raw[0]),raw_vs_normalized_cos:sim(raw[0],q[0])},variants:variantsSummary,sweep,policy_sweep:policySweep},null,2));
}finally{await rm(scratch,{recursive:true,force:true});}
