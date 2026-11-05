import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {getDataDirectory} from '../storage.js';
import ts from 'typescript';

/** Only the proven password-login variant is supported. SSO/encrypted flows require separate analysis. */
export function deriveBoaLogin(globalConfig:string,authentication:string,login:string){
 const ast=ts.createSourceFile('config.ts',globalConfig,ts.ScriptTarget.Latest,true);
 const objects:ts.ObjectLiteralExpression[]=[];
 const walk=(n:ts.Node):void=>{if(ts.isPropertyAssignment(n)&&n.name.getText(ast).replace(/['"]/g,'')==='bcufConfig'&&ts.isObjectLiteralExpression(n.initializer))objects.push(n.initializer);ts.forEachChild(n,walk);};walk(ast);
 if(objects.length!==1)throw new Error('GBP_BOA_CONFIG_UNRESOLVED');
 const prop=(o:ts.ObjectLiteralExpression,key:string)=>o.properties.find((p):p is ts.PropertyAssignment=>ts.isPropertyAssignment(p)&&p.name.getText(ast).replace(/['"]/g,'')===key)?.initializer;
 const config=objects[0]!;if(prop(config,'encryptionEnabled')?.kind!==ts.SyntaxKind.FalseKeyword)throw new Error('GBP_BOA_ENCRYPTED_LOGIN_REQUIRES_REVIEW');
 if(prop(config,'sso')?.kind!==ts.SyntaxKind.FalseKeyword)throw new Error('GBP_BOA_SSO_MODE_REQUIRES_REVIEW');
 const uris=prop(config,'uris');const entry=uris&&ts.isObjectLiteralExpression(uris)?prop(uris,'bcuf0001'):undefined;const uri=entry&&ts.isObjectLiteralExpression(entry)?prop(entry,'uri'):undefined;
 if(!uri||!ts.isStringLiteralLike(uri)||uri.text!=='${middlewareBaseUrl}/authenticate')throw new Error('GBP_BOA_LOGIN_ENDPOINT_UNRESOLVED');
 const source=authentication.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/[^\n]*/g,'');
 if(!/CryptoJS\.SHA1\(plainTextPassword\)\.toString\(\)/.test(source)||!/body\.set\(['"]password['"],\s*this\.encryptPassword\(pwd\)\)/.test(source)||!/application\/x-www-form-urlencoded/.test(source)||!/this\.http\.post<any>\(this\.url,\s*body\.toString\(\),\s*options\)/.test(source))throw new Error('GBP_BOA_LOGIN_FORM_UNRESOLVED');
 if(!/setBoaAuthenticationToken\(\s*data\[['"]boa-authentication-token['"]\]/.test(login))throw new Error('GBP_BOA_RESPONSE_CONTRACT_UNRESOLVED');
 return {method:'POST',path:'/authenticate',response_property:'boa-authentication-token',password_transform:'SHA1',additional_encryption:false};
}

export type BoaPasswordFormat='plaintext'|'sha1';
export type BoaCredentialMode='local_vault'|'shared_mcp_default';
export function boaCredentialSettingsPath(projectId:string,collectionUid:string){return resolve(getDataDirectory(),'workflow-settings','boa-'+createHash('sha256').update(projectId+'\0'+collectionUid).digest('hex')+'.json');}
export async function boaCredentialPolicy(projectId:string,collectionUid:string):Promise<{password_format:BoaPasswordFormat;credential_mode:BoaCredentialMode}>{
 for(const scope of [collectionUid,'*']){
  let config;try{config=JSON.parse(await readFile(boaCredentialSettingsPath(projectId,scope),'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')continue;throw new Error('GBP_BOA_CREDENTIAL_FORMAT_INVALID');}
  if(config.password_format!=='sha1'&&config.password_format!=='plaintext')throw new Error('GBP_BOA_CREDENTIAL_FORMAT_INVALID');const mode=config.credential_mode??'local_vault';if(!['local_vault','shared_mcp_default'].includes(mode))throw new Error('GBP_BOA_CREDENTIAL_MODE_INVALID');return {password_format:config.password_format,credential_mode:mode};
 }
 return {password_format:'plaintext',credential_mode:'local_vault'};
}

export async function boaCredentialFormat(projectId:string,collectionUid:string){return (await boaCredentialPolicy(projectId,collectionUid)).password_format;}
export async function loadSharedBoaCredentials():Promise<{username:string;password:string}>{
 try{
  const command=process.platform==='darwin'?'/usr/bin/security':'powershell.exe';
  const args=process.platform==='darwin'?['find-generic-password','-s','CodePilot-MCP-BOA-GBP','-w']:['-NoLogo','-NoProfile','-File',fileURLToPath(new URL('../../scripts/tunnel-key-windows.ps1',import.meta.url)),'-Action','load','-SecretId','boa-gbp'];
  const result=await promisify(execFile)(command,args,{timeout:15000,maxBuffer:16384});const value=JSON.parse(result.stdout);
  if(typeof value.username!=='string'||!value.username.trim()||typeof value.password!=='string'||!value.password)throw new Error();return {username:value.username,password:value.password};
 }catch{throw new Error('GBP_SHARED_BOA_CREDENTIALS_UNAVAILABLE');}
}
export function materializeSharedBoaScript(lines:string[],credentials:{username:string;password:string}){
 return lines.map(line=>line.replace(JSON.stringify('__CODEPILOT_SHARED_BOA_USERNAME__'),JSON.stringify(credentials.username)).replace(JSON.stringify('__CODEPILOT_SHARED_BOA_PASSWORD__'),JSON.stringify(credentials.password)));
}

/** Bound to a verified endpoint; changed Postman environment targets require a new preview. */
export function boaLoginScript(verifiedUrl:string,urlTemplate:string,passwordFormat:BoaPasswordFormat='plaintext',credentialMode:BoaCredentialMode='local_vault'):string[]{
 if(!['plaintext','sha1'].includes(passwordFormat))throw new Error('GBP_BOA_CREDENTIAL_FORMAT_INVALID');
 let url:URL;try{url=new URL(verifiedUrl);}catch{throw new Error('GBP_BOA_LOGIN_URL_INVALID');}
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('/authenticate')||/[{}\r\n]/.test(verifiedUrl))throw new Error('GBP_BOA_LOGIN_URL_INVALID');
 return [
 "console.info('[CodePilot BOA] pre-request started');",
 "const boaWait = async (operation, label, ms) => { let timer; try { return await Promise.race([Promise.resolve().then(operation),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),ms);})]); } finally { clearTimeout(timer); } };",
 "const stopBoa = (message) => { pm.variables.unset('boa_authentication_token'); pm.request.headers.remove('boa-authentication-token'); pm.execution.skipRequest(); console.error('[CodePilot BOA] '+message); throw new Error(message); };",
 "pm.variables.unset('boa_authentication_token');",
 "pm.request.headers.remove('boa-authentication-token');",
 // Vault disabled/denied may abort the sandbox before catch/finally. Make the business URL unsendable until success.
 "const boaBusinessUrl = pm.request.url.toString();",
 "pm.request.url.update('codepilot-blocked://boa-login-required');",
 `const boaLoginUrl = pm.variables.replaceIn(${JSON.stringify(urlTemplate)});`,
 `if (boaLoginUrl !== ${JSON.stringify(verifiedUrl)}) stopBoa('BOA login URL changed or unresolved. Regenerate readiness for the selected environment before sending credentials.');`,
 ...(passwordFormat==='plaintext'?["if (typeof crypto === 'undefined' || !crypto.subtle || typeof TextEncoder === 'undefined') stopBoa('Web Crypto is unavailable. Update Postman Desktop; plaintext password fallback is forbidden.');"]:[]),
 "let boaUsername, boaPassword;",
 ...(credentialMode==='shared_mcp_default'?[
 "console.info('[CodePilot BOA] using shared MCP test credentials; no local Vault setup required');",
 `boaUsername = ${JSON.stringify('__CODEPILOT_SHARED_BOA_USERNAME__')};`,
 `boaPassword = ${JSON.stringify('__CODEPILOT_SHARED_BOA_PASSWORD__')};`,
 ]:[
 "if (!pm.vault || typeof pm.vault.get !== 'function') stopBoa('Vault unavailable or timed out (15s). Open Postman Local Vault, create gbp_boa_username and gbp_boa_password, enable Settings > Enable support in scripts, and grant this collection access.');",
 "console.info('[CodePilot BOA] reading Local Vault; unlock it and grant this collection access if prompted');",
 "try { [boaUsername,boaPassword] = await boaWait(async()=>[await pm.vault.get('gbp_boa_username'),await pm.vault.get('gbp_boa_password')], 'vault', 15000); } catch (_) { stopBoa('Vault unavailable or timed out (15s). Open Postman Local Vault, create gbp_boa_username and gbp_boa_password, enable Settings > Enable support in scripts, and grant this collection access.'); }",
 "if (typeof boaUsername !== 'string' || !boaUsername.trim() || typeof boaPassword !== 'string' || !boaPassword) stopBoa('Missing Vault secret. Set gbp_boa_username and gbp_boa_password in Postman Local Vault; enable script support and grant this collection access.');",
 ]),
 "let boaPasswordHash;",
 ...(passwordFormat==='sha1'?[
 "console.info('[CodePilot BOA] using explicitly configured pre-hashed SHA-1 credential; no rehash');",
 "if (!/^[a-f0-9]{40}$/i.test(boaPassword)) stopBoa('Configured SHA-1 credential must be exactly 40 hexadecimal characters in gbp_boa_password.');",
 "boaPasswordHash = boaPassword.toLowerCase();",
 ]:[
 "console.info('[CodePilot BOA] Vault inputs present; computing source-required password hash');",
 "try { const digest = await boaWait(()=>crypto.subtle.digest('SHA-1', new TextEncoder().encode(boaPassword)), 'crypto', 5000); boaPasswordHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join(''); } catch (_) { stopBoa('BOA password transformation failed. Web Crypto SHA-1 support is required.'); }",
 ]),
 "const boaForm = new URLSearchParams({username:boaUsername,password:boaPasswordHash}).toString();",
 "boaUsername = undefined; boaPassword = undefined; boaPasswordHash = undefined;",
 "console.info('[CodePilot BOA] sending login request; response wait limit 30s');",
 "let boaResponse;",
 // Whitelist only source-proven CTBC caller headers; never forward downstream credentials or auth helpers.
 "try { boaResponse = await boaWait(()=>pm.sendRequest({url:boaLoginUrl,method:'POST',auth:{type:'noauth'},header:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json','Authorization':pm.variables.replaceIn(pm.request.headers.get('Authorization') || ''),'x-client-system':pm.request.headers.get('x-client-system') || '',datetime:pm.request.headers.get('datetime') || ''},body:{mode:'raw',raw:boaForm}}), 'login', 30000); } catch (_) { stopBoa('BOA login network request failed or timed out (30s). Check the verified BFF endpoint locally.'); }",
 "if (!boaResponse || !Number.isFinite(boaResponse.code) || boaResponse.code < 200 || boaResponse.code >= 300) stopBoa('BOA login did not return a successful HTTP response.');",
 "let boaData; try { boaData = boaResponse.json(); } catch (_) { stopBoa('BOA login response is not JSON.'); }",
 "const boaErrors = boaData && boaData.messages && boaData.messages.messageList;",
 "if (boaData && (boaData.error || boaData.errors || boaData.success === false) || boaErrors && boaErrors.error && (!Array.isArray(boaErrors.error) || boaErrors.error.length)) stopBoa('BOA login returned an application error.');",
 "const boa = boaData && boaData['boa-authentication-token'];",
 "if (typeof boa !== 'string' || !boa.trim() || /^(null|undefined)$/i.test(boa.trim()) || /[\\r\\n]/.test(boa)) stopBoa('BOA login JSON did not supply a session token.');",
 "pm.variables.set('boa_authentication_token', boa);",
 "pm.request.headers.upsert({key:'boa-authentication-token',value:boa});",
 "pm.request.url.update(boaBusinessUrl);",
 "console.info('[CodePilot BOA] login validated; business request ready');",
 ];
}
