import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile} from 'node:fs/promises';
import {getApprovedProject,resolveProjectFilePath} from '../workspace/registry.js';
import {loadSourceSnapshot,saveSourceSnapshot,withKnowledgeDatabase,type SourceSnapshot,type StoredSnapshot} from './store.js';
import {SourceReader,analyzeSource,ANALYZER_VERSION,digest} from './source.js';
import {enrichGbp} from './gbp.js';
import {defaultBudget,type Budget,type Section} from './model.js';
const exec=promisify(execFile);
export async function gitState(projectId:string){
 const project=await getApprovedProject(projectId),env={...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_PAGER:'cat'};
 for(const key of Object.keys(env))if(key.startsWith('GIT_')&&!['GIT_OPTIONAL_LOCKS','GIT_TERMINAL_PROMPT','GIT_PAGER'].includes(key))delete (env as Record<string,string|undefined>)[key];
 try{
  const options={cwd:project.canonical_root,env,timeout:3000,maxBuffer:1024*1024};
  const [head,branch,status]=await Promise.all([exec('git',['rev-parse','HEAD'],options),exec('git',['symbolic-ref','--short','-q','HEAD'],options).catch(()=>({stdout:'DETACHED'})),exec('git',['-c','core.fsmonitor=false','status','--porcelain=v1','-z','--untracked-files=no'],options)]);
  return {available:true,head:head.stdout.trim(),branch:branch.stdout.trim().replace(/[^\w./-]/g,'').slice(0,255),dirty:status.stdout.length>0,validation_basis:'dependency_content_hashes'};
 }catch{return {available:false,head:null,branch:null,dirty:null,validation_basis:'dependency_content_hashes',reason:'GIT_UNAVAILABLE_OR_NOT_REPOSITORY'};}
}
const cacheError=(e:unknown)=>e instanceof Error&&/^PPI_(DATABASE_|SCHEMA_)/.test(e.message);
export type LookupOptions={force_refresh?:boolean;budget?:Partial<Budget>;validate_only?:boolean};
async function lookupImpl(projectId:string,sourcePath:string,options:LookupOptions={}){
 const started=performance.now();
 const remainingBudget=()=>{const remaining=(options.budget?.timeout_ms??defaultBudget.timeout_ms)-(performance.now()-started);if(remaining<=0)throw new Error('PPI_TIMEOUT');return {...options.budget,timeout_ms:remaining};};
 await resolveProjectFilePath(projectId,sourcePath);
 let previous:StoredSnapshot|null=null,cacheWarning:string|null=null;
 try{previous=await loadSourceSnapshot(projectId,sourcePath);}catch(e){if(!cacheError(e))throw e;cacheWarning=(e as Error).message;}
 const git=await gitState(projectId),validator=new SourceReader(projectId,remainingBudget()),changes:string[]=[],commentChanges:string[]=[],changedSections=new Set<Section>();
 let discoveryChanged=false;
 if(previous?.snapshot.knowledge&&!options.force_refresh){
  const knowledge=previous.snapshot.knowledge;
  for(const file of knowledge.files){
   validator.previousFiles.set(file.path,file);
   const text=await validator.optional(file.path,file.section);
   if(text===null){changes.push(file.path);changedSections.add(file.section);continue;}
   const current=validator.knowledge.files.find(f=>f.path===file.path)!;
   if(current.sha256!==file.sha256){if(current.semantic_sha256===file.semantic_sha256)commentChanges.push(file.path);else {changes.push(file.path);changedSections.add(file.section);}}
  }
  for(const directory of knowledge.discovery){await validator.directory(directory.path);if(validator.knowledge.discovery.at(-1)?.sha256!==directory.sha256)discoveryChanged=true;}
 }
 const compatible=previous?.snapshot.analyzer_version===ANALYZER_VERSION&&Boolean(previous.snapshot.knowledge)&&previous.snapshot.dependency_complete;
 const hit=Boolean(previous)&&compatible&&!changes.length&&!discoveryChanged&&!options.force_refresh;
 if(hit||options.validate_only){
  return summarize(previous,hit?'CACHE_HIT':'STALE',git,{files_read:validator.reads,files_analyzed:0,bytes_read:validator.bytes,duration_ms:performance.now()-started,graph_nodes_visited:previous?.snapshot.knowledge?.nodes.length??0},changes,commentChanges,cacheWarning);
 }
 let mode:'FULL_REANALYSIS'|'PARTIAL_REANALYSIS'=previous&&compatible&&!options.force_refresh&&!discoveryChanged?'PARTIAL_REANALYSIS':'FULL_REANALYSIS';
 if(mode==='FULL_REANALYSIS')for(const s of ['source','bff','authentication','transform'] as const)changedSections.add(s);
 if(commentChanges.length)changedSections.add('source');
 if(changedSections.has('bff')){changedSections.add('authentication');changedSections.add('transform');}
 const reader=new SourceReader(projectId,remainingBudget(),validator.visitedFiles);let snapshot:SourceSnapshot;
 const old=previous?.snapshot;
 if(!changedSections.has('source')&&old?.knowledge){
  snapshot={...old};
  reader.knowledge.files=old.knowledge.files.filter(f=>!changedSections.has(f.section));
  reader.knowledge.nodes=old.knowledge.nodes.filter(n=>!changedSections.has(n.section));
  reader.knowledge.edges=old.knowledge.edges.filter(e=>!changedSections.has(e.section));
  reader.knowledge.uncertainties=[...old.knowledge.uncertainties];
 }else{
  snapshot=await analyzeSource(reader,sourcePath);
  // A source edit can change referenced APIs: conservatively rebuild its downstream closure.
  for(const s of ['bff','authentication','transform'] as const)changedSections.add(s);
 }
 let partial=false;
 try{await enrichGbp(reader,snapshot,[...changedSections]);}catch(e){if(e instanceof Error&&/^PPI_(?:.*BUDGET_EXCEEDED|TIMEOUT|CANCELLED)$/.test(e.message)){partial=true;reader.uncertain(e.message);}else throw e;}
 const ids=new Set(reader.knowledge.nodes.map(n=>n.id));reader.knowledge.edges=reader.knowledge.edges.filter(e=>ids.has(e.from)&&ids.has(e.to));
 reader.knowledge.discovery=[...new Map(reader.knowledge.discovery.map(d=>[d.path,d])).values()];
 if(!changedSections.has('source')&&old?.knowledge)for(const d of old.knowledge.discovery)if(!reader.knowledge.discovery.some(x=>x.path===d.path))reader.knowledge.discovery.push(d);
 reader.knowledge.git={available:git.available,head:git.head,branch:git.branch,dirty:git.dirty};
 snapshot={...snapshot,knowledge:reader.knowledge,dependencies:reader.knowledge.files.map(f=>({path:f.path,sha256:f.sha256,line_start:1,line_end:reader.texts.get(f.path)?.split(/\r?\n/).length??1}))};
 partial ||=!snapshot.dependency_complete||reader.knowledge.uncertainties.some(c=>/^PPI_/.test(c));
 let saved:StoredSnapshot|null=null,stabilityReads=0,stabilityBytes=0;
 // Detect mid-analysis edits before publishing a generation. Old data is retained on failure.
 if(!partial)for(const f of reader.knowledge.files){reader.check();const p=await resolveProjectFilePath(projectId,f.path);const bytes=await readFile(p.realFile);stabilityReads++;stabilityBytes+=bytes.length;if(digest(bytes)!==f.sha256)throw new Error('PPI_SOURCE_CHANGED_DURING_ANALYSIS');}
 if(!partial&&!cacheWarning){
  if(previous&&changes.length)withKnowledgeDatabase(db=>db.prepare('INSERT INTO ppi_invalidation_events(analysis_id,reason,changed_paths_json,created_at) VALUES(?,?,?,?)').run(previous!.analysis_id,mode,JSON.stringify(changes),new Date().toISOString()));
  try{saved=await saveSourceSnapshot(projectId,snapshot,previous?.revision??0);}catch(e){if(!cacheError(e))throw e;cacheWarning=(e as Error).message;}
 }
 const record=saved??{analysis_id:'UNPERSISTED',revision:0,created_at:new Date().toISOString(),validation_state:'UNKNOWN' as const,cache_state:'UNVALIDATED' as const,snapshot};
 return {...summarize(record,mode,git,{files_read:validator.reads+reader.reads+stabilityReads,files_analyzed:reader.reads,bytes_read:validator.bytes+reader.bytes+stabilityBytes,duration_ms:performance.now()-started,graph_nodes_visited:reader.knowledge.nodes.length},changes,commentChanges,cacheWarning),partial,reanalysis_scope:[...changedSections]};
}
function summarize(record:StoredSnapshot|null,mode:string,git:Awaited<ReturnType<typeof gitState>>,metrics:{files_read:number;files_analyzed:number;bytes_read:number;duration_ms:number;graph_nodes_visited:number},changes:string[],comments:string[],warning:string|null){
 const snapshot=record?.snapshot,knowledge=snapshot?.knowledge;
 return {analysis_id:record?.analysis_id??null,revision:record?.revision??null,cache_state:mode,validation_state:snapshot?.endpoints.some(e=>e.resolution==='resolved')&&mode!=='STALE'?'SOURCE_VERIFIED':'UNKNOWN',runtime_state:'RUNTIME_UNVERIFIED',
  api_summary:snapshot?.endpoints??[],dependencies:knowledge?.files.map(f=>({path:f.path,section:f.section,sha256:f.sha256}))??[],
  downstream:knowledge?.nodes.filter(n=>n.kind==='downstream')??[],authentication_dependencies:knowledge?.nodes.filter(n=>n.kind==='authentication'||n.kind==='configuration')??[],
  changed_dependency_count:changes.length,changed_paths:changes,comment_only_changes:comments,evidence_line_basis:comments.length?'original_snapshot_lines':'snapshot_lines',remaining_uncertainty:knowledge?.uncertainties??[],
  dependency_complete:snapshot?.dependency_complete??false,git,metrics:{...metrics,cache_hit_rate:mode==='CACHE_HIT'?1:0},cache_warning:warning,partial:!(snapshot?.dependency_complete??false),reanalysis_scope:mode==='CACHE_HIT'?[]:['source']};
}

/** Budget/cancellation failures return bounded stale evidence, never a cache hit. */
export async function projectKnowledge(projectId:string,sourcePath:string,options:LookupOptions={}){
 try{return await lookupImpl(projectId,sourcePath,options);}catch(error){
  if(!(error instanceof Error)||!/^PPI_(?:.*BUDGET_EXCEEDED|TIMEOUT|CANCELLED)$/.test(error.message))throw error;
  const record=await loadSourceSnapshot(projectId,sourcePath).catch(()=>null);
  const unavailable={available:false,head:null,branch:null,dirty:null,validation_basis:'not_validated',reason:error.message};
  return {...summarize(record,'STALE',unavailable,{files_read:0,files_analyzed:0,bytes_read:0,duration_ms:0,graph_nodes_visited:0},[],[],error.message),partial:true,remaining_uncertainty:[...(record?.snapshot.knowledge?.uncertainties??[]),error.message],metrics_incomplete:true};
 }
}
