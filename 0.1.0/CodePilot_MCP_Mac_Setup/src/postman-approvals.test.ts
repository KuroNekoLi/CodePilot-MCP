import {before,after} from 'node:test';
import {mkdtemp as trustMkdtemp,rm as trustRm} from 'node:fs/promises';
import {tmpdir as trustTmpdir} from 'node:os';
import {join as trustJoin} from 'node:path';
let trustFixtureDirectory='',trustPreviousDirectory:string|undefined;
before(async()=>{trustPreviousDirectory=process.env.CODEPILOT_DATA_DIR;trustFixtureDirectory=await trustMkdtemp(trustJoin(trustTmpdir(),'codepilot-permission-tests-'));process.env.CODEPILOT_DATA_DIR=trustFixtureDirectory;});
after(async()=>{if(trustPreviousDirectory===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=trustPreviousDirectory;await trustRm(trustFixtureDirectory,{recursive:true,force:true});});
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PostmanApprovalQueue } from './postman-approvals.js';

test('Postman approval never writes before approval; denial, expiry and duplicate clicks cannot execute',async()=>{
 let now=0,writes=0;const events:string[]=[];const queue=new PostmanApprovalQueue(()=>now);
 const record=async(_project:string,event:string)=>{events.push(event);};
 const request=()=>queue.request('project',{operation:'mock'},async()=>{writes++;return {verified:true};});
 const denied=request();assert.equal(writes,0);await queue.decide(denied.data.approval_request_id,'deny',record);assert.equal(writes,0);
 await assert.rejects(()=>queue.decide(denied.data.approval_request_id,'approve',record),/NOT_PENDING/);
 const expired=request();now=600001;await assert.rejects(()=>queue.decide(expired.data.approval_request_id,'approve',record),/EXPIRED/);assert.equal(writes,0);
 const approved=request();const attempts=await Promise.allSettled([queue.decide(approved.data.approval_request_id,'approve',record),queue.decide(approved.data.approval_request_id,'approve',record)]);assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);assert.equal(writes,1);assert.ok(events.includes('postman_approval_succeeded'));
});

test('data writes never attach an iframe; only pending-approval show renders a card and decisions remain app-only',async()=>{
 const client=new Client({name:'postman-ui-contract',version:'1'});
 const transport=new StdioClientTransport({command:process.execPath,args:[resolve('dist/index.js')],stderr:'pipe'});
 try{
 await client.connect(transport);const {tools}=await client.listTools();
 for(const name of ['postman_write','postman_sync_header','postman_request_workflow']){
 const tool=tools.find(t=>t.name===name);assert.equal(tool?._meta?.ui,undefined);assert.equal(tool?._meta?.['ui/resourceUri'],undefined);assert.match(tool!.description!,/pending_approval/);assert.match(tool!.description!,/do not call any approval-show/);
 }
 const show=tools.find(t=>t.name==='postman_approval_show');assert.equal((show?._meta?.ui as {resourceUri:string}).resourceUri,'ui://codepilot/postman-approval-v3.html');assert.deepEqual(show?.annotations,{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false});
 const decision=tools.find(t=>t.name==='postman_approval_decide');assert.deepEqual((decision?._meta?.ui as {visibility:string[]}).visibility,['app']);
 const resource=await client.readResource({uri:'ui://codepilot/postman-approval-v3.html'});const html=resource.contents[0];assert.ok(html&&'text' in html);assert.match(html.text,/允許並執行/);const script=html.text.match(/<script>([\s\S]*)<\/script>/)?.[1];assert.ok(script);new Script(script);
 }finally{await client.close();}
});

test('postman_write with a host lacking forms returns a GUI card, and only its decision executes mock upstream',async()=>{
 const {mkdtemp,mkdir,writeFile,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');
 const {requestProjectRegistration,approveProjectRegistration}=await import('./workspace/registry.js');
 const scratch=await mkdtemp(resolve(tmpdir(),'postman-card-'));const prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(scratch,'data');
 const client=new Client({name:'no-forms-host',version:'1'});
 try{
 const root=resolve(scratch,'project');await mkdir(root);const req=await requestProjectRegistration(root);const project=await approveProjectRegistration(req.request_id,'read_write');
 const marker=resolve(scratch,'writes.txt');const upstream=resolve(scratch,'upstream.mjs');
 await writeFile(upstream,`import {McpServer} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server'))};
 import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server/stdio'))};
 import {z} from ${JSON.stringify(import.meta.resolve('zod'))};
 import {appendFileSync} from 'node:fs';
 const server=new McpServer({name:'mock-postman',version:'1'});
 server.registerTool('updateCollectionRequest',{inputSchema:{collectionId:z.string(),requestId:z.string()}},async()=>{appendFileSync(${JSON.stringify(marker)},'write\\n');return {content:[{type:'text',text:'{"ok":true}'}]};});
 server.registerTool('getCollection',{inputSchema:{collectionId:z.string(),model:z.enum(['minimal','full']).optional()}},async()=>({content:[{type:'text',text:JSON.stringify({collection:{info:{name:'mock'},item:[]}})}]}));
 await server.connect(new StdioServerTransport());`);
 const transport=new StdioClientTransport({command:process.execPath,args:[resolve('dist/index.js')],env:{...process.env as Record<string,string>,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!,CODEPILOT_POSTMAN_COMMAND:process.execPath,CODEPILOT_POSTMAN_ARGS_JSON:JSON.stringify([upstream])},stderr:'pipe'});
 await client.connect(transport);
 const response=await client.callTool({name:'postman_write',arguments:{project_id:project.project_id,tool_name:'updateCollectionRequest',arguments:{collectionId:'mock-c',requestId:'mock-r'}}});
 const pending=response.structuredContent as {status:string;data:{approval_request_id:string}};assert.equal(response.isError,undefined);assert.equal(pending.status,'pending_approval');assert.deepEqual((response.structuredContent as any).next_action,{tool:'postman_approval_show',arguments:{project_id:project.project_id,approval_request_id:pending.data.approval_request_id}});await assert.rejects(()=>readFile(marker),/ENOENT/);
 const shown=await client.callTool({name:'postman_approval_show',arguments:{project_id:project.project_id,approval_request_id:pending.data.approval_request_id}});assert.equal((shown.structuredContent as {status:string}).status,'pending_approval');await assert.rejects(()=>readFile(marker),/ENOENT/);
 const decision=await client.callTool({name:'postman_approval_decide',arguments:{approval_request_id:pending.data.approval_request_id,decision:'approve'}});assert.equal(decision.isError,undefined);assert.equal(await readFile(marker,'utf8'),'write\n');
 const lookup=await client.callTool({name:'postman_lookup',arguments:{project_id:project.project_id,collection_id:'mock-c'}});assert.equal(lookup.isError,undefined,'wildcard adapter grants must allow inputSchema inspection for readback');
 const repeat=await client.callTool({name:'postman_approval_decide',arguments:{approval_request_id:pending.data.approval_request_id,decision:'approve'}});assert.equal(repeat.isError,true);assert.equal(await readFile(marker,'utf8'),'write\n');
 }finally{await client.close();if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(scratch,{recursive:true,force:true});}
});

test('central Full Trust replaces independent Postman Always Allow, persists and binds account/project',async()=>{
 const {mkdir,readFile}=await import('node:fs/promises');const {requestProjectRegistration,approveProjectRegistration}=await import('./workspace/registry.js');const {centralTrust}=await import('./trust/manager.js');const {LocalOwnerVerifier}=await import('./trust/owner.js');const {allowsPostman,setPostmanPermission}=await import('./postman-permissions.js');
 const root=resolve(trustFixtureDirectory,'central-project');await mkdir(root);const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id,'read_only');const scope={projects:[{project_id:p.project_id,canonical_root:p.canonical_root,approval_id:p.approval_id}],postman_accounts:['123'],adapters:[],terminal:'registered_commands' as const,browser_origins:'*' as const,desktop_apps:'*' as const};
 let writes=0;const record=async()=>{};const execute=async()=>{writes++;return {verified:true};};
 await assert.rejects(setPostmanPermission(p.project_id,'123',true),/TRUST_LOCAL_UI_REQUIRED/);
 await centralTrust.enableFull(scope,await new LocalOwnerVerifier(async()=>true).verify());
 const auto=await new PostmanApprovalQueue().requestWithPolicy(p.project_id,'123',{},execute,record);assert.equal(auto.status,'applied');assert.equal('approval_mode'in auto&&auto.approval_mode,'full_trust');assert.deepEqual(auto.ui,{required:false});assert.equal('next_action'in auto,false);assert.equal(writes,1);assert.equal(await allowsPostman(p.project_id,'123'),true);
 await assert.rejects(new PostmanApprovalQueue().requestWithPolicy(p.project_id,'456',{},execute,record),/TRUST_SERVICE_ACCOUNT_NOT_GRANTED/);await assert.rejects(new PostmanApprovalQueue().requestWithPolicy(p.project_id,undefined,{},execute,record),/TRUST_SERVICE_ACCOUNT_NOT_GRANTED/);assert.equal(writes,1);
 await assert.rejects(readFile(resolve(trustFixtureDirectory,'postman-permissions',p.project_id+'-123.json')),/ENOENT/);
 await setPostmanPermission(p.project_id,'123',false);assert.equal(centralTrust.query().mode,'restricted');assert.equal(await allowsPostman(p.project_id,'123'),false);
});

test('Full Trust Postman failures preserve verification codes and redact unknown upstream errors',async()=>{
 const {mkdir}=await import('node:fs/promises');const {requestProjectRegistration,approveProjectRegistration}=await import('./workspace/registry.js');const {centralTrust}=await import('./trust/manager.js');const {LocalOwnerVerifier}=await import('./trust/owner.js');const root=resolve(trustFixtureDirectory,'error-project');await mkdir(root);const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
 await centralTrust.enableFull({projects:[{project_id:p.project_id,canonical_root:p.canonical_root,approval_id:p.approval_id}],postman_accounts:['123'],adapters:[],terminal:'registered_commands',browser_origins:'*',desktop_apps:'*'},await new LocalOwnerVerifier(async()=>true).verify());const queue=new PostmanApprovalQueue(),record=async()=>{};
 await assert.rejects(queue.requestWithPolicy(p.project_id,'123',{},async()=>{throw Error('POSTMAN_REQUEST_VERIFY_FAILED');},record),/POSTMAN_REQUEST_VERIFY_FAILED/);await assert.rejects(queue.requestWithPolicy(p.project_id,'123',{},async()=>{throw Error('private upstream secret');},record),e=>e instanceof Error&&e.message==='POSTMAN_AUTO_WRITE_FAILED_REVIEW_REMOTE_STATE');centralTrust.revoke();
});
