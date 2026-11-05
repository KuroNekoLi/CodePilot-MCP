import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { approveProjectRegistration, requestProjectRegistration } from '../workspace/registry.js';
import { extractFlowFacts, traceFullStack, javaParameterBindings } from './fullstack-analyzer.js';

test('fullstack traces configured Angular → BOA → bean → Java SQL and JOLT without confusing route keys', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'codepilot-fullstack-')); const prior = process.env.CODEPILOT_DATA_DIR; process.env.CODEPILOT_DATA_DIR = join(dir, 'state');
 try {
 const root = join(dir,'project'); await mkdir(root);
 const fixtures: Record<string,string> = {
  'ui.ts': `import {HttpClient} from '@angular/common/http'; class Screen { constructor(private http: HttpClient) {} load() { return this.http.post('/BFF/api/options', payload); } }`,
  'routes.sql': `-- INSERT INTO BOA_URIS(CHANNEL_ID,ENTITY_ID,URI_ID,URI,OPERATION_ID) VALUES(1,1,1,'/fake',2);\nINSERT INTO BOA_URIS(CHANNEL_ID,ENTITY_ID,URI_ID,URI,OPERATION_ID) VALUES(1,1,7,'/api/options',2);\nINSERT INTO BOA_URI_TXN_BPM_PROCESS_MPNG(CHANNEL_ID,ENTITY_ID,URI_ID,OPERATION_ID,BIZ_SERVICE_ID) VALUES(1,1,7,2,'springsInvoker.SVC_OPTIONS.json');\nINSERT INTO BOA_URI_TXN_BPM_PROCESS_MPNG(CHANNEL_ID,ENTITY_ID,URI_ID,OPERATION_ID,BIZ_SERVICE_ID) VALUES(9,1,7,2,'springsInvoker.DECOY.json');`,
  'services.xml': `<services><service id="SVC_OPTIONS"><communication><java-service bean-id="optionService" method="load"/></communication><request-transform type="jolt" value="options-rq.json"/><response-transform type="custom" value="demo.OptionsTransformer"/></service><service id="DECOY"><java-service bean-id="unrelated" method="wrong"/></service></services>`,
  'OptionsService.java': `@Service("optionService") public class OptionsService { public List load() { return em.createNativeQuery("SELECT LABEL FROM OPTION_TABLE WHERE CODE = :code").setParameter("code", input).getResultList(); } }`,
  'OptionsTransformer.java': `public class OptionsTransformer { public Object transform(Object input) { return input; } }`,
  'options-rq.json': `[{"operation":"shift","spec":{"code":"request.code"}}]`,
  'secrets.json': `{"password":"do-not-read"}`,
 };
 for (const [path,text] of Object.entries(fixtures)) await writeFile(join(root,path),text);
 await writeFile(join(dir,'outside.java'),'class External {}'); await symlink(join(dir,'outside.java'),join(root,'External.java'));
 const req = await requestProjectRegistration(root); const project = await approveProjectRegistration(req.request_id,'read_only');
 const result = await traceFullStack(project.project_id,'/api/options');
 for (const layer of ['angular','route','java','transform','sql']) assert.ok(result.nodes.some(n=>n.layer===layer), `missing ${layer}`);
 assert.equal(result.end_to_end_status,'static_candidate_path');
 assert.ok(result.angular_to_sql_paths.length>0);
 assert.ok(result.nodes.some(n=>n.kind==='embedded_sql' && (n.details.tables as string[]).includes('OPTION_TABLE')));
 assert.ok(result.nodes.some(n=>n.kind==='jolt_operation'));
 assert.ok(!result.nodes.some(n=>n.name==='DECOY'||n.name==='/fake'));
 assert.ok(result.edges.some(e=>e.relation==='configured_bean_method'));
 assert.ok(result.edges.every(e=>e.runtime_verified===false));
 assert.equal(result.coverage.omitted.symlink,1);
 assert.ok(result.nodes.every(n=>n.evidence.line_start>=1 && /^[a-f0-9]{64}$/.test(n.evidence.sha256)));
 const unknown=await traceFullStack(project.project_id,'not-a-real-endpoint'); assert.equal(unknown.nodes.length,0); assert.equal(unknown.coverage.missing_layers.length,5);
 await assert.rejects(traceFullStack('unapproved','/api/options'));
 } finally { if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(dir,{recursive:true,force:true}); }
});
test('extraction ignores commented calls and preserves dynamic URL uncertainty',()=>{
 const text=`import {HttpClient} from '@angular/common/http'; class S { constructor(private http: HttpClient){} go(){ /* this.http.get('/fake') */ return this.http.post(runtimeUrl, payload); } }`;
 const facts=extractFlowFacts({path:'test.ts',text,sha256:createHash('sha256').update(text).digest('hex')});
 const http=facts.filter(n=>n.kind==='http_call'); assert.equal(http.length,1); assert.equal(http[0]!.details.url,null); assert.equal(http[0]!.details.dynamic,true);
});

test('Angular structure retains field assignments and separate inline method call ownership',()=>{
 const text=`import {HttpClient} from '@angular/common/http'; @Component({templateUrl:'./screen.html'}) class S { constructor(private http: HttpClient){} first(){ payload.code=this.code; return this.http.post('/first', payload); } second(){ return this.http.get('/second'); } }`;
 const facts=extractFlowFacts({path:'screen.ts',text,sha256:'0'.repeat(64)});
 const first=facts.find(n=>n.kind==='typescript_method'&&n.name==='first')!;
 const secondHttp=facts.find(n=>n.kind==='http_call'&&n.details.url==='/second')!;
 assert.ok(!first.refs.includes(`fact:${secondHttp.id}`));
 assert.ok(first.refs.includes('template:screen.html'));
 assert.ok(facts.some(n=>n.kind==='field_assignment'));
});
test('SQL annotation, mapper parameters and commented XML extraction remain evidence only',()=>{
 const java=extractFlowFacts({path:'R.java',text:`class R { @Query("SELECT X FROM MY_TABLE WHERE ID=:id") public List find() {return null;} }`,sha256:'0'.repeat(64)});
 assert.ok(java.some(n=>n.kind==='query_annotation'&&(n.details.tables as string[]).includes('MY_TABLE')));
 const xml=extractFlowFacts({path:'map.xml',text:`<mapper><!-- <select id="fake">SELECT * FROM FAKE</select> --><select id="find">SELECT X FROM MY_TABLE WHERE ID= #{id}</select></mapper>`,sha256:'0'.repeat(64)});
 assert.equal(xml.filter(n=>n.kind==='mapper_statement').length,1);
 assert.deepEqual(xml.find(n=>n.kind==='mapper_statement')!.details.parameters,['id']);
});

test('SQL parameter expressions retain nested calls and commas inside calls',()=>{
 assert.deepEqual(javaParameterBindings('query.setParameter("language", input.getLanguageId()); query.setParameter("code", normalize(input.getCode(), "x"));'),[{parameter:'language',expression:'input.getLanguageId()'},{parameter:'code',expression:'normalize(input.getCode(), "x")'}]);
});

test('an explicit component-file query includes its readonly URL calls without inventing co-occurrence call edges',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'codepilot-file-url-'));const prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(dir,'state');
 try{const root=join(dir,'project');await mkdir(root);await writeFile(join(root,'screen.ts'),`class Screen {constructor(private http:HttpClient){} private readonly uri="/twct-api/dcisi/list-dci-otmbp-setting-4002"; load=()=>this.http.post(this.uri,{});}`);const req=await requestProjectRegistration(root);const project=await approveProjectRegistration(req.request_id,'read_only');const trace=await traceFullStack(project.project_id,'screen.ts',20);const call=trace.nodes.find(n=>n.kind==='http_call');assert.equal(call?.details.dynamic,false);assert.equal(call?.details.url,'/twct-api/dcisi/list-dci-otmbp-setting-4002');}finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(dir,{recursive:true,force:true});}
});
