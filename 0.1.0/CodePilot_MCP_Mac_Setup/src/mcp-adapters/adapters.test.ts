import {fileURLToPath} from "node:url";
import {centralTrust} from '../trust/manager.js';
import assert from 'node:assert/strict';import {test} from 'node:test';import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {requestProjectRegistration,approveProjectRegistration,setProjectTrustedMode} from '../workspace/registry.js';
import {AdapterManager} from './manager.js';import {forwardResult} from './forward.js';import {runShell} from './shell.js';import {builtinRegistry} from './config.js';
async function fixture(run:(m:AdapterManager,p:string,r:string)=>Promise<void>,timeout=3000){
 const temp=await mkdtemp(join(tmpdir(),'codepilot-adapters-')),before={data:process.env.CODEPILOT_DATA_DIR,config:process.env.CODEPILOT_MCP_ADAPTERS_FILE};process.env.CODEPILOT_DATA_DIR=join(temp,'data');process.env.CODEPILOT_MCP_ADAPTERS_FILE=join(temp,'registry.json');
 const entry=fileURLToPath(new URL('./fixture-upstream.js',import.meta.url));const adapter=(id:string)=>({id,label:id,kind:'project',enabled:true,command:process.execPath,args:[entry],tools:{observe:{effect:'observe'},act:{effect:'interactive'},image:{effect:'observe'},error:{effect:'observe'},slow:{effect:'observe'}},timeout_ms:timeout});
 await writeFile(process.env.CODEPILOT_MCP_ADAPTERS_FILE,JSON.stringify({version:1,adapters:[adapter('one'),adapter('two')],shell_commands:builtinRegistry().shell_commands}));
 const manager=new AdapterManager();try{const root=join(temp,'root');await mkdir(root);const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);await run(manager,p.project_id,root);}finally{await manager.close();for(const [key,value]of [['CODEPILOT_DATA_DIR',before.data],['CODEPILOT_MCP_ADAPTERS_FILE',before.config]])if(value===undefined)delete process.env[key!];else process.env[key!]=value;await rm(temp,{recursive:true,force:true});}
}
const scope={origins:['http://localhost'],desktop:[],full_screen:false,allow_existing_browser:false};
test('registry initialization, discovery, schema enforcement and multi-adapter invocation',()=>fixture(async(m,p)=>{
 const tools=await m.tools(p,'one');assert.ok(tools.tools.some(t=>t.name==='observe'));await assert.rejects(m.sessions.start(p,'interactive',scope),/TRUSTED_WORKSPACE/);await setProjectTrustedMode(p,true);const s=await m.sessions.start(p,'interactive',scope);
 const [one,two]=await Promise.all([m.call(p,'one','observe',{value:'one'},s.session_id),m.call(p,'two','observe',{value:'two'},s.session_id)]);assert.ok(JSON.stringify(one).includes('one'));assert.ok(JSON.stringify(two).includes('two'));assert.ok(!JSON.stringify(one).includes('fixture-password'));
 await assert.rejects(m.call(p,'one','observe',{value:42},s.session_id),/MCP_TOOL_ARGUMENTS_INVALID/);await assert.rejects(m.call(p,'one','unregistered',{},s.session_id),/MCP_TOOL_NOT_ALLOWED/);await assert.rejects(m.connection(p,'missing'),/MCP_ADAPTER_NOT_REGISTERED/);
}));
test('shared Trusted session respects observe mode, revocation and lost trust',()=>fixture(async(m,p)=>{
 await setProjectTrustedMode(p,true);const s=await m.sessions.start(p,'observe',scope);await assert.rejects(m.call(p,'one','act',{text:'x'},s.session_id),/MCP_OBSERVE_MODE/);await m.emergency(p,s.session_id);await assert.rejects(m.call(p,'one','observe',{},s.session_id),/REVOKED_OR_EXPIRED/);
 const interactive=await m.sessions.start(p,'interactive',scope);await m.call(p,'one','act',{text:'fixture'},interactive.session_id);await setProjectTrustedMode(p,false);await assert.rejects(m.call(p,'one','act',{text:'x'},interactive.session_id),/TRUSTED_WORKSPACE|TRUST_AUTHORIZATION_CHANGED|REVOKED_OR_EXPIRED/);
}));
test('actual MCP image blocks, structured content, multiple blocks and isError survive forwarding',()=>fixture(async(m,p)=>{
 await setProjectTrustedMode(p,true);const s=await m.sessions.start(p,'observe',scope),result=await m.call(p,'one','image',{},s.session_id);assert.deepEqual(result.content.map(c=>c.type),['text','image','text']);assert.equal(result.content[1]?.type,'image');assert.equal(result.isError,false);assert.equal((result.structuredContent as Record<string,unknown>)?.width,16);assert.ok(!result.content.filter(c=>c.type==='text').some(c=>c.type==='text'&&c.text.includes('data:image')));
 const failed=await m.call(p,'one','error',{},s.session_id);assert.equal(failed.isError,true);assert.equal((failed.structuredContent as Record<string,unknown>)?.reason,'expected');
}));
test('upstream timeout, cancellation, disable and shutdown isolate failures',()=>fixture(async(m,p)=>{
 await setProjectTrustedMode(p,true);const s=await m.sessions.start(p,'interactive',scope);await m.connection(p,'one');const abort=new AbortController();setTimeout(()=>abort.abort(),30);await assert.rejects(m.call(p,'one','slow',{},s.session_id,abort.signal),/MCP_CALL_CANCELLED/);assert.equal((await m.health(p,'two')).state,'ready');await m.control(p,'two',false);await assert.rejects(m.connection(p,'two'),/MCP_ADAPTER_DISABLED/);await m.control(p,'two',true);assert.equal((await m.health(p,'two')).state,'ready');assert.equal((await m.reload(p,'two')).state,'ready');assert.ok((await m.stop(p)).stopped>=1);
}));
test('upstream timeout never leaves a usable stale connection',()=>fixture(async(m,p)=>{await setProjectTrustedMode(p,true);const s=await m.sessions.start(p,'observe',scope);await assert.rejects(m.call(p,'one','slow',{delay:5000},s.session_id),/MCP_CALL_TIMEOUT_OR_UPSTREAM_FAILURE/);assert.equal((await m.health(p,'two')).state,'ready');}));

test('registered Shell commands share the interactive grant and never accept arbitrary programs',()=>fixture(async(m,p)=>{
 await setProjectTrustedMode(p,true);const s=await m.sessions.start(p,'interactive',scope);const result=await runShell(m,p,s.session_id,'node-version');assert.equal(result.isError,false);assert.ok(JSON.stringify(result).includes('stdout'));await assert.rejects(runShell(m,p,s.session_id,'rm'),/NOT_REGISTERED/);await assert.rejects(runShell(m,p,s.session_id,'node-version',['-e','arbitrary']),/MCP_TOOL_ARGUMENTS_INVALID/);await m.emergency(p);await assert.rejects(runShell(m,p,s.session_id,'pwd'),/REVOKED_OR_EXPIRED/);
}));
test('invalid images and unbounded content are denied; secrets are redacted recursively',async()=>{
 await assert.rejects(forwardResult({content:[{type:'image',mimeType:'image/png',data:'not-base64'}]}));await assert.rejects(forwardResult({content:Array(21).fill({type:'text',text:'x'})}),/MCP_RESULT_LIMIT/);
 const result=await forwardResult({content:[{type:'text',text:JSON.stringify({Authorization:'Bearer secret',nested:{password:'sensitive'}})}],structuredContent:{cookie:'private'}});assert.ok(!JSON.stringify(result).includes('sensitive'));assert.ok(!JSON.stringify(result).includes('Bearer secret'));
});

test('central revoke closes an idle upstream transport across authority instances',()=>fixture(async(m,p)=>{
 await setProjectTrustedMode(p,true); const h=await m.connection(p,'one');
 centralTrust.revoke(); await new Promise(r=>setTimeout(r,450));
 assert.equal(h.transport.pid,null);
}));
