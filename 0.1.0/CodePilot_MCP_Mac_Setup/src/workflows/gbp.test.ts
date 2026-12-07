import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {getProjectWorkflow,GBP_WORKFLOW} from './gbp.js';
import {previewRequest,applyRequest,readRequestPlan,validateDesired,type RequestAdapter} from './postman-request.js';
import {preparePostmanHeaderSync} from '../api/postman-header-sync.js';
import {PostmanReadAdapter} from '../adapters/postman.js';
import {extractHeaderBindings} from './header-inserters.js';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

test('GBP identity, workflow persistence, safe YAML sync, request approvals/conflicts and fresh MCP sessions',async()=>{
 const scratch=await mkdtemp(resolve(tmpdir(),'gbp-workflow-'));const prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(scratch,'data');
 try {
 const root=resolve(scratch,'gbp');await mkdir(root);execFileSync('git',['init','--quiet',root]);execFileSync('git',['-C',root,'remote','add','origin','https://example.test/twn_ctbc_ec/gbp.git']);
 for(const marker of GBP_WORKFLOW.identity.required_markers){await mkdir(resolve(root,marker,'..'),{recursive:true});await writeFile(resolve(root,marker),'');}
 const req=await requestProjectRegistration(root);const project=await approveProjectRegistration(req.request_id,'read_only');
 assert.equal((await getProjectWorkflow(project.project_id)).matched,true);
 execFileSync('git',['-C',root,'remote','set-url','origin','https://example.test/other/gbp.git']);assert.equal((await getProjectWorkflow(project.project_id)).matched,false);execFileSync('git',['-C',root,'remote','set-url','origin','git@example.test:twn_ctbc_ec/gbp.git']);
 let remote:Record<string,unknown>={name:'sample',method:'POST',url:'{{middlewareBaseUrl}}/api/one',headerData:[]};let writes=0;let exists=false;
 const adapter:RequestAdapter={getCollectionRaw:async()=>({collection:{variable:[{key:'middlewareBaseUrl',value:'http://localhost'}],item:exists?[{id:'r1',name:remote.name,request:remote}]:[]}}),getRequestRaw:async()=>({request:remote}),write:async(_name,args)=>{writes++;exists=true;remote={...remote,...Object.fromEntries(Object.entries(args).filter(([k])=>!['collectionId','requestId'].includes(k)))};return {};}};
 assert.throws(()=>validateDesired({name:'unsafe',method:'POST',url:'{{base}}/api',rawModeData:JSON.stringify({password:'do-not-store'})}),/LITERAL_SECRET_DENIED/);
 const desired={name:'sample' ,method:'POST',url:'{{middlewareBaseUrl}}/api/one'};
 const preview=await previewRequest(project.project_id,{collection_id:'c1',collection_uid:'1-c1'},desired,adapter);const plan=await readRequestPlan(preview.plan_id,project.project_id);
 await assert.rejects(()=>applyRequest(plan,adapter,false),/APPROVAL_REQUIRED/);assert.equal(writes,0);
 assert.equal((await applyRequest(plan,adapter,true)).status,'configuration_verified');assert.equal(writes,1);
 const update=await previewRequest(project.project_id,{collection_id:'c1',collection_uid:'1-c1'},{...desired,name:'changed'},adapter);assert.equal(update.operation,'update');remote.name='someone else';
 const conflict=await readRequestPlan(update.plan_id,project.project_id);await assert.rejects(()=>applyRequest(conflict,adapter,true),/FIELD_CONFLICT/);assert.equal(writes,1);remote.name='sample';assert.equal((await applyRequest(conflict,adapter,true)).status,'configuration_verified');
 const yaml=resolve(root,GBP_WORKFLOW.yaml_source);await writeFile(yaml,'# shifted\nctbc:\n  authorization:\n    gbp-nvbk-sip: opaque-test-fixture\n');
 const target={collection_id:'c1',request_id:'r1',yaml_property:'ctbc.authorization.gbp-nvbk-sip',header:'Authorization'};
 const prepared=await preparePostmanHeaderSync(project.project_id,'s1',adapter as unknown as PostmanReadAdapter,target);assert.equal(JSON.stringify(prepared.preview).includes('opaque-test-fixture'),false);remote.headerData=prepared.nextHeaders;assert.equal((await preparePostmanHeaderSync(project.project_id,'s1',adapter as unknown as PostmanReadAdapter,target)).changed,false);
 await assert.rejects(()=>preparePostmanHeaderSync(project.project_id,'bad',adapter as unknown as PostmanReadAdapter,{...target,yaml_property:'ctbc.missing'}),/PROPERTY_MISSING/);
 await writeFile(yaml,'secret: hidden-test-value\nsecret: another-value\n');await assert.rejects(()=>preparePostmanHeaderSync(project.project_id,'s1',adapter as unknown as PostmanReadAdapter,target),e=>e instanceof Error && e.message==='POSTMAN_YAML_INVALID_OR_DUPLICATE_KEY');
 const bindings=extractHeaderBindings('<s header-inserter="one"/><s header-inserter="two"/>',[{path:'one.java',text:'@Component("one") class A { @Value("${ctbc.authorization.gbp-nvbk-sip}") String a; }'},{path:'two.java',text:'@Component("two") class B { @Value("${ctbc.authorization.gbp-nvbk-ctbc-rqfrquotation}") String b; }'}]);assert.notDeepEqual(bindings[0]?.properties,bindings[1]?.properties);
 for(let session=0;session<2;session++){
 const client=new Client({name:'fresh-workflow-client',version:'1'});const transport=new StdioClientTransport({command:process.execPath,args:[resolve('dist/index.js')],env:{...process.env as Record<string,string>,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!},stderr:'pipe'});
 try{await client.connect(transport);const tools=await client.listTools();assert.match(tools.tools.find(t=>t.name==='get_project_workflow')!.description!,/Call FIRST/);const result=await client.callTool({name:'get_project_workflow',arguments:{project_id:project.project_id,task:'api_to_postman'}});assert.equal((result.structuredContent as {matched:boolean}).matched,true);assert.equal((result.structuredContent as {version:number}).version,6);const verifier=tools.tools.find(t=>t.name==='postman_request_verify')!;assert.equal(verifier.annotations?.readOnlyHint,true);assert.equal(verifier._meta?.ui,undefined);const readyTool=tools.tools.find(t=>t.name==='gbp_postman_readiness')!;assert.match(readyTool.description!,/pm.sendRequest/);const ctbcTool=tools.tools.find(t=>t.name==='gbp_ctbc_postman_readiness')!;assert.equal(ctbcTool.annotations?.readOnlyHint,true);assert.ok(Object.hasOwn((ctbcTool.inputSchema as any).properties,'service_id'));assert.equal(Object.hasOwn((readyTool.inputSchema as any).properties,'boa_login_collection_uid'),false);}finally{await client.close();}
 }
 }finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(scratch,{recursive:true,force:true});}
});
