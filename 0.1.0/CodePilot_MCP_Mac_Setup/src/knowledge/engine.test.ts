import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm,rename} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {projectKnowledge} from './engine.js';import {impact,queryGraph} from './graph.js';
import {SourceReader,analyzeSource} from './source.js';import {saveSourceSnapshot,loadSourceSnapshot} from './store.js';
async function fixture(run:(p:string,r:string,git:(...args:string[])=>string)=>Promise<void>){
 const temp=await mkdtemp(join(tmpdir(),'ppi-engine-')),prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(temp,'data');
 try{const r=join(temp,'root');await mkdir(r);const p=await approveProjectRegistration((await requestProjectRegistration(r)).request_id,'read_only');const git=(...args:string[])=>execFileSync('git',args,{cwd:r,encoding:'utf8',stdio:['ignore','pipe','pipe']});git('init','-b','main');git('config','user.email','fixture@example.invalid');git('config','user.name','fixture');await writeFile(join(r,'screen.ts'),source('/one'));git('add','.');git('commit','-m','initial');await run(p.project_id,r,git);}
 finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(temp,{recursive:true,force:true});}
}
const source=(url:string)=>`import {HttpClient} from '@angular/common/http';class S{constructor(private http:HttpClient){}run(){this.http.post('${url}',{value:1});}}`;
test('first analysis and second persisted cache hit expose measured work reduction',()=>fixture(async(p)=>{
 const first=await projectKnowledge(p,'screen.ts'),second=await projectKnowledge(p,'screen.ts');assert.equal(first.cache_state,'FULL_REANALYSIS');assert.equal(second.cache_state,'CACHE_HIT');assert.equal(second.analysis_id,first.analysis_id);assert.equal(second.metrics.files_analyzed,0);assert.ok(first.metrics.files_read>second.metrics.files_read);
}));
test('comment-only edits and commit/branch changes with identical content reuse mappings',()=>fixture(async(p,r,git)=>{
 await projectKnowledge(p,'screen.ts');await writeFile(join(r,'screen.ts'),'// comment\n'+source('/one'));assert.equal((await projectKnowledge(p,'screen.ts')).cache_state,'CACHE_HIT');git('add','.');git('commit','-m','comment');git('checkout','-b','other');const same=await projectKnowledge(p,'screen.ts');assert.equal(same.cache_state,'CACHE_HIT');assert.equal(same.git.branch,'other');assert.equal(same.evidence_line_basis,'original_snapshot_lines');
}));
test('unstaged URL, staged body edits and revert invalidate by content rather than HEAD',()=>fixture(async(p,r,git)=>{
 await projectKnowledge(p,'screen.ts');await writeFile(join(r,'screen.ts'),source('/two'));const url=await projectKnowledge(p,'screen.ts');assert.equal(url.cache_state,'PARTIAL_REANALYSIS');assert.equal(url.api_summary[0]?.route_template,'/two');await writeFile(join(r,'screen.ts'),source('/two').replace('value:1','value:2'));git('add','.');const body=await projectKnowledge(p,'screen.ts');assert.equal(body.changed_dependency_count,1);git('commit','-m','changed');git('revert','--no-edit','HEAD');const reverted=await projectKnowledge(p,'screen.ts');assert.equal(reverted.api_summary[0]?.route_template,'/one');
}));
test('deleted dependencies, renamed files and Git unavailable are explicit',()=>fixture(async(p,r)=>{
 await projectKnowledge(p,'screen.ts');await rename(join(r,'screen.ts'),join(r,'renamed.ts'));await assert.rejects(projectKnowledge(p,'screen.ts'),/PATH_NOT_FOUND/);assert.equal((await projectKnowledge(p,'renamed.ts')).cache_state,'FULL_REANALYSIS');await rm(join(r,'.git'),{recursive:true,force:true});const noGit=await projectKnowledge(p,'renamed.ts');assert.equal(noGit.git.available,false);assert.equal(noGit.cache_state,'CACHE_HIT');
}));
test('graph persistence, reverse impact and cycles are bounded; transform does not change source ownership',()=>fixture(async(p)=>{
 const reader=new SourceReader(p),s=await analyzeSource(reader,'screen.ts');const api=reader.knowledge.nodes.find(n=>n.kind==='api')!.id;
 const t=reader.addNode('transform','request','transform','jolt.json'),a=reader.addNode('authentication','shared','authentication','headers.java');reader.edge(api,t,'transforms','transform');reader.edge(api,a,'authenticates','authentication');reader.edge(a,api,'depends_on','authentication');
 await saveSourceSnapshot(p,{...s,knowledge:reader.knowledge});const g=await queryGraph(p,'screen.ts',['headers.java']);assert.ok(g?.impact.nodes.some(n=>n.kind==='api'));assert.ok((g?.impact.visited_nodes??0)<10);const result=impact(reader.knowledge,['jolt.json']);assert.ok(result.nodes.some(n=>n.kind==='api'));assert.equal(reader.knowledge.files[0]?.section,'source');assert.ok((await loadSourceSnapshot(p,'screen.ts'))?.snapshot.knowledge?.edges.length);
}));

test('GBP fixture tracks s1/s2, authentication properties and transform-only recomputation',()=>fixture(async(p,r,git)=>{
 git('remote','add','origin','https://example.invalid/twn_ctbc_ec/gbp.git');
 const write=async(path:string,text:string)=>{await mkdir(join(r,path,'..'),{recursive:true});await writeFile(join(r,path),text);};
 const b='BFF/gbp2-extn-parent/',xml=b+'gbp2-extn-mw-api/src/main/resources/config/twct_api/dcisi/4002/service_bpm_dcisi_twct_4002.xml',jolt=b+'gbp2-extn-mw-api/src/main/resources/config/twct_api/dcisi/4002/jolt/rq.json';
 await write(b+'pom.xml','<project/>');await write(b+'gbp2-extn-mw-boot/src/main/resources/application.yml','ctbc: {}');await write('screen.ts',source('/twct-api/dcisi/list-dci-otmbp-setting-4002'));
 await write(xml,`<services namespace="service-bpm-dcisi-twct-4002"><service id="s1" header-inserter="sharedHeader"><communication><rest-service url="${'${SIP_URL}'}/list"><method type="post" request-type="mixed"/></rest-service></communication><request-transform value="/config/twct_api/dcisi/4002/jolt/rq.json"/></service><service id="s2"><communication><rest-service url="${'${CTBC_URL}'}/list"><method type="get" request-type="body"/></rest-service></communication></service></services>`);await write(jolt,'[]');
 const first=await projectKnowledge(p,'screen.ts');assert.equal(first.downstream.length,2);assert.match(first.downstream[0]!.label,/POST/);assert.match(first.downstream[1]!.label,/GET/);
 await write(jolt,'[{"operation":"shift","spec":{}}]');const changed=await projectKnowledge(p,'screen.ts');assert.equal(changed.cache_state,'PARTIAL_REANALYSIS');assert.deepEqual(changed.reanalysis_scope,['transform']);assert.deepEqual(changed.api_summary,first.api_summary);assert.ok(changed.metrics.files_analyzed<first.metrics.files_analyzed);assert.equal((await projectKnowledge(p,'screen.ts')).cache_state,'CACHE_HIT');
}));

test('validation budget failure retains last generation as stale and database corruption falls back safely',()=>fixture(async(p,r)=>{
 const saved=await projectKnowledge(p,'screen.ts');const abort=new AbortController();abort.abort();const stopped=await projectKnowledge(p,'screen.ts',{budget:{signal:abort.signal}});assert.equal(stopped.cache_state,'STALE');assert.equal(stopped.analysis_id,saved.analysis_id);assert.equal(stopped.partial,true);
 const {getDatabasePath}=await import('../memory/tasks.js');await writeFile(getDatabasePath(),'invalid sqlite');const fallback=await projectKnowledge(p,'screen.ts');assert.equal(fallback.analysis_id,'UNPERSISTED');assert.equal(fallback.api_summary[0]?.route_template,'/one');assert.equal(fallback.cache_warning,'PPI_DATABASE_CORRUPT');
}));

test('new higher-priority import candidates invalidate a previously cached index module',()=>fixture(async(p,r)=>{
 await mkdir(join(r,'api'));
 await writeFile(join(r,'api/index.ts'),`export class Api{constructor(private http:HttpClient){}load(){this.http.get('/old');}}`);
 await writeFile(join(r,'screen.ts'),`import {Api} from './api';class S{constructor(private api:Api){}run(){this.api.load();}}`);
 const first=await projectKnowledge(p,'screen.ts');assert.equal(first.api_summary[0]?.route_template,'/old');
 await writeFile(join(r,'api.ts'),`export class Api{constructor(private http:HttpClient){}load(){this.http.get('/new');}}`);
 const next=await projectKnowledge(p,'screen.ts');assert.equal(next.cache_state,'FULL_REANALYSIS');assert.equal(next.api_summary[0]?.route_template,'/new');
}));

test('impact query limits bound both initially affected nodes and reverse traversal',()=>fixture(async(p)=>{
 const reader=new SourceReader(p),s=await analyzeSource(reader,'screen.ts');const api=reader.knowledge.nodes.find(n=>n.kind==='api')!.id;
 const one=reader.addNode('authentication','one','authentication','header.java'),two=reader.addNode('authentication','two','authentication','header.java');reader.edge(api,one,'authenticates','authentication');reader.edge(api,two,'authenticates','authentication');
 await saveSourceSnapshot(p,{...s,knowledge:reader.knowledge});const graph=await queryGraph(p,'screen.ts',['header.java'],1);assert.equal(graph?.impact.nodes.length,1);assert.equal(graph?.impact.truncated,true);
}));
