import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Script} from 'node:vm';
import {webcrypto,createHash} from 'node:crypto';
import {boaLoginScript,deriveBoaLogin,boaCredentialSettingsPath,boaCredentialFormat,materializeSharedBoaScript} from './boa-session.js';
const loginUrl='https://sit.example.test/BFF/bancs2/authenticate';
const script=boaLoginScript(loginUrl,'{{middlewareBaseUrl}}/authenticate').join('\n');
async function run(options:Record<string,any>={}){
 const vars=new Map<string,unknown>([['boa_authentication_token','stale'],['middlewareBaseUrl','https://sit.example.test/BFF/bancs2']]);
 const headers=new Map<string,string>([['boa-authentication-token','stale'],['Authorization','Basic caller-config'],['x-authorization-ap','secp-never-forward']]);
 let skipped=false,calls=0,business=0,url='https://sit.example.test/BFF/bancs2/twct-api/dcisi/query-structured-product-net-value-4009';let sent:any;const logs:string[]=[];
 const pm={variables:{get:(key:string)=>vars.get(key),set:(key:string,value:unknown)=>vars.set(key,value),unset:(key:string)=>vars.delete(key),replaceIn:(s:string)=>s.replace(/\{\{([^{}]+)\}\}/g,(_,k:string)=>String(vars.get(k)??'{{'+k+'}}'))},vault:{get:async(key:string)=>{if(options.vaultPending)return new Promise(()=>{});if(options.vaultDenied)throw Error('private password token');return key==='gbp_boa_username'?options.username??'user+ &中文':options.password??'abc';}},request:{url:{toString:()=>url,update:(u:string)=>{url=u;}},headers:{get:(key:string)=>headers.get(key),remove:(key:string)=>headers.delete(key),upsert:({key,value}:{key:string;value:string})=>headers.set(key,value)}},execution:{skipRequest:()=>{skipped=true;}},sendRequest:async(request:any)=>{calls++;sent=request;if(options.loginPending)return new Promise(()=>{});if(options.network)throw Error('private password token');return options.response??{code:200,json:()=>({'boa-authentication-token':'fresh-boa',payload:{accessToken:'secp-different'}})};}};
 if(options.shared)(pm as any).vault=undefined;
 if(options.changedUrl)vars.set('middlewareBaseUrl','https://changed.test');
 let error='';try{await new Script('(async()=>{'+(options.shared?materializeSharedBoaScript(boaLoginScript(loginUrl,'{{middlewareBaseUrl}}/authenticate','sha1','shared_mcp_default'),{username:'shared-test-user',password:options.password}).join('\n'):options.sha1?boaLoginScript(loginUrl,'{{middlewareBaseUrl}}/authenticate','sha1').join('\n'):script)+'})()').runInNewContext({pm,crypto:options.noCrypto?undefined:webcrypto,TextEncoder,URLSearchParams,console:{info:(text:string)=>logs.push(text),error:(text:string)=>logs.push(text)},setTimeout:(fn:()=>void,ms:number)=>setTimeout(fn,options.fastTimers?1:ms),clearTimeout});}catch(e){error=(e as Error).message;}
 // Even a host that aborts before catch must have an unsendable URL. Never execute actual HTTP.
 if(!skipped&&/^https?:/.test(url))business++;
 return {vars,headers,skipped,calls,business,error,sent,url,logs};
}
test('A/C: independent Vault login, SHA-1 vectors, form encoding, local fresh BOA and caller-only headers',async()=>{
 assert.match(script,/await boaWait\(\(\)=>pm\.sendRequest/);assert.doesNotMatch(script,/runRequest|bffAuthenticateRequestId|collectionVariables|344fe30c/);
 for(const [plain,expected] of [['abc','a9993e364706816aba3e25717850c26c9cd0d89d'],['password','5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8'],['密碼+ &',createHash('sha1').update('密碼+ &').digest('hex')]]){
  const r=await run({password:plain});assert.equal(r.error,'');assert.equal(r.calls,1);assert.equal(r.business,1);assert.equal(r.sent.url,loginUrl);assert.equal(r.sent.auth.type,'noauth');
  assert.equal(new URLSearchParams(r.sent.body.raw).get('username'),'user+ &中文');assert.equal(new URLSearchParams(r.sent.body.raw).get('password'),expected);assert.doesNotMatch(r.sent.body.raw,/username=user\+ &/);
  assert.equal(r.headers.get('boa-authentication-token'),'fresh-boa');assert.equal(r.vars.get('boa_authentication_token'),'fresh-boa');assert.equal(r.sent.header.Authorization,'Basic caller-config');assert.equal(r.sent.header['x-authorization-ap'],undefined);assert.equal(r.sent.header['boa-authentication-token'],undefined);assert.match(r.logs[0]!,/pre-request started/);assert.doesNotMatch(r.logs.join(' '),/user\+|fresh-boa|caller-config|secp-different/);
 }
});
test('B: every Vault/HTTP/network/JSON/business/token/crypto/URL failure skips the business request and redacts errors',async()=>{
 const cases=[{username:''},{password:''},{vaultDenied:true},{network:true},{noCrypto:true},{changedUrl:true},...[401,403,500].map(code=>({response:{code}})),{response:{code:200,json:()=>{throw Error('private password token');}}},... [{},{payload:{accessToken:'secp'}},{'boa-authentication-token':'null'},{'boa-authentication-token':'bad\r\ntoken'},{'boa-authentication-token':'valid',messages:{messageList:{error:[{code:'private'}]}}},{'boa-authentication-token':'valid',success:false}].map(data=>({response:{code:200,json:()=>data}}))];
 for(const options of cases){const r=await run(options);assert.ok(r.error,JSON.stringify(options));assert.equal(r.business,0);assert.equal(r.skipped,true);assert.equal(r.headers.has('boa-authentication-token'),false);assert.equal(r.vars.has('boa_authentication_token'),false);assert.doesNotMatch(r.error,/private|caller-config|fresh-boa/);}
 const r=await run({vaultDenied:true});assert.match(r.error,/Local Vault.*Enable support in scripts.*grant/i);
});
test('unknown/encrypted/SSO modes and invalid endpoints fail closed before generation',()=>{
 assert.throws(()=>deriveBoaLogin('const c={bcufConfig:{encryptionEnabled:true}};','',''),/ENCRYPTED_LOGIN/);
 assert.throws(()=>deriveBoaLogin('const c={bcufConfig:{encryptionEnabled:false,sso:true}};','',''),/SSO_MODE/);
 for(const u of ['file:///authenticate','https://user:password@example.test/authenticate','https://sit.test/authenticate?password=secret','https://sit.test/not-login'])assert.throws(()=>boaLoginScript(u,u));
});

test('silent pending Vault/login operations time out, emit only phase diagnostics and prevent business sends',async()=>{
 for(const options of [{vaultPending:true},{loginPending:true}]){const r=await run({...options,fastTimers:true});assert.equal(r.business,0);assert.equal(r.skipped,true);assert.match(r.error,/timed out/);assert.match(r.logs[0]!,/pre-request started/);assert.doesNotMatch(r.logs.join(' '),/fresh-boa|caller-config|old-reference/);}
});

test('explicit SHA-1 mode transmits the stored hash unchanged and never double-hashes or logs it',async()=>{
 const hash=createHash('sha1').update('fixture password').digest('hex');const r=await run({sha1:true,password:hash,noCrypto:true});assert.equal(r.error,'');assert.equal(new URLSearchParams(r.sent.body.raw).get('password'),hash);assert.doesNotMatch(r.logs.join(' '),new RegExp(hash));
 const invalid=await run({sha1:true,password:'plaintext fixture'});assert.equal(invalid.business,0);assert.match(invalid.error,/40 hexadecimal/);
});

test('explicit project credential format is reused across collections and process-independent reads; no per-request credential input',async()=>{
 const fs=await import('node:fs/promises');const os=await import('node:os');const path=await import('node:path');const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'boa-format-'));const before=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=scratch;
 try{assert.equal(await boaCredentialFormat('project','new-collection'),'plaintext');const file=boaCredentialSettingsPath('project','*');await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,JSON.stringify({password_format:'sha1'}));assert.equal(await boaCredentialFormat('project','test'),'sha1');assert.equal(await boaCredentialFormat('project','another-new-collection'),'sha1');}finally{if(before===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=before;await fs.rm(scratch,{recursive:true,force:true});}
});

test('shared MCP mode runs without any user Vault and materializes only the explicitly authorized test credentials',async()=>{
 const password=createHash('sha1').update('shared fixture').digest('hex');const template=boaLoginScript(loginUrl,'{{middlewareBaseUrl}}/authenticate','sha1','shared_mcp_default').join('\n');assert.doesNotMatch(template,/pm\.vault/);assert.doesNotMatch(template,new RegExp(password));
 const r=await run({shared:true,password,noCrypto:true});assert.equal(r.error,'');assert.equal(r.business,1);assert.equal(new URLSearchParams(r.sent.body.raw).get('username'),'shared-test-user');assert.equal(new URLSearchParams(r.sent.body.raw).get('password'),password);assert.doesNotMatch(r.logs.join(' '),new RegExp(password+'|shared-test-user'));
});
