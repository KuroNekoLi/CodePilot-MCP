// Reproducible synthetic fixture; never touches GBP or the real project registry.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {execFileSync} from 'node:child_process';
import {requestProjectRegistration,approveProjectRegistration} from '../dist/workspace/registry.js';
import {projectKnowledge} from '../dist/knowledge/engine.js';
const [output]=process.argv.slice(2);if(!output)throw Error('Usage: node scripts/benchmark-ppi.mjs REPORT_FILE');
const temp=await mkdtemp(join(tmpdir(),'ppi-benchmark-')),prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(temp,'data');
try{
 const root=join(temp,'fixture');await mkdir(root);const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:['ignore','pipe','pipe']});git('init','-b','main');git('config','user.name','PPI Fixture');git('config','user.email','fixture@example.invalid');git('remote','add','origin','https://example.invalid/twn_ctbc_ec/gbp.git');
 const files=new Map();const write=async(path,text)=>{await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),text);files.set(path,text);};
 const bff='BFF/gbp2-extn-parent/',base=bff+'gbp2-extn-mw-api/src/main/resources/config/twct_api/dcisi/4002/';
 await write(bff+'pom.xml','<project/>');await write(bff+'gbp2-extn-mw-boot/src/main/resources/application.yml','fixture: true');
 const padding=Array.from({length:1200},(_,i)=>`row${i}(){return {label:'Fixture row ${i}',widget:'text',width:120,visible:true,order:${i}};}`).join('\n');
 await write('screen.ts',`class Screen {constructor(private http:HttpClient){}run(){this.http.post('/twct-api/dcisi/list-dci-otmbp-setting-4002',{field:1});}\n${padding}\n}`);
 await write(base+'service_bpm_dcisi_twct_4002.xml',`<services namespace="service-bpm-dcisi-twct-4002"><service id="s1"><request-transform value="/config/twct_api/dcisi/4002/jolt/rq.json"/><communication><rest-service url="${'${downstreamBase}'}/list"><method type="post"/></rest-service></communication></service></services>`);
 await write(base+'jolt/rq.json','[{"operation":"shift","spec":{"field":"field"}}]');git('add','.');git('commit','-m','fixture');
 const project=await approveProjectRegistration((await requestProjectRegistration(root)).request_id,'read_only');
 const first=await projectKnowledge(project.project_id,'screen.ts'),second=await projectKnowledge(project.project_id,'screen.ts');
 let sourceBytes=0;for(const d of first.dependencies)sourceBytes+=Buffer.byteLength(files.get(d.path));
 await write(base+'jolt/rq.json','[{"operation":"shift","spec":{"field":"renamed-field"}}]');
 const partial=await projectKnowledge(project.project_id,'screen.ts');
 assert.equal(first.cache_state,'FULL_REANALYSIS');assert.equal(second.cache_state,'CACHE_HIT');assert.equal(second.metrics.files_analyzed,0);assert.equal(partial.cache_state,'PARTIAL_REANALYSIS');assert.deepEqual(partial.reanalysis_scope,['transform']);assert.deepEqual(partial.api_summary,first.api_summary);
 const compact=Buffer.byteLength(JSON.stringify(second));const summary=r=>({mode:r.cache_state,reanalysis_scope:r.reanalysis_scope,...r.metrics});
 const report={fixture:'synthetic GBP-shaped project, 1200 unrelated component methods, one source API and one Jolt transform',observed_at:new Date().toISOString(),first:summary(first),second:summary(second),single_dependency_change:summary(partial),context:{source_bytes:sourceBytes,compact_result_bytes:compact,approximate_context_reduction:1-compact/sourceBytes,basis:'Measured UTF-8 bytes; not tokenizer counts'},no_business_http:true};
 await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(temp,{recursive:true,force:true});}
