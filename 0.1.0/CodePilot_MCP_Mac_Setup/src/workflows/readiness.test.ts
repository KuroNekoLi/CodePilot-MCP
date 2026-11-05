import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Script} from 'node:vm';
import {prepareReadiness,requireReadiness,materializeReadiness,componentContract,buildReadinessRequest} from './readiness.js';
import {GBP_WORKFLOW} from './gbp.js';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {previewRequest,readRequestPlan,applyRequest,verifyRequest,type RequestAdapter,normalizedRequest} from './postman-request.js';

test('source-backed readiness gates headers/scripts, resolves @Bean, keeps secrets internal, unwraps official models and preserves reference',async()=>{
 const scratch=await mkdtemp(resolve(tmpdir(),'gbp-ready-'));const prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(scratch,'state');
 try{
 const root=resolve(scratch,'project');await mkdir(root);execFileSync('git',['init','--quiet',root]);execFileSync('git',['-C',root,'remote','add','origin','https://example.test/twn_ctbc_ec/gbp.git']);
 const source={
 'src/app/modules/demo.ts':`class Demo { load(){const url='\${middlewareBaseUrl}/twct-api/dcisi/query-structured-product-net-value-4009';const payload={'input':condition?value:null};return this.http.post(url,payload);} }`,
 'service.xml':'<service id="service-bpm-dcisi-twct-4009-s1" header-inserter="sip"/>',
 'beans.java':'@Bean(name = "sip") public AbstractHeaderInserter getSIP() { return new Sip(); }',
 'Sip.java':'class Sip { @Value("${ctbc.authorization.sip}") private String authorization; void h(){headers.put("Authorization", authorization);} }',
 'interceptor.ts':`const providers=[{useClass: CTBCInterceptor},{useClass: RqHeaderSetterInterceptor}]; const authorization=sessionStorage.getItem('Authorization');const h={'x-client-system':'NVNSC','boa-authentication-token':token};`,
 'login.ts':`setBoaAuthenticationToken(data['boa-authentication-token']);getCustomProperty('CTBCInterceptor');sessionStorage.setItem('Authorization',data.Authorization);private customPropertyUrl='/runtime.json';`,
 'runtime.json':JSON.stringify({CTBCInterceptor:{Authorization:'Basic private-test-fixture'}}),
 [GBP_WORKFLOW.identity.required_markers[0]!]:'<project/>',
 [GBP_WORKFLOW.yaml_source]:'ctbc:\n  authorization:\n    sip: private-yaml-fixture\n',
 };
 for(const [name,text] of Object.entries(source)){await mkdir(dirname(resolve(root,name)),{recursive:true});await writeFile(resolve(root,name),text);}
 await mkdir(resolve(root,'src/app/modules/bcuf/LoginScreen'),{recursive:true});await mkdir(resolve(root,'src/app/modules/bcuf/service'),{recursive:true});await mkdir(resolve(root,'src/app/modules/bcuf/utils'),{recursive:true});await mkdir(resolve(root,'src/app/modules/shared'),{recursive:true});
 await writeFile(resolve(root,'src/app/modules/bcuf/LoginScreen/LoginScreen.component.ts'),source['login.ts']);
 await writeFile(resolve(root,'src/app/modules/bcuf/service/CustomPropertyService.ts'),source['login.ts']);
 await writeFile(resolve(root,'src/runtime.json'),source['runtime.json']);
 await writeFile(resolve(root,'src/app/modules/shared/globalConfig.ts'),`const config={bcufConfig:{encryptionEnabled:false,sso:false,uris:{bcuf0001:{uri:'\${middlewareBaseUrl}/authenticate'}}}};`);
 await writeFile(resolve(root,'src/app/modules/bcuf/service/authentication.service.ts'),`CryptoJS.SHA1(plainTextPassword).toString();body.set('password',this.encryptPassword(pwd));const contentType='application/x-www-form-urlencoded';this.http.post<any>(this.url,body.toString(),options);`);
 await writeFile(resolve(root,'src/app/modules/bcuf/utils/bcuf.framework.service.ts'),'getAuthenticationToken');
 const registration=await requestProjectRegistration(root);const project=await approveProjectRegistration(registration.request_id,'read_only');
 const reference={id:'ref',name:'correct 4009',request:{method:'POST',url:'http://localhost/twct-api/dcisi/query-structured-product-net-value-4009',header:[{key:'boa-authentication-token',value:'fixed-old-session'}]}};
 let generated:Record<string,unknown>|undefined;let writes=0;let lastPatch:Record<string,unknown>={};
 const adapter:RequestAdapter={getCollectionRaw:async()=>({collection:{variable:[{key:'middlewareBaseUrl',value:'http://localhost'}],item:[reference,...(generated?[{id:'new',name:generated.name,request:generated}]:[])]}}),getRequestRaw:async(_collection,id)=>id==='ref'?reference:{model_id:'request',meta:{},data:generated!},write:async(name,args)=>{assert.ok(['createCollectionRequest','updateCollectionRequest'].includes(name));lastPatch=args;assert.notEqual(args.requestId,'ref');writes++;generated={...generated,...Object.fromEntries(Object.entries(args).filter(([k])=>!['collectionId','requestId'].includes(k)))};if(Array.isArray(generated.events))generated.events=generated.events.map(e=>({...e,script:{...e.script,id:'server-generated-script-id'}}));return {};}};
 const input={component:'src/app/modules/demo.ts',service_xml:'service.xml',header_sources:['beans.java','Sip.java'],interceptors:['interceptor.ts'],authentication_sources:['login.ts'],frontend_config:'runtime.json',method:'POST',url:'{{middlewareBaseUrl}}/twct-api/dcisi/query-structured-product-net-value-4009',collection_uid:'1-col',reference_request_id:'ref'};
 const ready=await prepareReadiness(project.project_id,input,adapter);assert.ok(ready.analysis_id);assert.equal((ready.boa_login as any).credential_handling,'automatic_local_vault_reuse');assert.equal((ready.boa_login as any).credential_entry_per_request_required,false);assert.equal(JSON.stringify(ready).includes('private-test-fixture'),false);assert.equal(JSON.stringify(ready).includes('private-yaml-fixture'),false);assert.equal(JSON.stringify(ready).includes('fixed-old-session'),false);
 const desired={name:'generated',method:'POST',url:input.url,headerData:ready.required_headers,dataMode:'raw',rawModeData:JSON.stringify({input:null}),events:[{listen:'prerequest',script:{type:'text/javascript',exec:ready.pre_request_script}}]};
 await assert.rejects(()=>requireReadiness(project.project_id,ready.analysis_id,{...desired,headerData:[]}),/HEADER_MISSING/);
 await assert.rejects(()=>requireReadiness(project.project_id,ready.analysis_id,{...desired,events:[]}),/PREREQUEST_MISSING/);
 await assert.rejects(()=>requireReadiness(project.project_id,ready.analysis_id,{...desired,rawModeData:'{}'}),/PAYLOAD_CONTRACT/);
 const built=await buildReadinessRequest(project.project_id,ready.analysis_id,{name:'generated',dataMode:'raw',rawModeData:JSON.stringify({input:null})});assert.deepEqual(built.headerData,ready.required_headers);assert.deepEqual(built.events,desired.events);
 await assert.rejects(()=>buildReadinessRequest(project.project_id,ready.analysis_id,{name:'wrong',headerData:[]}),/SOURCE_MANAGED_FIELDS/);
 const parameterized=await buildReadinessRequest(project.project_id,ready.analysis_id,{name:'inputs',dataMode:'raw',rawModeData:JSON.stringify({input:'{{productCode}}'})});assert.match(JSON.stringify(parameterized.events),/Missing request input variable/);
 await writeFile(resolve(root,'src/runtime.json'),JSON.stringify({deployment:{}}));await assert.rejects(()=>prepareReadiness(project.project_id,input,adapter),/AUTH_CONFIG_MISSING/);await writeFile(resolve(root,'src/runtime.json'),source['runtime.json']);
 // The runtime/environment input may differ from the proven Authorization source.
 const {readFile}=await import('node:fs/promises');const savedPath=resolve(process.env.CODEPILOT_DATA_DIR!,'workflow-readiness',ready.analysis_id+'.json');const saved=JSON.parse(await readFile(savedPath,'utf8'));saved.input.frontend_config='other-environment.json';await writeFile(resolve(root,'other-environment.json'),JSON.stringify({deployment:{}}));await writeFile(savedPath,JSON.stringify(saved));
 const wire=await materializeReadiness(project.project_id,ready.analysis_id,desired);assert.equal((wire.headerData as Array<{key:string;value:string}>).find(h=>h.key==='Authorization')?.value,'Basic private-test-fixture');
 const preview=await previewRequest(project.project_id,{collection_id:'col',collection_uid:'1-col',reference_request_id:'ref'},desired,adapter,ready.analysis_id);assert.equal(preview.operation,'create');const plan=await readRequestPlan(preview.plan_id,project.project_id);const result=await applyRequest(plan,adapter,true);assert.equal(result.status,'configuration_verified');assert.equal(result.authentication_runtime_verified,false);assert.equal(writes,1);assert.equal(reference.request.header[0]?.value,'fixed-old-session');assert.equal(normalizedRequest({model_id:'request',data:generated}).method,'POST');
 // D: upgrade an existing 4009 fixture; reference, user tests and unrelated headers remain untouched.
 const refBefore=JSON.stringify(reference);
 generated!.events=[{listen:'prerequest',script:{exec:["await pm.execution.runRequest('old-login-id'); // boa_authentication_token"]}},{listen:'test',script:{exec:["pm.test('user test',()=>{});"]}}];
 generated!.headerData=[...(generated!.headerData as object[]),{key:'X-Custom',value:'preserve',description:'user header'}];
 generated!.description='user documentation';
 const upgradeReady=await prepareReadiness(project.project_id,input,adapter);
 const upgradeDesired=await buildReadinessRequest(project.project_id,upgradeReady.analysis_id,{name:'generated',dataMode:'raw',rawModeData:JSON.stringify({input:null})});
 const upgrade=await previewRequest(project.project_id,{collection_id:'col',collection_uid:'1-col',reference_request_id:'ref'},upgradeDesired,adapter,upgradeReady.analysis_id);
 assert.equal(upgrade.operation,'update');assert.deepEqual(upgrade.fields,['events']);
 const upgradePlan=await readRequestPlan(upgrade.plan_id,project.project_id);
 generated!.description='concurrent change';await assert.rejects(()=>applyRequest(upgradePlan,adapter,true),/REMOTE_FIELD_CONFLICT/);generated!.description='user documentation';
 const updated=await applyRequest(upgradePlan,adapter,true);assert.equal(updated.status,'configuration_verified');assert.deepEqual(Object.keys(lastPatch).sort(),['collectionId','events','requestId']);
 assert.equal(generated!.description,'user documentation');assert.equal(JSON.stringify(reference),refBefore);
 assert.match(JSON.stringify(generated!.events),/user test/);assert.match(JSON.stringify(generated!.events),/pm.sendRequest/);assert.doesNotMatch(JSON.stringify(generated!.events),/runRequest|old-login-id/);
 assert.ok((generated!.headerData as Array<{key:string}>).some(h=>h.key==='X-Custom'));
 // A genuinely new empty Collection can bootstrap only from an explicit source-backed base URL.
 await writeFile(resolve(root,'bootstrap-env.json'),JSON.stringify({dev:{middlewareBaseUrl:'http://localhost'},bcufConfig:{isEntitySwitch:true}}));
 const bootstrapInput={...input,reference_request_id:undefined,bootstrap_empty_collection:true,frontend_config:'bootstrap-env.json',frontend_base_url_property:'dev.middlewareBaseUrl'};
 let bootstrapGenerated:Record<string,unknown>|undefined;let populated=false;
 const bootstrapAdapter:RequestAdapter={getCollectionRaw:async()=>({collection:{variable:[{key:'middlewareBaseUrl',value:'http://localhost'}],item:populated?[reference]:bootstrapGenerated?[{id:'boot',name:bootstrapGenerated.name,request:bootstrapGenerated}]:[]}}),getRequestRaw:async(_c,id)=>{assert.equal(id,'boot','bootstrap must never fabricate/read a reference');return {request:bootstrapGenerated};},write:async(_n,args)=>{bootstrapGenerated=Object.fromEntries(Object.entries(args).filter(([k])=>!['collectionId','requestId'].includes(k)));return {};}};
 await assert.rejects(()=>prepareReadiness(project.project_id,{...bootstrapInput,bootstrap_empty_collection:false},bootstrapAdapter),/REFERENCE_REQUIRED/);
 await assert.rejects(()=>prepareReadiness(project.project_id,{...bootstrapInput,frontend_base_url_property:'dev.missing'},bootstrapAdapter),/BASE_NOT_SOURCE_PROVEN/);
 populated=true;await assert.rejects(()=>prepareReadiness(project.project_id,bootstrapInput,bootstrapAdapter),/COLLECTION_NOT_EMPTY/);populated=false;
 await writeFile(resolve(root,'bad-mode.json'),JSON.stringify({dev:{middlewareBaseUrl:'http://localhost'},bcufConfig:{sso:true}}));await assert.rejects(()=>prepareReadiness(project.project_id,{...bootstrapInput,frontend_config:'bad-mode.json'},bootstrapAdapter),/ENVIRONMENT_MODE_REQUIRES_REVIEW/);
 const bootReady=await prepareReadiness(project.project_id,bootstrapInput,bootstrapAdapter);assert.equal(bootReady.reference_mode,'source_bound_empty_collection');
 const bootDesired=await buildReadinessRequest(project.project_id,bootReady.analysis_id,{name:'first',dataMode:'raw',rawModeData:JSON.stringify({input:null})});
 const bootPreview=await previewRequest(project.project_id,{collection_id:'col',collection_uid:'1-col'},bootDesired,bootstrapAdapter,bootReady.analysis_id);const bootPlan=await readRequestPlan(bootPreview.plan_id,project.project_id);
 populated=true;await assert.rejects(()=>applyRequest(bootPlan,bootstrapAdapter,true),/BOOTSTRAP_COLLECTION_CHANGED/);populated=false;
 assert.equal((await applyRequest(bootPlan,bootstrapAdapter,true)).status,'configuration_verified');
 const historicalPlanFile=resolve(process.env.CODEPILOT_DATA_DIR!,'postman-plans',bootPlan.id+'.json');const historicalPlan=JSON.parse(await readFile(historicalPlanFile,'utf8'));historicalPlan.state='executing';historicalPlan.created=Date.now()-3600000;delete historicalPlan.wire_expected_hashes;await writeFile(historicalPlanFile,JSON.stringify(historicalPlan));
 const historicalReadinessFile=resolve(process.env.CODEPILOT_DATA_DIR!,'workflow-readiness',bootReady.analysis_id+'.json');const historicalReadiness=JSON.parse(await readFile(historicalReadinessFile,'utf8'));historicalReadiness.created=Date.now()-3600000;await writeFile(historicalReadinessFile,JSON.stringify(historicalReadiness));
 await assert.rejects(()=>materializeReadiness(project.project_id,bootReady.analysis_id,bootDesired),/READINESS_EXPIRED/);
 assert.equal((await verifyRequest(bootPlan.id,project.project_id,bootstrapAdapter)).remote_writes,0);

 await writeFile(resolve(root,'interceptor.ts'),'changed');await assert.rejects(()=>requireReadiness(project.project_id,ready.analysis_id,desired),/SOURCE_CHANGED/);await assert.rejects(()=>verifyRequest(bootPlan.id,project.project_id,bootstrapAdapter),/SOURCE_CHANGED/);
 }finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(scratch,{recursive:true,force:true});}
});

test('commented URLs or ambiguous HTTP sources cannot establish readiness',()=>{
 assert.throws(()=>componentContract(`// this.http.post('/twct-api/fake',{});`,'POST','/twct-api/fake'),/NOT_PROVEN/);
});
