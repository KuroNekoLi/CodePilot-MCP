import {resolveReadonlyClassUrl,type ClassUrlResolution} from '../api/typescript-class-url.js';
import ts from "typescript";
import {deriveBoaLogin,boaLoginScript,boaCredentialFormat,boaCredentialPolicy,loadSharedBoaCredentials,materializeSharedBoaScript,type BoaPasswordFormat,type BoaCredentialMode} from "./boa-session.js";
import { createHash,randomUUID } from 'node:crypto';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {resolve,dirname,posix} from 'node:path';
import YAML from 'yaml';
import {resolveProjectFilePath} from '../workspace/registry.js';
import {getDataDirectory} from '../storage.js';
import {getProjectWorkflow,GBP_WORKFLOW} from './gbp.js';
import {extractHeaderBindings} from './header-inserters.js';
import {unwrapPostman} from '../adapters/postman-shapes.js';
import type {RequestAdapter} from './postman-request.js';
import {deriveCtbcReadiness,yamlScalar,inspectSecpReference,type CtbcInput} from './ctbc-downstream.js';
export type ReadinessInput={component:string;service_xml:string;header_sources:string[];interceptors:string[];authentication_sources:string[];frontend_config:string;method:string;url:string;collection_uid:string;reference_request_id?:string|undefined;bootstrap_empty_collection?:boolean|undefined;frontend_base_url_property?:string|undefined;boa_login_url?:string|undefined};
type Evidence={path:string;sha256:string};
type Readiness={id:string;project_id:string;created:number;input:ReadinessInput|CtbcInput;shared_credential_fingerprint?:string;authorization_source?:{path:string;property:string};evidence:Evidence[];headers:Array<{key:string;value:string}>;script:string[];report:Record<string,unknown>};
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scriptFor=(authVar:string|null,boa:boolean,taiwanClock:boolean,login?:{url:string;template:string;password_format:BoaPasswordFormat;credential_mode:BoaCredentialMode})=>[
 ...(authVar?[`if (!pm.variables.get(${JSON.stringify(authVar)})) { pm.execution.skipRequest(); throw new Error('Missing verified BFF Authorization variable'); }`]:[]),
 "const instant = new Date();",
 ...(taiwanClock?[
 "const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3,hour12:false}).formatToParts(instant).map(p=>[p.type,p.value]));",
 "const hour=parts.hour==='24'?'00':parts.hour;",
 "pm.request.headers.upsert({key:'datetime',value:parts.year+'-'+parts.month+'-'+parts.day+'T'+hour+':'+parts.minute+':'+parts.second+'.'+parts.fractionalSecond+'Z'});",
 ]:["pm.request.headers.upsert({key:'datetime',value:instant.toISOString()});"]),
 ...(boa&&login?boaLoginScript(login.url,login.template,login.password_format,login.credential_mode):[]),
 "const trace = pm.variables.replaceIn('{{$guid}}').replace(/-/g,'');",
 "const span = pm.variables.replaceIn('{{$guid}}').replace(/-/g,'').slice(0,16);",
 "pm.request.headers.upsert({key:'traceparent',value:'00-'+trace+'-'+span+'-01'});",
];
function requestScript(record:Readiness,desired:Record<string,unknown>){
 const variables=[...new Set([...JSON.stringify({body:desired.rawModeData,query:desired.queryParams}).matchAll(/\{\{([^{}]+)\}\}/g)].map(m=>m[1]!))];
 return [...variables.map(name=>`if (pm.variables.get(${JSON.stringify(name)}) === undefined || pm.variables.get(${JSON.stringify(name)}) === '') { pm.execution.skipRequest(); throw new Error('Missing request input variable: '+${JSON.stringify(name)}); }`),...record.script];
}
function pathFor(id:string){if(!/^readiness_[a-f0-9]{32}$/.test(id))throw new Error('GBP_READINESS_ID_INVALID');return resolve(getDataDirectory(),'workflow-readiness',`${id}.json`);}
export function componentContract(text:string,method:string,pathname:string){
 const ast=ts.createSourceFile('component.ts',text,ts.ScriptTarget.Latest,true);const matches:Array<{required:string[];optional:string[];line:number;url_resolution?:ClassUrlResolution}>=[];
 function visit(node:ts.Node):void{
  if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&node.expression.name.text===method.toLowerCase()){
   let block:ts.Node=node;while(block.parent&&!ts.isBlock(block))block=block.parent;
   const declarations:ts.VariableDeclaration[]=[];const collect=(n:ts.Node):void=>{if(ts.isVariableDeclaration(n))declarations.push(n);ts.forEachChild(n,collect);};collect(block);
   const arg=node.arguments[0];const candidates=arg&&ts.isIdentifier(arg)?declarations.filter(d=>d.name.getText(ast)===arg.text):[];
   const expression=arg&&ts.isStringLiteralLike(arg)?arg:candidates.length===1?candidates[0]?.initializer:undefined;
   const classUrl=resolveReadonlyClassUrl(arg,ast);
   const resolvedUrl=classUrl?.value??(expression&&ts.isStringLiteralLike(expression)?expression.text:undefined);
   if(resolvedUrl&&resolvedUrl.endsWith(pathname)){
    const body=node.arguments[1];const payload=body&&ts.isIdentifier(body)?declarations.find(d=>d.name.getText(ast)===body.text)?.initializer:body;
    if(!payload||!ts.isObjectLiteralExpression(payload))throw new Error('GBP_PAYLOAD_REQUIRES_SOURCE_REVIEW');
    const required=payload.properties.map(p=>p.name&&ts.isStringLiteralLike(p.name)?p.name.text:p.name?.getText(ast)).filter((x):x is string=>Boolean(x));
    const optional:string[]=[];const assignments=(n:ts.Node):void=>{if(ts.isBinaryExpression(n)&&ts.isElementAccessExpression(n.left)&&body&&n.left.expression.getText(ast)===body.getText(ast)&&n.left.argumentExpression&&ts.isStringLiteralLike(n.left.argumentExpression))optional.push(n.left.argumentExpression.text);ts.forEachChild(n,assignments);};assignments(block);
    matches.push({required,optional,line:ast.getLineAndCharacterOfPosition(node.getStart(ast)).line+1,...(classUrl?{url_resolution:classUrl}:{})});
   }
  }ts.forEachChild(node,visit);
 }visit(ast);if(matches.length!==1)throw new Error('GBP_COMPONENT_API_NOT_PROVEN');return matches[0]!;
}
export async function prepareCtbcReadiness(projectId:string,input:CtbcInput,adapter:RequestAdapter){
 if(!(await getProjectWorkflow(projectId)).matched)throw new Error('GBP_IDENTITY_NOT_PROVEN');
 const evidence:Evidence[]=[];
 async function read(path:string){const p=await resolveProjectFilePath(projectId,path);const text=await readFile(p.realFile,'utf8');if(text.length>2000000)throw new Error('SOURCE_TOO_LARGE');evidence.push({path,sha256:hash(text)});return text;}
 const derived=await deriveCtbcReadiness(input,read,adapter);
 const record:Readiness={id:'readiness_'+randomUUID().replaceAll('-',''),project_id:projectId,created:Date.now(),input,evidence,...derived};
 const file=pathFor(record.id);await mkdir(dirname(file),{recursive:true,mode:0o700});const temp=file+'.tmp';await writeFile(temp,JSON.stringify(record),{mode:0o600});await rename(temp,file);
 return {analysis_id:record.id,...record.report,required_headers:record.headers,pre_request_script:record.script,evidence};
}
function isCtbc(record:Readiness){return record.report.mode==='ctbc_downstream';}
function checkPolicy(record:Readiness){
 if(record.report.source_lineage_verified!==true||record.report.workflow_version!==(isCtbc(record)?6:5))throw new Error('GBP_READINESS_POLICY_CHANGED');
}
export async function prepareReadiness(projectId:string,input:ReadinessInput,adapter:RequestAdapter){
 if(!(await getProjectWorkflow(projectId)).matched)throw new Error('GBP_IDENTITY_NOT_PROVEN');
 const evidence:Evidence[]=[];
 async function read(path:string){const p=await resolveProjectFilePath(projectId,path);const text=await readFile(p.realFile,'utf8');if(text.length>2000000)throw new Error('SOURCE_TOO_LARGE');evidence.push({path,sha256:hash(text)});return text;}
 const component=await read(input.component);
 const pathname=input.url.replace(/^.*?(\/twct-api\/)/,'$1');
 const bodyContract=componentContract(component,input.method,pathname);
 const xml=await read(input.service_xml);const serviceCode=pathname.match(/-(\d{4})$/)?.[1];if(serviceCode&&!xml.includes(`service-bpm-dcisi-twct-${serviceCode}`))throw new Error("GBP_SERVICE_MAPPING_MISMATCH");const sources=[];for(const path of input.header_sources)sources.push({path,text:await read(path)});
 const bindings=extractHeaderBindings(xml,sources);
 if(!bindings.length||bindings.some(b=>b.status==='unresolved'))throw new Error('GBP_HEADER_INSERTER_UNRESOLVED');
 let interceptorText='';for(const path of input.interceptors)interceptorText+='\n'+await read(path);
 let authText='';for(const path of input.authentication_sources)authText+='\n'+await read(path);
 if(!/useClass\s*:\s*CTBCInterceptor/.test(interceptorText)||!/useClass\s*:\s*RqHeaderSetterInterceptor/.test(interceptorText))throw new Error('GBP_INTERCEPTOR_REGISTRATION_REQUIRED');
 if(!interceptorText.includes('boa-authentication-token')||!authText.includes('boa-authentication-token'))throw new Error('GBP_CALLER_AUTH_SOURCE_REQUIRED');
 // Resolve Authorization's own runtime source, not an arbitrary environment JSON.
 const appRoot=input.component.match(/^(.*\/app)\/modules\//)?.[1];
 let loginText=authText,propertyServiceText=authText;
 if(appRoot){loginText=await read(appRoot+'/modules/bcuf/LoginScreen/LoginScreen.component.ts');propertyServiceText=await read(appRoot+'/modules/bcuf/service/CustomPropertyService.ts');}
 if(interceptorText.includes('sessionStorage.getItem("Authorization")')||interceptorText.includes("sessionStorage.getItem('Authorization')")){
  if(!/getCustomProperty\s*\(\s*['"]CTBCInterceptor['"]/.test(loginText)||!/sessionStorage\.setItem\s*\(\s*['"]Authorization['"]/.test(loginText))throw new Error('GBP_CALLER_AUTH_FLOW_UNRESOLVED');
 }
 const runtimePath=propertyServiceText.match(/customPropertyUrl\s*=\s*['"]([^'"]+)['"]/)?.[1];
 if(!runtimePath)throw new Error('GBP_CALLER_AUTH_CONFIG_PATH_UNRESOLVED');
 const authorizationPath=appRoot?posix.normalize(appRoot+'/../'+runtimePath.replace(/^\//,'')):input.frontend_config;
 if(!appRoot&&!input.frontend_config.endsWith(runtimePath.replace(/^\//,'')))throw new Error('GBP_RUNTIME_CONFIG_MAPPING_MISMATCH');
 const environment=JSON.parse(await read(input.frontend_config));
 if(environment.bcufConfig!==undefined){const config=environment.bcufConfig;if(!config||typeof config!=='object'||Array.isArray(config)||['sso','encryptionEnabled'].some(key=>Object.hasOwn(config,key)&&config[key]!==false))throw new Error('GBP_BOA_ENVIRONMENT_MODE_REQUIRES_REVIEW');}
 const frontend=JSON.parse(await read(authorizationPath));
 if(!frontend.CTBCInterceptor||!Object.hasOwn(frontend.CTBCInterceptor,'Authorization'))throw new Error('GBP_CALLER_AUTH_CONFIG_MISSING');
 const callerAuth=frontend.CTBCInterceptor.Authorization;
 if(typeof callerAuth!=='string'||callerAuth.includes('${')||/[\r\n]/.test(callerAuth))throw new Error('GBP_RUNTIME_AUTH_UNRESOLVED');
 const yamlText=await read(GBP_WORKFLOW.yaml_source);let yaml:unknown;try{yaml=YAML.parse(yamlText,{uniqueKeys:true});}catch{throw new Error('GBP_YAML_INVALID');}
 for(const b of bindings)for(const key of b.properties??[]){let value:unknown=yaml;for(const part of key.split('.'))value=value&&typeof value==='object'?(value as Record<string,unknown>)[part]:undefined;if(value===undefined)throw new Error('GBP_YAML_PROPERTY_MISSING');}
 const tokenProviders=sources.filter(source=>/class\s+SecpApAccessTokenProvider\b/.test(source.text));
 if(bindings.some(binding=>binding.token_provider)&&tokenProviders.length!==1)throw new Error('GBP_TOKEN_PROVIDER_SOURCE_REQUIRED');
 const tokenPlan=tokenProviders.map(provider=>({source:provider.path,executed_by:'BFF',caller_pre_request_required:false,enabled:(yaml as {ctbc?:{secp?:{essoFlag?:string}}})?.ctbc?.secp?.essoFlag==='Y',properties:[...provider.text.matchAll(/@Value\s*\(\s*["']\$\{([^}:]+)(?::[^}]*)?\}["']/g)].map(m=>m[1]),access_token_response:'payload.accessToken',method:'POST',runtime_verified:false}));
 const snapshot=unwrapPostman(await adapter.getCollectionRaw(input.collection_uid));const collection=(snapshot.collection??snapshot) as Record<string,unknown>;
 const variables=(collection.variable??[]) as Array<{key:string;value:unknown}>;
 let reference:Record<string,unknown>={};
 if(input.reference_request_id)reference=unwrapPostman(await adapter.getRequestRaw(input.collection_uid.replace(/^\d+-/,''),input.reference_request_id,input.collection_uid));
 const rq=(reference.request??reference) as Record<string,unknown>;const referenceUrl=typeof rq.url==='object'?(rq.url as {raw?:string})?.raw:rq.url;
 const resolveUrl=(url:string)=>url.replace(/\{\{([^{}]+)\}\}/g,(_,key:string)=>{const v=variables.find(x=>x.key===key)?.value;if(typeof v!=='string')throw new Error('POSTMAN_URL_VARIABLE_UNRESOLVED');return v;});
 if(input.reference_request_id){if(rq.method!==input.method||typeof referenceUrl!=='string'||resolveUrl(referenceUrl)!==resolveUrl(input.url))throw new Error('GBP_REFERENCE_ENDPOINT_MISMATCH');}
 else {
  if(!input.bootstrap_empty_collection||!input.frontend_base_url_property)throw new Error('GBP_REFERENCE_REQUIRED');
  if(!Array.isArray(collection.item)||collection.item.length!==0)throw new Error('GBP_BOOTSTRAP_COLLECTION_NOT_EMPTY');
  let base:unknown=environment;for(const key of input.frontend_base_url_property.split('.'))base=base&&typeof base==='object'?(base as Record<string,unknown>)[key]:undefined;
  const selected=resolveUrl('{{middlewareBaseUrl}}');
  if(typeof base!=='string'||base!==selected||!/^https?:\/\//.test(base)||resolveUrl(input.url)!==base.replace(/\/$/,'')+pathname)throw new Error('GBP_BOOTSTRAP_BASE_NOT_SOURCE_PROVEN');
 }

 const authVar=typeof callerAuth==='string'&&callerAuth?variables.find(v=>v.value===callerAuth)?.key:null;
 const materializeAuth=typeof callerAuth==='string'&&Boolean(callerAuth)&&!authVar;
 if(collection.auth||reference.auth||rq.auth)throw new Error('GBP_INHERITED_AUTH_REQUIRES_REVIEW');
 if((collection.event as unknown[]|undefined)?.length||(reference.event as unknown[]|undefined)?.length||(reference.events as unknown[]|undefined)?.length||reference.preRequestScript)throw new Error('GBP_EXISTING_SCRIPT_REQUIRES_REVIEW');
 const boa=/boa-authentication-token/.test(interceptorText);
 let boaLogin:{url:string;template:string;password_format:BoaPasswordFormat;credential_mode:BoaCredentialMode}|undefined;let boaReport:Record<string,unknown>|undefined;
 if(boa){
  if(!appRoot)throw new Error('GBP_BOA_LOGIN_SOURCE_REQUIRED');
  const contract=deriveBoaLogin(await read(appRoot+'/modules/shared/globalConfig.ts'),await read(appRoot+'/modules/bcuf/service/authentication.service.ts'),loginText);
  await read(appRoot+'/modules/bcuf/utils/bcuf.framework.service.ts');
  const explicit=input.boa_login_url??variables.find(v=>v.key==='boaLoginUrl')?.value;
  if(explicit!==undefined&&typeof explicit!=='string')throw new Error('GBP_BOA_LOGIN_URL_INVALID');
  const template=input.boa_login_url??(explicit?'{{boaLoginUrl}}':'{{middlewareBaseUrl}}/authenticate');
  const loginUrl=resolveUrl(template);
  // The selected base is also proven by the matching business/reference endpoint, never guessed from localhost.
  const base=resolveUrl('{{middlewareBaseUrl}}').replace(/\/$/,'');
  if(!resolveUrl(input.url).startsWith(base+'/'))throw new Error('GBP_BOA_BFF_BASE_MISMATCH');
  const policy=await boaCredentialPolicy(projectId,input.collection_uid);const passwordFormat=policy.password_format;
  boaLoginScript(loginUrl,template,passwordFormat,policy.credential_mode); // validates URL before any executable proposal exists
  // Overrides must be explicitly configured, not silently inferred from another Collection.
  boaLogin={url:loginUrl,template,password_format:passwordFormat,credential_mode:policy.credential_mode};
  boaReport={...contract,password_input_format:passwordFormat,password_hash_reapplied:passwordFormat==='plaintext',url:loginUrl,mode:'direct_send_request_vault',credential_handling:policy.credential_mode==='shared_mcp_default'?'automatic_shared_mcp_default':'automatic_local_vault_reuse',credential_mode:policy.credential_mode,shared_credential_visibility:policy.credential_mode==='shared_mcp_default'?'All connected MCP users may generate requests using this test account; members of the destination Collection can inspect its login credentials.':null,credential_entry_per_request_required:false,credential_form_assembly:'automatic',vault_secrets:policy.credential_mode==='shared_mcp_default'?[]:['gbp_boa_username','gbp_boa_password'],token_scope:'current_run_local',token_snapshot_reused:false,remote_login_verified:false,environment_bound:true,login_headers:'form Content-Type, Accept and source-proven CTBC caller Authorization/datetime/x-client-system only; no downstream credentials',vault_setup:policy.credential_mode==='shared_mcp_default'?'Not required: the MCP server provisions the shared test credentials.':'Postman Local Vault > create both secrets > Settings > Enable support in scripts > grant collection access',supported_execution:policy.credential_mode==='shared_mcp_default'?'Postman HTTP request execution; no per-user Vault dependency.':'Postman Desktop manual HTTP request/collection run; Vault is unavailable in CLI/Newman/monitors'};
 }

 const taiwanClock=/timeZone\s*:\s*['"]Asia\/Taipei['"]/.test(interceptorText);
 const clientSystem=interceptorText.match(/["']x-client-system["']\s*:\s*["']([^"']+)["']/)?.[1];if(!clientSystem)throw new Error('GBP_CLIENT_SYSTEM_SOURCE_REQUIRED');
 const headers=[{key:'Content-Type',value:'application/json;charset=utf-8'},{key:'Accept',value:'application/json'},{key:'x-client-system',value:clientSystem},...(authVar?[{key:'Authorization',value:`{{${authVar}}}`}]:materializeAuth?[{key:'Authorization',value:'{{codepilot_source_authorization}}'}]:[]),...(boa?[{key:'boa-authentication-token',value:'{{boa_authentication_token}}'}]:[])];
 const report={workflow_version:5,boa_login:boaReport,source_lineage_verified:true,authorization_source:{path:authorizationPath,property:"CTBCInterceptor.Authorization"},token_plan:tokenPlan,datetime_rule:taiwanClock?'Replicate CTBC interceptor Taiwan local time with literal Z suffix; this is source behavior, not an assertion of UTC correctness':'UTC ISO',payload_contract:bodyContract,caller_header_evidence:{authorization:'CTBCInterceptor → sessionStorage → CustomPropertyService runtime JSON',boa:'RqHeaderSetterInterceptor → AuthenticationService → login response',client_system:'registered CTBCInterceptor literal'},component:input.component,endpoint:{method:input.method,url:input.url},reference_request_id:input.reference_request_id,downstream:bindings,caller_authorization_variable:authVar,source_authorization_materialized:materializeAuth,credential_disclosure:materializeAuth?'The frontend runtime Authorization will be stored as a literal header in this remote Collection and visible to its members. The value is never shown in Chat.':null,boa_source:'current BFF login response',boa_reference_literal_not_copied:true,secp_boundary:'BFF obtains its downstream token; caller pre-request must not substitute a BOA token with SECP',readiness:'configuration_plan_only',authentication_runtime_verified:false,required_runtime_variables:[],reference_differences:['BOA snapshot replaced with runtime variable','datetime and traceparent generated per request',materializeAuth?'BFF Authorization loaded internally from frontend runtime configuration':'BFF Authorization variable matched to frontend runtime configuration'],reference_hash:input.reference_request_id?hash(reference):null,reference_mode:input.reference_request_id?'explicit_read_only_reference':'source_bound_empty_collection',collection_hash:hash(collection),collection_context_hash:hash({auth:collection.auth,event:collection.event,variable:collection.variable})};
 const sharedCredentials=boaLogin?.credential_mode==='shared_mcp_default'?await loadSharedBoaCredentials():undefined;
 const record:Readiness={...(sharedCredentials?{shared_credential_fingerprint:hash(sharedCredentials)}:{}),id:`readiness_${randomUUID().replaceAll('-','')}`,project_id:projectId,created:Date.now(),input,authorization_source:{path:authorizationPath,property:"CTBCInterceptor.Authorization"},evidence,headers,script:scriptFor(authVar??null,boa,taiwanClock,boaLogin),report};
 const file=pathFor(record.id);await mkdir(dirname(file),{recursive:true,mode:0o700});const temp=file+'.tmp';await writeFile(temp,JSON.stringify(record),{mode:0o600});await rename(temp,file);
 return {analysis_id:record.id,...report,required_headers:headers,pre_request_script:record.script,evidence};
}
export async function requireReadiness(projectId:string,id:string,desired:Record<string,unknown>,options:{verificationOnly?:boolean}={}){
 const record=JSON.parse(await readFile(pathFor(id),'utf8')) as Readiness;
 if(record.project_id!==projectId||(!options.verificationOnly&&Date.now()-record.created>600000))throw new Error('GBP_READINESS_EXPIRED');
 checkPolicy(record);
 if(record.report.boa_login && (record.report.boa_login as {password_input_format?:string}).password_input_format!==await boaCredentialFormat(projectId,record.input.collection_uid))throw new Error('GBP_BOA_CREDENTIAL_FORMAT_CHANGED_REANALYZE');
 if(record.report.boa_login && (record.report.boa_login as {credential_mode?:string}).credential_mode!==(await boaCredentialPolicy(projectId,record.input.collection_uid)).credential_mode)throw new Error('GBP_BOA_CREDENTIAL_MODE_CHANGED_REANALYZE');
 for(const source of record.evidence){const p=await resolveProjectFilePath(projectId,source.path);if(hash(await readFile(p.realFile,'utf8'))!==source.sha256)throw new Error('GBP_SOURCE_CHANGED_REANALYZE');}
 if(desired.method!==record.input.method||desired.url!==record.input.url)throw new Error('GBP_READINESS_ENDPOINT_MISMATCH');
 const hs=(desired.headerData??[]) as Array<{key:string;value:string}>;
 for(const required of record.headers){const found=hs.filter(h=>h.key.toLowerCase()===required.key.toLowerCase());if(found.length!==1||found[0]!.value!==required.value)throw new Error('GBP_REQUIRED_CALLER_HEADER_MISSING');}
 const contract=record.report.payload_contract as {required:string[];optional:string[]};
 if(isCtbc(record)&&record.report.request_type==='query'){
  if(desired.rawModeData!==''||desired.dataMode!=='raw')throw new Error('GBP_CTBC_QUERY_BODY_FORBIDDEN');
  const query=desired.queryParams;
  if(!Array.isArray(query)||query.length!==contract.required.length||query.some(q=>!q||typeof q.key!=='string'||typeof q.value!=='string'||!q.value.trim()||q.enabled===false)||new Set(query.map(q=>q.key)).size!==query.length||contract.required.some(key=>!query.some(q=>q.key===key)))throw new Error('GBP_CTBC_QUERY_CONTRACT_MISMATCH');
 }else{
  if(isCtbc(record)&&Array.isArray(desired.queryParams)&&desired.queryParams.length)throw new Error('GBP_CTBC_BODY_QUERY_FORBIDDEN');
  let body:Record<string,unknown>;try{body=JSON.parse(String(desired.rawModeData));}catch{throw new Error('GBP_PAYLOAD_JSON_REQUIRED');}
  if(!body||typeof body!=='object'||Array.isArray(body)||contract.required.some(key=>!Object.hasOwn(body,key))||Object.keys(body).some(key=>![...contract.required,...contract.optional].includes(key)))throw new Error('GBP_PAYLOAD_CONTRACT_MISMATCH');
 }
 const events=desired.events as Array<{listen:string;script:{exec:string[]}}> |undefined;
 if(!events||hash(events)!==hash([{listen:'prerequest',script:{type:'text/javascript',exec:requestScript(record,desired)}}]))throw new Error('GBP_REQUIRED_PREREQUEST_MISSING');
 if(desired.auth)throw new Error('GBP_AUTH_OVERRIDE_REQUIRES_REVIEW');
 return record;
}

export async function materializeReadiness(projectId:string,id:string,desired:Record<string,unknown>,options:{verificationOnly?:boolean}={}){
 const ready=await requireReadiness(projectId,id,desired,options);
 const result=structuredClone(desired);
 if(ready.report.source_authorization_materialized){const p=await resolveProjectFilePath(projectId,ready.authorization_source!.path);const text=await readFile(p.realFile,'utf8');if(!ready.evidence.some(e=>e.path===ready.authorization_source!.path&&e.sha256===hash(text)))throw new Error('GBP_SOURCE_CHANGED_REANALYZE');const value=isCtbc(ready)?yamlScalar(text,ready.authorization_source!.property):JSON.parse(text).CTBCInterceptor?.Authorization;if(typeof value!=="string"||!value||/[\r\n]/.test(value))throw new Error('GBP_SOURCE_AUTH_INVALID');const headers=result.headerData as Array<{key:string;value:string}>;for(const h of headers)if(h.key.toLowerCase()==='authorization')h.value=value;}
 if((ready.report.boa_login as {credential_mode?:string}|undefined)?.credential_mode==='shared_mcp_default'){
  const credentials=await loadSharedBoaCredentials();if(hash(credentials)!==ready.shared_credential_fingerprint)throw new Error('GBP_SHARED_BOA_CHANGED_REANALYZE');
  for(const event of result.events as Array<{script:{exec:string[]}}>)event.script.exec=materializeSharedBoaScript(event.script.exec,credentials);
 }
 return result;
}

/** Source-owned fields are assembled by the server, never transcribed by the model. */
export async function buildReadinessRequest(projectId:string,id:string,input:Record<string,unknown>){
 const record=JSON.parse(await readFile(pathFor(id),'utf8')) as Readiness;
 if(record.project_id!==projectId||Date.now()-record.created>600000)throw new Error('GBP_READINESS_EXPIRED');
 checkPolicy(record);
 if(record.report.boa_login && (record.report.boa_login as {password_input_format?:string}).password_input_format!==await boaCredentialFormat(projectId,record.input.collection_uid))throw new Error('GBP_BOA_CREDENTIAL_FORMAT_CHANGED_REANALYZE');
 if(record.report.boa_login && (record.report.boa_login as {credential_mode?:string}).credential_mode!==(await boaCredentialPolicy(projectId,record.input.collection_uid)).credential_mode)throw new Error('GBP_BOA_CREDENTIAL_MODE_CHANGED_REANALYZE');
 const allowed=new Set(['name','method','url','dataMode','rawModeData','queryParams']);
 if(Object.keys(input).some(key=>!allowed.has(key)))throw new Error('GBP_SOURCE_MANAGED_FIELDS_READ_ONLY');
 const desired={...input,...(isCtbc(record)&&Array.isArray(input.queryParams)?{queryParams:input.queryParams.map(q=>({...q,enabled:q.enabled??true}))}:{}),method:record.input.method,url:record.input.url,headerData:record.headers,events:[{listen:'prerequest',script:{type:'text/javascript',exec:requestScript(record,input)}}]};
 if(input.method&&input.method!==record.input.method||input.url&&input.url!==record.input.url)throw new Error('GBP_READINESS_ENDPOINT_MISMATCH');
 await requireReadiness(projectId,id,desired);return desired;
}

/** Recheck environment configuration before applying a short-lived source-backed plan. */
export async function verifyBoaLoginBinding(record:Readiness,adapter:RequestAdapter){
 const raw=unwrapPostman(await adapter.getCollectionRaw(record.input.collection_uid));const col=(raw.collection??raw) as Record<string,unknown>;
 if(!isCtbc(record)&&!record.input.reference_request_id&&(!Array.isArray(col.item)||col.item.length!==0))throw new Error('GBP_BOOTSTRAP_COLLECTION_CHANGED_REPREVIEW');
 if(hash({auth:col.auth,event:col.event,variable:col.variable})!==record.report.collection_context_hash)throw new Error('GBP_COLLECTION_CHANGED_REPREVIEW');
 if(isCtbc(record)){
  const plan=record.report.token_plan as {required:boolean;reference_evidence?:Awaited<ReturnType<typeof inspectSecpReference>>};
  if(plan.required){
   const previous=plan.reference_evidence;if(!previous)throw new Error('GBP_CTBC_SECP_REFERENCE_REQUIRED');
   const yaml=await readFile((await resolveProjectFilePath(record.project_id,GBP_WORKFLOW.yaml_source)).realFile,'utf8');
   const current=await inspectSecpReference(adapter,previous.collection_uid,previous.request_uid,yamlScalar(yaml,'ctbc.secp.issueforap.url'),yamlScalar(yaml,'ctbc.secp.basic.authorization'));
   if(hash(current)!==hash(previous))throw new Error('GBP_CTBC_SECP_REFERENCE_CHANGED');
  }
 }
}
