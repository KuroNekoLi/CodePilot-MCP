import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Script} from 'node:vm';
import {ctbcService,ctbcFields,ctbcAuthProperty,yamlScalar,CTBC_SOURCES,inheritedSecpScript,inspectSecpReference} from './ctbc-downstream.js';
import {prepareCtbcReadiness,buildReadinessRequest,materializeReadiness} from './readiness.js';
import {previewRequest,applyRequest,verifyRequest,readRequestPlan,type RequestAdapter} from './postman-request.js';
import {GBP_WORKFLOW} from './gbp.js';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
const servicePath='BFF/gbp2-extn-parent/gbp2-extn-mw-host/src/main/resources/config/example/service.xml';
const transform='BFF/gbp2-extn-parent/gbp2-extn-mw-host/src/main/resources/config/example/deposits.json';
const pathname='/nvmp-dep/central-bank-report-media/v1/deposits';
const xml='<services><service id="query" header-inserter="HeaderInserterTWCTCTBC"><request-transform type="json" value="/config/example/deposits.json"/><communication><rest-service url="\${CTBC_URL}'+pathname+'"><method type="post" media-type="json" request-type="query"/></rest-service></communication></service></services>';
// Synthetic source-shape fixtures, never real account credentials or enterprise source files.
const inserter=`@Component
public class HeaderInserterTWCTCTBC extends HeaderInserterTWCT {
 @Value("\${ctbc.secp.essoFlag}") private String essoFlag;
 Map<String,String> MS_PATH_MAPPING=new LinkedHashMap<>();
 static { MS_PATH_MAPPING.put("/nvmp-dep/central-bank-report-media","example-auth"); }
 void headers(){
  String appId="NVNSC";
  if("Y".equals(essoFlag)){String accessToken=secpApAccessTokenProvider.getAccessToken();headers.put("x-authorization-ap","Bearer "+accessToken);}
  headers.put("Authorization",resolveAuthorization());headers.put("x-client-system","NVNSC");headers.put("x-api-txno",appId+tsPart+rnd);
 }
 String resolveAuthorization(){
  String msUrl=OutboundServiceContextInterceptor.currentServiceUrl();
  String targetKey=msUrl!=null?findAuthKey(msUrl,MS_PATH_MAPPING):findAuthKey(httpRequest.getRequestURI(),BFF_URI_KEYWORD_MAPPING);
  Map<String,String> authMap=ctbcPropeties.getAuthorization();
  String authorization=authMap.get(targetKey);
  return authorization!=null?authorization:authMap.get(DEFAULT_AUTH_KEY);
 }
 String findAuthKey(String url, Map<String,String> mapping){
  String urlLower=url.toLowerCase();
  for(Map.Entry<String,String> entry:mapping.entrySet()){if(urlLower.contains(entry.getKey())){return entry.getValue();}}
 }
}`;
const parent='public CTBCPropeties ctbcPropeties;';
const properties='@ConfigurationProperties(prefix="ctbc") class CTBCPropeties { Map getAuthorization(){return authorization;} }';
const context='@GlobalChannelInterceptor(patterns="rqTransformChannel") class OutboundServiceContextInterceptor { void x(){message.getHeaders().get("ServiceURL");} }';
const yaml='bancsone:\n  endpoint:\n    ctbc: https://ctbc.example.test\nctbc:\n  authorization:\n    example-auth: Basic Zml4dHVyZQ==\n  secp:\n    essoFlag: "N"\n';
const params=[{key:'txnDtStart',value:'{{txnDtStart}}',enabled:true},{key:'txnDtEnd',value:'{{txnDtEnd}}',enabled:true}];
const url='{{ctbc_url}}nvmp-dep/central-bank-report-media/v1/deposits';
test('CTBC contract requires an exact service, known request type and unique source mapping',()=>{
 const service=ctbcService(xml,'query','POST');assert.equal(service.pathname,pathname);assert.equal(service.request_type,'query');
 assert.throws(()=>ctbcService(xml,'query','GET'),/REQUEST_TYPE_UNRESOLVED/);
 assert.throws(()=>ctbcService(xml.replace('request-type="query"','request-type=""'),'query','POST'),/REQUEST_TYPE_UNRESOLVED/);
 assert.throws(()=>ctbcService(xml,'not-found','POST'),/SERVICE_NOT_UNIQUE/);
 assert.deepEqual(ctbcFields('[{"operation":"shift","spec":{"from":"txnDtStart","to":"txnDtEnd"}}]'),['txnDtStart','txnDtEnd']);
 assert.throws(()=>ctbcFields('[{"operation":"shift","spec":{"*":"&"}}]'),/TRANSFORM_UNSUPPORTED/);
 assert.equal(ctbcAuthProperty(inserter,parent,properties,context,pathname),'ctbc.authorization.example-auth');
 assert.throws(()=>ctbcAuthProperty(inserter.replace('example-auth','no-match').replace('/nvmp-dep/central-bank-report-media','/nvmp-other'),parent,properties,context,pathname),/AUTH_MAPPING_NOT_UNIQUE/);
 assert.throws(()=>ctbcAuthProperty(inserter.replace('headers.put("Authorization",resolveAuthorization());','// headers.put("Authorization",resolveAuthorization());\n'),parent,properties,context,pathname),/AUTH_LINEAGE_UNRESOLVED/);
 assert.throws(()=>yamlScalar('ctbc: 1\nctbc: 2','ctbc'),/YAML_INVALID/);
 assert.throws(()=>yamlScalar('ctbc:\n  authorization: {}','ctbc.authorization.missing'),/PROPERTY_MISSING/);
 assert.throws(()=>inheritedSecpScript([{listen:'prerequest',script:{exec:['pm.execution.runRequest("unknown");']}}]),/SECP_COLLECTION_SCRIPT_UNREVIEWED/);
});
test('CTBC readiness, source-owned auth, query contract, approved write, readback, conflict, and no BOA',async()=>{
 const scratch=await mkdtemp(resolve(tmpdir(),'gbp-ctbc-ready-'));const old=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(scratch,'data');
 try{
 const root=resolve(scratch,'repo');await mkdir(root);execFileSync('git',['init','--quiet',root]);execFileSync('git',['-C',root,'remote','add','origin','https://example.test/twn_ctbc_ec/gbp.git']);
 const sources:Record<string,string>={[GBP_WORKFLOW.identity.required_markers[0]!]:'<project/>',[GBP_WORKFLOW.yaml_source]:yaml,[servicePath]:xml,[transform]:'[{"operation":"shift","spec":{"from":"txnDtStart","to":"txnDtEnd"}}]',[CTBC_SOURCES.config]:'<urls><url id="CTBC_URL" value="\${bancsone.endpoint.ctbc}"/></urls>',[CTBC_SOURCES.inserter]:inserter,[CTBC_SOURCES.parent]:parent,[CTBC_SOURCES.properties]:properties,[CTBC_SOURCES.context]:context};
 for(const [path,text] of Object.entries(sources)){await mkdir(dirname(resolve(root,path)),{recursive:true});await writeFile(resolve(root,path),text);}
 const registration=await requestProjectRegistration(root);const project=await approveProjectRegistration(registration.request_id,'read_only');const id=project.project_id;
 let generated:Record<string,unknown>|undefined;let writes=0;let vars=[{key:'ctbc_url',value:'https://ctbc.example.test/'}];
 const adapter:RequestAdapter={
  getCollectionRaw:async()=>({collection:{variable:vars,item:generated?[{id:'request1',request:{...generated,url:{raw:url+'?txnDtStart={{txnDtStart}}&txnDtEnd={{txnDtEnd}}',query:params.map(q=>({key:q.key,value:q.value}))}}}]:[]}}),
  getRequestRaw:async()=>({request:{...generated,url:{raw:url+'?txnDtStart={{txnDtStart}}&txnDtEnd={{txnDtEnd}}',query:params.map(q=>({key:q.key,value:q.value}))}}}),
  write:async(_name,args)=>{writes++;generated=Object.fromEntries(Object.entries(args).filter(([k])=>!['collectionId','requestId'].includes(k)));return {};}
 };
 const input={mode:'ctbc_downstream' as const,service_xml:servicePath,service_id:'query',method:'POST',url,collection_uid:'1-col'};
 const readiness=await prepareCtbcReadiness(id,input,adapter);
 assert.equal(JSON.stringify(readiness).includes('Zml4dHVyZQ'),false);
 assert.equal(JSON.stringify(readiness).includes('boa-authentication-token'),false);
 assert.match(JSON.stringify(readiness),/ctbc.authorization.example-auth/);
 const rq={name:'direct request',dataMode:'raw',rawModeData:'',queryParams:params};
 const desired=await buildReadinessRequest(id,readiness.analysis_id,rq);
 assert.doesNotThrow(()=>new Script((desired.events as any)[0].script.exec.join('\n')));
 await assert.rejects(()=>buildReadinessRequest(id,readiness.analysis_id,{...rq,rawModeData:'{}'}),/QUERY_BODY_FORBIDDEN/);
 await assert.rejects(()=>buildReadinessRequest(id,readiness.analysis_id,{...rq,queryParams:params.slice(1)}),/QUERY_CONTRACT_MISMATCH/);
 await assert.rejects(()=>buildReadinessRequest(id,readiness.analysis_id,{...rq,queryParams:[params[0],{...params[1],enabled:false}]}),/QUERY_CONTRACT_MISMATCH/);
 const wire=await materializeReadiness(id,readiness.analysis_id,desired);
 assert.equal((wire.headerData as any[]).find(h=>h.key==='Authorization').value,'Basic Zml4dHVyZQ==');
 const target={collection_id:'col',collection_uid:'1-col'};
 await assert.rejects(()=>previewRequest(id,{...target,collection_id:'other'},desired,adapter,readiness.analysis_id),/REFERENCE_TARGET_MISMATCH/);
 const preview=await previewRequest(id,target,desired,adapter,readiness.analysis_id);
 const plan=await readRequestPlan(preview.plan_id,id);assert.equal(JSON.stringify(plan).includes('Zml4dHVyZQ'),false);
 await assert.rejects(()=>applyRequest(plan,adapter,false),/APPROVAL_REQUIRED/);assert.equal(writes,0);
 vars=[{key:'ctbc_url',value:'https://wrong.example.test/'}];await assert.rejects(()=>applyRequest(plan,adapter,true),/COLLECTION_CHANGED/);assert.equal(writes,0);
 vars=[{key:'ctbc_url',value:'https://ctbc.example.test/'}];
 const applied=await applyRequest(plan,adapter,true);assert.equal(applied.status,'configuration_verified');assert.equal(applied.authentication_runtime_verified,false);assert.equal(writes,1);
 assert.equal((await verifyRequest(plan.id,id,adapter)).remote_writes,0);
 const next=await prepareCtbcReadiness(id,input,adapter);
 const built=await buildReadinessRequest(id,next.analysis_id,rq);
 assert.equal((await previewRequest(id,target,built,adapter,next.analysis_id)).operation,'update');
 vars.push({key:'existing-auth',value:'Basic Zml4dHVyZQ=='});
 const matching=await prepareCtbcReadiness(id,input,adapter);
 assert.equal(JSON.stringify(matching).includes('{{existing-auth}}'),true);
 // SECP-enabled downstream readiness pins the existing collection token request.
 const tokenUrl='https://token.example.test/secp/issueforap';
 await writeFile(resolve(root,GBP_WORKFLOW.yaml_source),yaml.replace('essoFlag: "N"','essoFlag: "Y"')+'    issueforap:\n      url: '+tokenUrl+'\n    basic:\n      authorization: Basic Zml4dHVyZQ==\n');
 await mkdir(dirname(resolve(root,CTBC_SOURCES.token)),{recursive:true});
 await writeFile(resolve(root,CTBC_SOURCES.token),'@Value("\${ctbc.secp.issueforap.url}") String issueForApUrl; void token(){restTemplate.exchange(issueForApUrl,HttpMethod.POST,req);root.path("payload").path("accessToken");}');
 let tokenRef={id:secpRequest.replace(/^1-/,''),request:{method:'POST',url:tokenUrl,header:[{key:'Authorization',value:'Basic Zml4dHVyZQ=='},{key:'X-Authorization-Security',value:'{{signature}}'}]},event:[{listen:'prerequest',script:{exec:['// fixture']}}]};
 let secpGenerated:Record<string,unknown>|undefined;let secpWrites=0;
 const secpAdapter:RequestAdapter={
  getCollectionRaw:async(uid)=>uid===secpCollection?{collection:{variable:[],item:[tokenRef]}}:{collection:{variable:[{key:'ctbc_url',value:'https://ctbc.example.test/'}],event:secpEvents,item:secpGenerated?[{id:'secp-generated',request:secpGenerated}]:[]}},
  getRequestRaw:async(_collection,requestId)=>requestId===tokenRef.id?tokenRef:{request:secpGenerated},
  write:async(_name,args)=>{secpWrites++;secpGenerated=Object.fromEntries(Object.entries(args).filter(([k])=>!['collectionId','requestId'].includes(k)));return {};}
 };
 await assert.rejects(()=>prepareCtbcReadiness(id,input,secpAdapter),/SECP_REFERENCE_COLLECTION_REQUIRED/);
 const secpReady=await prepareCtbcReadiness(id,{...input,secp_collection_uid:secpCollection},secpAdapter);
 const secpDesired=await buildReadinessRequest(id,secpReady.analysis_id,rq);
 assert.match(JSON.stringify(secpDesired.events),/SECP token missing/);
 assert.doesNotMatch(JSON.stringify(secpDesired.events),/boa-authentication-token|pm.sendRequest/);
 const secpPreview=await previewRequest(id,target,secpDesired,secpAdapter,secpReady.analysis_id);
 const secpPlan=await readRequestPlan(secpPreview.plan_id,id);const original=structuredClone(tokenRef);
 tokenRef={...tokenRef,event:[{listen:'prerequest',script:{exec:['// drift']}}]};
 await assert.rejects(()=>applyRequest(secpPlan,secpAdapter,true),/SECP_REFERENCE_CHANGED/);assert.equal(secpWrites,0);
 tokenRef=original;assert.equal((await applyRequest(secpPlan,secpAdapter,true)).status,'configuration_verified');assert.equal(secpWrites,1);
 assert.equal((await verifyRequest(secpPlan.id,id,secpAdapter)).remote_writes,0);
  await writeFile(resolve(root,transform),'[{"operation":"shift","spec":{"from":"different"}}]');
 await assert.rejects(()=>materializeReadiness(id,next.analysis_id,built),/SOURCE_CHANGED/);
 }finally{if(old===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=old;await rm(scratch,{recursive:true,force:true});}
});

const secpCollection='1-22222222-2222-4222-8222-222222222222';
const secpRequest='1-11111111-1111-4111-8111-111111111111';
const secpEvents=[{listen:'prerequest',script:{type:'text/javascript',exec:["if (!(pm.request.method === \"POST\" && [\"http://localhost:8091/BFF/example/options\", \"http://localhost:8091/BFF/example/test\"].includes(pm.request.url.toString()))) {","// TATA Collection-level Pre-request: call the existing issueforap with its own headers, body and scripts.","const ISSUEFORAP_REQUEST_ID = \"1-11111111-1111-4111-8111-111111111111\";","","// These are headers for the TATA business request, not for issueforap.","const now = new Date().toISOString();","pm.variables.set(\"project_datetime\", now);","pm.request.headers.upsert({ key: \"datetime\", value: now });","console.log(\"[TATA] datetime header (before token):\", pm.request.headers.get(\"datetime\"));","","// Clear possible stale token headers before refreshing.","pm.request.headers.remove(\"authorization-ap\");","pm.request.headers.remove(\"x-authorization-ap\");","","try {","    // Postman runs the referenced request as configured, including its JWT pre-request script,","    // original HTTP headers, JSON body and post-response script.","    const response = await pm.execution.runRequest(ISSUEFORAP_REQUEST_ID);","","    if (!response || response.code < 200 || response.code >= 300) {","        throw new Error(\"issueforap HTTP \" + (response?.code ?? \"no response\"));","    }","","    const accessToken = response.json()?.payload?.accessToken;","    if (typeof accessToken !== \"string\" || !accessToken.trim()) {","        throw new Error(\"issueforap did not return payload.accessToken\");","    }","","    // Local to this business request; issueforap also maintains the existing global variable.","    pm.variables.set(\"secpAccessToken\", accessToken);","    // Re-apply datetime after the nested runRequest completes, immediately before sending.","    pm.request.headers.remove(\"datetime\");","    pm.request.headers.upsert({ key: \"datetime\", value: now });","    pm.request.headers.upsert({ key: \"x-authorization-ap\", value: 'Bearer '+ accessToken });","    console.log(\"[TATA] datetime header (ready):\", pm.request.headers.get(\"datetime\"));","    console.log(\"[TATA] x-authorization-ap present:\", Boolean(pm.request.headers.get(\"x-authorization-ap\")));","} catch (error) {","    console.error(\"[TATA] datetime was generated:\", now);","    console.error(\"TATA issueforap failed:\", error.message);","    // Do not allow the original business request to run without a fresh token.","    pm.execution.skipRequest();","}","}"]}}];
test('reviewed SECP script, explicit token reference, source authentication and inheritance are verified without execution',async()=>{
 assert.equal(inheritedSecpScript(secpEvents),secpRequest);
 const modified=structuredClone(secpEvents);modified[0]!.script.exec.push('console.log(pm.variables.get("secpAccessToken"));');
 assert.throws(()=>inheritedSecpScript(modified),/SECP_COLLECTION_SCRIPT_UNREVIEWED/);
 const issueUrl='https://token.example.test/secp/issueforap';
 const fakeBasic='Basic Zml4dHVyZQ==';
 let ref={id:secpRequest.replace(/^1-/,''),request:{method:'POST',url:issueUrl,auth:{type:'noauth'},header:[{key:'Authorization',value:fakeBasic},{key:'X-Authorization-Security',value:'{{signature}}'}]},event:[{listen:'prerequest',script:{exec:['// synthetic token signature fixture']}}]};
 let tokenParentEvent:unknown[]=[];
 const adapter:RequestAdapter={
  getCollectionRaw:async()=>({collection:{variable:[],event:tokenParentEvent,item:[ref]}}),
  getRequestRaw:async()=>ref,
  write:async()=>{throw Error('read-only test');}
 };
 const pinned=await inspectSecpReference(adapter,secpCollection,secpRequest,issueUrl,fakeBasic);
 assert.equal(pinned.request_uid,secpRequest);assert.equal(JSON.stringify(pinned).includes(fakeBasic),false);
 await assert.rejects(()=>inspectSecpReference(adapter,secpCollection,secpRequest,issueUrl,'Basic b3RoZXI='),/REFERENCE_AUTH_MISMATCH/);
 await assert.rejects(()=>inspectSecpReference(adapter,secpCollection,secpRequest,'https://wrong.example.test',fakeBasic),/REFERENCE_ENDPOINT_MISMATCH/);
 tokenParentEvent=[{listen:'prerequest'}];await assert.rejects(()=>inspectSecpReference(adapter,secpCollection,secpRequest,issueUrl,fakeBasic),/REFERENCE_INHERITANCE_UNREVIEWED/);
 tokenParentEvent=[];
 ref={...ref,event:[{listen:'prerequest',script:{exec:['// changed']}}]};
 assert.notEqual((await inspectSecpReference(adapter,secpCollection,secpRequest,issueUrl,fakeBasic)).reference_hash,pinned.reference_hash);
});
