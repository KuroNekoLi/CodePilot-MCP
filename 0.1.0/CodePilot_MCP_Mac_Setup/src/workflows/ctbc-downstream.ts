import ts from 'typescript';
import YAML from 'yaml';
import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {GBP_WORKFLOW} from './gbp.js';
import {unwrapPostman} from '../adapters/postman-shapes.js';
import type {RequestAdapter} from './postman-request.js';

const host='BFF/gbp2-extn-parent/gbp2-extn-mw-host/src/main/';
const boot='BFF/gbp2-extn-parent/gbp2-extn-mw-boot/src/main/resources/';
const java=host+'java/com/tcs/bancs/middleware/banking/extn/host/';
export const CTBC_SOURCES={
 config:boot+'config/service_config.xml',
 inserter:java+'header/ctbc/HeaderInserterTWCTCTBC.java',
 parent:java+'config/header/HeaderInserterTWCT.java',
 properties:java+'config/properties/CTBCPropeties.java',
 context:java+'config/interceptor/OutboundServiceContextInterceptor.java',
 token:'BFF/gbp2-extn-parent/gbp2-extn-core/src/main/java/com/tcs/bancs/middleware/banking/extn/core/header/SecpApAccessTokenProvider.java',
};
export type CtbcInput={mode:'ctbc_downstream';service_xml:string;service_id:string;method:string;url:string;collection_uid:string;secp_collection_uid?:string|undefined;reference_request_id?:never;component?:never};
type ReadSource=(path:string)=>Promise<string>;
type Data=Record<string,unknown>;
function fail(code:string):never{throw new Error('GBP_CTBC_'+code);}
const clean=(text:string)=>text.replace(/<!--[\s\S]*?-->/g,'');
const javaClean=(text:string)=>text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,part=>part.startsWith('//')||part.startsWith('/*')?' ':part);
const compact=(text:string)=>javaClean(text).replace(/\s+/g,'');
function one<T>(items:T[],code:string):T{if(items.length!==1)fail(code);return items[0]!;}
function attrs(raw:string):Record<string,string>{
 const matches=[...raw.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
 const keys=matches.map(m=>m[1]!);
 if(new Set(keys).size!==keys.length||raw.replace(/([\w-]+)\s*=\s*(?:"[^"]*"|'[^']*')/g,'').trim())fail('XML_ATTRIBUTES_UNSUPPORTED');
 return Object.fromEntries(matches.map(m=>[m[1]!,m[2]??m[3]??'']));
}
export function ctbcService(xml:string,id:string,method:string){
 const services=[...clean(xml).matchAll(/<service\b([^>]*?)>([\s\S]*?)<\/service\s*>/g)].map(m=>({attributes:attrs(m[1]!),body:m[2]!}));
 const service=one(services.filter(x=>x.attributes.id===id),'SERVICE_NOT_UNIQUE');
 if(service.attributes['header-inserter']!=='HeaderInserterTWCTCTBC')fail('INSERTER_UNSUPPORTED');
 const rest=one([...service.body.matchAll(/<rest-service\b([^>]*?)>([\s\S]*?)<\/rest-service\s*>/g)],'REST_SERVICE_NOT_UNIQUE');
 const route=attrs(rest[1]!).url;
 if(!route||!/^\$\{CTBC_URL\}\/(?:nvmp-|nvods-)[\w/-]+$/.test(route))fail('URL_NOT_SOURCE_BOUND');
 const m=attrs(one([...rest[2]!.matchAll(/<method\b([^>]*?)\/>/g)],'METHOD_NOT_UNIQUE')[1]!);
 if(m.type?.toUpperCase()!==method||m['media-type']!=='json'||!['query','body'].includes(m['request-type']??''))fail('REQUEST_TYPE_UNRESOLVED');
 const t=attrs(one([...service.body.matchAll(/<request-transform\b([^>]*?)\/>/g)],'TRANSFORM_NOT_UNIQUE')[1]!);
 if(t.type!=='json'||!t.value||!/^\/config\/[\w/.-]+\.json$/.test(t.value)||posix.normalize(t.value)!==t.value)fail('TRANSFORM_UNSUPPORTED');
 return {pathname:route.slice(11),request_type:m['request-type']!,transform:host+'resources'+t.value,service_id:id,inserter:service.attributes['header-inserter']};
}
export function ctbcFields(text:string):string[]{
 let parsed:unknown;try{parsed=JSON.parse(text);YAML.parse(text,{uniqueKeys:true});}catch{fail('TRANSFORM_INVALID');}
 if(!Array.isArray(parsed)||parsed.length!==1||parsed[0]?.operation!=='shift'||!parsed[0].spec||Object.keys(parsed[0]).sort().join(',')!=='operation,spec')fail('TRANSFORM_UNSUPPORTED');
 const spec=parsed[0].spec;
 if(typeof spec!=='object'||Array.isArray(spec)||!Object.keys(spec).length||Object.values(spec).some(v=>typeof v!=='string'||!/^[A-Za-z][\w]*$/.test(v))||Object.keys(spec).some(k=>!/^[A-Za-z][\w]*$/.test(k)))fail('TRANSFORM_UNSUPPORTED');
 const fields=Object.values(spec) as string[];
 if(new Set(fields).size!==fields.length)fail('TRANSFORM_AMBIGUOUS');
 return fields;
}
export function yamlScalar(text:string,property:string):string{
 let node:unknown;try{node=YAML.parse(text,{uniqueKeys:true});}catch{fail('YAML_INVALID');}
 for(const key of property.split('.')){if(!node||typeof node!=='object'||Array.isArray(node)||!Object.hasOwn(node,key))fail('YAML_PROPERTY_MISSING');node=(node as Data)[key];}
 if(typeof node!=='string'||!node||/[\r\n]|\$\{/.test(node))return fail('YAML_VALUE_UNRESOLVED');
 return node;
}
export function ctbcAuthProperty(inserter:string,parent:string,properties:string,context:string,pathname:string){
 const source=compact(inserter);
 const required=['@ComponentpublicclassHeaderInserterTWCTCTBCextendsHeaderInserterTWCT','headers.put("Authorization",resolveAuthorization());','StringmsUrl=OutboundServiceContextInterceptor.currentServiceUrl();','StringtargetKey=msUrl!=null?findAuthKey(msUrl,MS_PATH_MAPPING):findAuthKey(httpRequest.getRequestURI(),BFF_URI_KEYWORD_MAPPING);','Map<String,String>authMap=ctbcPropeties.getAuthorization();','Stringauthorization=authMap.get(targetKey);','returnauthorization!=null?authorization:authMap.get(DEFAULT_AUTH_KEY);','for(Map.Entry<String,String>entry:mapping.entrySet())','if(urlLower.contains(entry.getKey()))','returnentry.getValue();','newLinkedHashMap<>()','StringurlLower=url.toLowerCase();','headers.put("x-client-system","NVNSC");','headers.put("x-api-txno",appId+tsPart+rnd);','StringappId="NVNSC";','@Value("${ctbc.secp.essoFlag}")privateStringessoFlag;', 'if("Y".equals(essoFlag)){','StringaccessToken=secpApAccessTokenProvider.getAccessToken();','headers.put("x-authorization-ap","Bearer"+accessToken);'];
 if(required.some(part=>!source.includes(part))||!compact(parent).includes('publicCTBCPropetiesctbcPropeties;')||!compact(properties).includes('@ConfigurationProperties(prefix="ctbc")')||!compact(properties).includes('returnauthorization;')||!compact(context).includes('message.getHeaders().get("ServiceURL")')||!compact(context).includes('@GlobalChannelInterceptor(patterns="rqTransformChannel")'))fail('AUTH_LINEAGE_UNRESOLVED');
 const entries=[...source.matchAll(/MS_PATH_MAPPING\.put\("([^"]+)","([\w-]+)"\);/g)];
 if(entries.length!==(source.match(/MS_PATH_MAPPING\.put\(/g)??[]).length)fail('AUTH_MAPPING_UNRESOLVED');
 const match=one(entries.filter(e=>pathname.toLowerCase().includes(e[1]!)),'AUTH_MAPPING_NOT_UNIQUE');
 return 'ctbc.authorization.'+match[2]!;
}
const normalizedJs=(code:string)=>{const scanner=ts.createScanner(ts.ScriptTarget.Latest,true,ts.LanguageVariant.Standard,code);const tokens:string[]=[];while(scanner.scan()!==ts.SyntaxKind.EndOfFileToken){const kind=scanner.getToken();tokens.push(kind===ts.SyntaxKind.StringLiteral?JSON.stringify(scanner.getTokenValue()):scanner.getTokenText());}return tokens.join(' ');};
// Accept only the reviewed inherited TATA-style SECP acquisition pattern. The reference ID
// is discovered from the script, not copied into generated requests. Unknown scripts fail closed.
const tokenTemplate=String.raw`const ISSUEFORAP_REQUEST_ID = "REFERENCE";
const now = new Date().toISOString();
pm.variables.set("project_datetime", now);
pm.request.headers.upsert({ key: "datetime", value: now });
console.log("[TATA] datetime header (before token):", pm.request.headers.get("datetime"));
pm.request.headers.remove("authorization-ap");
pm.request.headers.remove("x-authorization-ap");
try {
const response = await pm.execution.runRequest(ISSUEFORAP_REQUEST_ID);
if (!response || response.code < 200 || response.code >= 300) {
throw new Error("issueforap HTTP " + (response?.code ?? "no response"));
}
const accessToken = response.json()?.payload?.accessToken;
if (typeof accessToken !== "string" || !accessToken.trim()) {
throw new Error("issueforap did not return payload.accessToken");
}
pm.variables.set("secpAccessToken", accessToken);
pm.request.headers.remove("datetime");
pm.request.headers.upsert({ key: "datetime", value: now });
pm.request.headers.upsert({ key: "x-authorization-ap", value: 'Bearer '+ accessToken });
console.log("[TATA] datetime header (ready):", pm.request.headers.get("datetime"));
console.log("[TATA] x-authorization-ap present:", Boolean(pm.request.headers.get("x-authorization-ap")));
} catch (error) {
console.error("[TATA] datetime was generated:", now);
console.error("TATA issueforap failed:", error.message);
pm.execution.skipRequest();
}`;
export function inheritedSecpScript(events:unknown):string{
 if(!Array.isArray(events)||events.length!==1||events[0]?.listen!=='prerequest'||events[0]?.disabled===true||events[0]?.script?.src||!Array.isArray(events[0]?.script?.exec)||events[0].script.exec.some((x:unknown)=>typeof x!=='string'))return fail('SECP_COLLECTION_SCRIPT_UNREVIEWED');
 const text=events[0].script.exec.join('\n');
 const ast=ts.createSourceFile('collection.js',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 let body=text;
 if(ast.statements.length===1&&ts.isIfStatement(ast.statements[0]!)){
  const statement=ast.statements[0]!;
  if(statement.elseStatement||!ts.isBlock(statement.thenStatement))return fail('SECP_COLLECTION_SCRIPT_UNREVIEWED');
  const condition=statement.expression.getText(ast);
  // The known TATA wrapper excludes only literal BFF endpoints, never a CTBC URL.
  const match=condition.match(/^!\s*\(\s*pm\.request\.method\s*===\s*"POST"\s*&&\s*(\[[\s\S]*?\])\.includes\(pm\.request\.url\.toString\(\)\)\s*\)$/);
  let exclusions:unknown;try{exclusions=JSON.parse(match?.[1]??'null');}catch{fail('SECP_COLLECTION_SCRIPT_UNREVIEWED');}
  if(!Array.isArray(exclusions)||!exclusions.length||exclusions.some(x=>typeof x!=='string'||!/^https?:\/\/localhost(?::\d+)?\/BFF\/[\w/-]+$/.test(x)))return fail('SECP_COLLECTION_SCRIPT_UNREVIEWED');
  body=statement.thenStatement.getText(ast).slice(1,-1);
 }
 const id=body.match(/const\s+ISSUEFORAP_REQUEST_ID\s*=\s*["'](\d+-[a-f0-9-]{36})["']/)?.[1];
 if(!id||normalizedJs(body.replace(id,'REFERENCE'))!==normalizedJs(tokenTemplate))return fail('SECP_COLLECTION_SCRIPT_UNREVIEWED');
 return id;
}
export async function inspectSecpReference(adapter:RequestAdapter,collectionUid:string,requestUid:string,expectedUrl:string,expectedAuthorization:string){
 if(!/^\d+-[a-f0-9-]{36}$/.test(collectionUid)||!/^\d+-[a-f0-9-]{36}$/.test(requestUid))return fail('SECP_REFERENCE_INVALID');
 const raw=unwrapPostman(await adapter.getCollectionRaw(collectionUid));
 const col=(raw.collection??raw) as Data;
 const requestId=requestUid.replace(/^\d+-/,'');
 let count=0;
 if(col.auth||Array.isArray(col.event)&&col.event.length)return fail('SECP_REFERENCE_INHERITANCE_UNREVIEWED');
 function visit(items:unknown,inherited=false){if(!Array.isArray(items))return;for(const item of items){if(item.request&&(item.id===requestId||item.id===requestUid)){if(inherited)return fail('SECP_REFERENCE_INHERITANCE_UNREVIEWED');count++;}visit(item.item,inherited||Boolean(item.auth)||Boolean(item.event?.length));}}
 visit(col.item);
 if(count!==1)return fail('SECP_REFERENCE_NOT_UNIQUE');
 const ref=unwrapPostman(await adapter.getRequestRaw(collectionUid.replace(/^\d+-/,''),requestId,collectionUid));
 const rq=(ref.request??ref) as Data;
 const url=typeof rq.url==='object'&&rq.url?(rq.url as {raw?:string}).raw:rq.url;
 const vars=(col.variable??[]) as Array<{key:string;value:unknown}>;
 const resolve=(value:string)=>value.replace(/\{\{([^{}]+)\}\}/g,(_,key:string)=>{const v=one(vars.filter(x=>x.key===key),'SECP_REFERENCE_VARIABLE_UNRESOLVED');if(typeof v.value!=='string')return fail('SECP_REFERENCE_VARIABLE_UNRESOLVED');return v.value;});
 const headers=(rq.headerData??rq.header) as Array<{key:string;value:string;disabled?:boolean}>;
 if((rq.auth&&(rq.auth as {type?:string}).type!=='noauth')||rq.method!=='POST'||typeof url!=='string'||url!==expectedUrl||!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[\w/-]+$/.test(expectedUrl)||!Array.isArray(headers))return fail('SECP_REFERENCE_ENDPOINT_MISMATCH');
 const auth=one(headers.filter(h=>h.key.toLowerCase()==='authorization'&&!h.disabled),'SECP_REFERENCE_AUTH_UNRESOLVED');
 if(typeof auth.value!=='string'||resolve(auth.value)!==expectedAuthorization||!headers.some(h=>h.key.toLowerCase()==='x-authorization-security'&&!h.disabled))return fail('SECP_REFERENCE_AUTH_MISMATCH');
 const events=(ref.event??ref.events??rq.event??rq.events) as Array<{listen:string;script?:{exec?:unknown}}>;
 if(!Array.isArray(events)||!events.some(e=>e.listen==='prerequest'&&Array.isArray(e.script?.exec)&&e.script.exec.length))return fail('SECP_REFERENCE_SCRIPT_MISSING');
 const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 return {collection_uid:collectionUid,request_uid:requestUid,endpoint:expectedUrl,reference_hash:digest(ref),context_hash:digest({auth:col.auth,event:col.event,variable:col.variable})};
}
export async function deriveCtbcReadiness(input:CtbcInput,read:ReadSource,adapter:RequestAdapter){
 if(!input.service_xml.startsWith(host+'resources/config/')||posix.normalize(input.service_xml)!==input.service_xml||!input.service_xml.endsWith('.xml'))return fail('SERVICE_XML_PATH_INVALID');
 const contract=ctbcService(await read(input.service_xml),input.service_id,input.method);
 const fields=ctbcFields(await read(contract.transform));
 const config=clean(await read(CTBC_SOURCES.config));
 const entry=one([...config.matchAll(/<url\b([^>]*?)\/>/g)].map(m=>attrs(m[1]!)).filter(a=>a.id==='CTBC_URL'),'BASE_MAPPING_UNRESOLVED');
 if(entry.value!=='\${bancsone.endpoint.ctbc}')return fail('BASE_MAPPING_UNRESOLVED');
 const property=ctbcAuthProperty(await read(CTBC_SOURCES.inserter),await read(CTBC_SOURCES.parent),await read(CTBC_SOURCES.properties),await read(CTBC_SOURCES.context),contract.pathname);
 const yaml=await read(GBP_WORKFLOW.yaml_source);
 const base=yamlScalar(yaml,'bancsone.endpoint.ctbc').replace(/\/$/,'');
 if(!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(base))return fail('BASE_URL_INVALID');
 const authorization=yamlScalar(yaml,property);
 if(!/^Basic [A-Za-z0-9+/=]+$/.test(authorization))return fail('AUTH_SCHEME_UNSUPPORTED');
 const flag=yamlScalar(yaml,'ctbc.secp.essoFlag');
 if(!['Y','N'].includes(flag))return fail('SECP_FLAG_UNRESOLVED');
 const raw=unwrapPostman(await adapter.getCollectionRaw(input.collection_uid));
 const col=(raw.collection??raw) as Data;
 if(col.auth||!Array.isArray(col.item)||!Array.isArray(col.variable))return fail('COLLECTION_CONTEXT_UNRESOLVED');
 const variables=col.variable as Array<{key:string;value:unknown;disabled?:boolean}>;
 const match=input.url.match(/^\{\{([\w.-]+)\}\}(\/?[\w/-]+)$/);
 if(!match)return fail('URL_TEMPLATE_REQUIRED');
 const v=one(variables.filter(x=>x.key===match![1]&&x.disabled!==true),'BASE_VARIABLE_NOT_UNIQUE');
 if(typeof v.value!=='string'||v.value.replace(/\/$/,'')!==base||v.value+match![2]!==base+contract.pathname)return fail('BASE_URL_MISMATCH');
 let secpRef:string|undefined;let secpEvidence:Awaited<ReturnType<typeof inspectSecpReference>>|undefined;
 if(flag==='Y'){
  const tokenSource=compact(await read(CTBC_SOURCES.token));
  if(!tokenSource.includes('@Value("\${ctbc.secp.issueforap.url}")')||!tokenSource.includes('restTemplate.exchange(issueForApUrl,HttpMethod.POST,')||!tokenSource.includes('root.path("payload").path("accessToken")'))return fail('SECP_PROVIDER_UNRESOLVED');
  secpRef=inheritedSecpScript(col.event);
  if(!input.secp_collection_uid)return fail('SECP_REFERENCE_COLLECTION_REQUIRED');
  secpEvidence=await inspectSecpReference(adapter,input.secp_collection_uid,secpRef,yamlScalar(yaml,'ctbc.secp.issueforap.url'),yamlScalar(yaml,'ctbc.secp.basic.authorization'));
 }else if(Array.isArray(col.event)&&col.event.length)return fail('COLLECTION_SCRIPT_UNREVIEWED');
 const authVars=variables.filter(x=>x.disabled!==true&&x.value===authorization&&/^[\w.-]+$/.test(x.key));
 const authVar=authVars.length===1&&variables.filter(v=>v.key===authVars[0]!.key).length===1?authVars[0]!.key:null;
 const headers=[{key:'Content-Type',value:'application/json'},{key:'Accept',value:'application/json'},{key:'x-client-system',value:'NVNSC'},{key:'Authorization',value:authVar?'{{'+authVar+'}}':'{{codepilot_source_authorization}}'},{key:'x-page-size',value:'9999'},{key:'x-page-number',value:'1'}];
 const expected=base+contract.pathname;
 const script=[
  '// CodePilot CTBC downstream v1',
  'const ctbcAbort = message => { pm.execution.skipRequest(); throw new Error(message); };',
  'if (pm.variables.replaceIn(pm.request.url.toString()).split("?")[0] !== '+JSON.stringify(expected)+') ctbcAbort("CTBC endpoint mismatch");',
  ...(authVar?['if (!pm.variables.get('+JSON.stringify(authVar)+')) ctbcAbort("Missing CTBC Authorization variable");']:[]),
  ...(flag==='Y'?['const ctbcToken = pm.variables.get("secpAccessToken");','if (typeof ctbcToken !== "string" || !ctbcToken.trim() || ctbcToken === "noAccessToken" || pm.request.headers.get("x-authorization-ap") !== "Bearer "+ctbcToken) ctbcAbort("SECP token missing");']:[]),
  'const ctbcParts = Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Taipei",year:"2-digit",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date()).map(p=>[p.type,p.value]));',
  'pm.request.headers.upsert({key:"x-api-txno",value:"NVNSC"+ctbcParts.year+ctbcParts.month+ctbcParts.day+ctbcParts.hour+ctbcParts.minute+ctbcParts.second+String(Math.floor(Math.random()*1000000)).padStart(6,"0")});',
  'const ctbcDate = new Date();',
  'pm.request.headers.upsert({key:"datetime",value:new Date(ctbcDate.getTime()+8*60*60*1000).toISOString().replace("Z","+08:00")});',
  'const ctbcTrace = pm.variables.replaceIn("{{$guid}}").replace(/-/g,"");',
  'const ctbcSpan = pm.variables.replaceIn("{{$guid}}").replace(/-/g,"").slice(0,16);',
  'pm.request.headers.upsert({key:"traceparent",value:"00-"+ctbcTrace+"-"+ctbcSpan+"-01"});',
 ];
 return {headers,script,authorization_source:{path:GBP_WORKFLOW.yaml_source,property},report:{workflow_version:6,mode:'ctbc_downstream',source_lineage_verified:true,endpoint:{method:input.method,url:input.url},service:contract,payload_contract:{required:fields,optional:[]},request_type:contract.request_type,authorization_source:{path:GBP_WORKFLOW.yaml_source,property},caller_authorization_variable:authVar,source_authorization_materialized:!authVar,credential_disclosure:!authVar?'Source Authorization is materialized only on approved write and visible to Collection members.':null,token_plan:{required:flag==='Y',strategy:flag==='Y'?'reviewed_inherited_secp_script':'none',reference_request_id:secpRef,reference_runtime_verified:false,reference_evidence:secpEvidence},collection_context_hash:createHash('sha256').update(JSON.stringify({auth:col.auth,event:col.event,variable:col.variable})).digest('hex'),readiness:'configuration_plan_only',authentication_runtime_verified:false}};
}
