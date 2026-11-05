import {posix} from 'node:path';
import {getProjectWorkflow} from '../workflows/gbp.js';
import {extractHeaderBindings} from '../workflows/header-inserters.js';
import {SourceReader,safeRoute} from './source.js';
import type {SourceSnapshot} from './store.js';
import type {Section} from './model.js';
const bff='BFF/gbp2-extn-parent/';
const api=bff+'gbp2-extn-mw-api/src/main/resources';
const gsp=bff+'gbp2-extn-mw-host/src/main/java/com/tcs/bancs/middleware/banking/extn/host/header/gsp/';
const ctbc=bff+'gbp2-extn-ctbc-mw/src/main/java/com/tcs/bancs/middleware/banking/extn/ctbc/header/';
const cleanXml=(s:string)=>s.replace(/<!--[\s\S]*?-->/g,'');
const attrs=(s:string)=>Object.fromEntries([...s.matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map(m=>[m[1]!,m[2]!]));
const safeName=(s:string)=>/^[\w.$-]{1,200}$/.test(s);

/** Project-specific discovery conventions; every candidate is checked against source. */
export async function enrichGbp(reader:SourceReader,snapshot:SourceSnapshot,sections:Section[]=['bff','authentication','transform']) {
 const workflow=await getProjectWorkflow(reader.projectId);if(!workflow.matched)return;
 if(sections.includes('authentication')){const yaml=await reader.optional('BFF/gbp2-extn-parent/gbp2-extn-mw-boot/src/main/resources/application.yml','authentication');if(yaml===null)reader.uncertain('AUTHENTICATION_CONFIG_MISSING');}
 if(sections.includes('bff'))await reader.optional('BFF/gbp2-extn-parent/gbp2-extn-mw-boot/src/main/resources/config/service_config.xml','bff');
 const app=snapshot.source_path.match(/^(.*\/app)\/modules\//)?.[1];
 for(const endpoint of snapshot.endpoints){
  const route=endpoint.route_template?.match(/^\/twct-api\/([\w-]+)\/([\w-]+)-(\d{4})$/);if(!route)continue;
  const code=route[3]!,domain=route[1]!,path=api+`/config/twct_api/${domain}/${code}/service_bpm_${domain}_twct_${code}.xml`;
  // Directory manifests notice absent/new candidates, not just known file changes.
  await reader.directory(posix.dirname(path));
  const xml=await reader.optional(path,'bff');if(xml===null){reader.uncertain('BFF_SOURCE_NOT_FOUND');continue;}
  const text=cleanXml(xml),namespace=`service-bpm-${domain}-twct-${code}`;
  if(!new RegExp('namespace=["\']'+namespace+'["\']').test(text)){reader.uncertain('BFF_NAMESPACE_MISMATCH');continue;}
  const routeId=reader.addNode('bff',namespace,'bff',path);
  const apiId=reader.addNode('api',endpoint.method+' '+(endpoint.base_variable?'{{'+endpoint.base_variable+'}}':'')+endpoint.route_template,'source');
  reader.edge(apiId,routeId,'routes_to','bff');reader.uncertain('DATABASE_ROUTE_NOT_VERIFIED');
  for(const match of text.matchAll(/<service\b([^>]*)>([\s\S]*?)<\/service>/g)){
   const a=attrs(match[1]!),body=match[2]!,id=a.id;if(!id||!safeName(id))continue;
   const rest=body.match(/<rest-service\b([^>]*)>/),method=attrs(body.match(/<method\b([^>]*)/)?.[1]??'').type?.toUpperCase()??'UNKNOWN';
   const rawUrl=rest?attrs(rest[1]!).url:undefined;const safe=rawUrl?safeRoute(rawUrl):null;
   const url=safe?.route_template?(safe.base_variable?'{{'+safe.base_variable+'}}':'')+safe.route_template:'<unresolved>';
   const downstream=reader.addNode('downstream',id+' '+method+' '+url,'bff',path);reader.edge(routeId,downstream,'calls','bff');
   if(sections.includes('authentication')&&a['header-inserter']&&safeName(a['header-inserter'])){
    const bean=a['header-inserter'],className=bean[0]!.toUpperCase()+bean.slice(1),sources:Array<{path:string;text:string}>=[];
    for(const dir of [gsp,ctbc]){
     const names=await reader.directory(dir);
     for(const name of names.filter(n=>n===className+'.java'||/^HeaderConfig.*\.java$/.test(n))){const javaPath=dir+name;const java=await reader.read(javaPath,'authentication');sources.push({path:javaPath,text:java});}
    }
    const provider=bff+'gbp2-extn-core/src/main/java/com/tcs/bancs/middleware/banking/extn/core/header/SecpApAccessTokenProvider.java';
    if(sources.some(s=>s.text.includes('SecpApAccessTokenProvider'))){const providerText=await reader.optional(provider,'authentication');if(providerText!==null)sources.push({path:provider,text:providerText});}
    const bindings=extractHeaderBindings(match[0],sources);
    for(const binding of bindings){
     const authId=reader.addNode('authentication',bean,'authentication');reader.edge(downstream,authId,'authenticates','authentication');
     if(binding.status==='unresolved'){reader.uncertain('AUTHENTICATION_SOURCE_UNRESOLVED');continue;}
     for(const source of sources){const sourceId=reader.addNode('authentication',posix.basename(source.path),'authentication',source.path);reader.edge(authId,sourceId,'depends_on','authentication');}
     for(const property of binding.properties??[])if(safeName(property)){const p=reader.addNode('configuration',property,'authentication');reader.edge(authId,p,'depends_on','authentication');}
    }
   }
   if(sections.includes('transform'))for(const t of body.matchAll(/<(request-transform|response-transform)\b([^>]*)/g)){
    const resource=attrs(t[2]!).value;if(!resource||!/^\/config\/[\w./-]+\.json$/.test(resource))continue;
    const transformPath=api+resource;await reader.directory(posix.dirname(transformPath));
    if(await reader.optional(transformPath,'transform')!==null){const transformId=reader.addNode('transform',t[1]!,'transform',transformPath);reader.edge(downstream,transformId,'transforms','transform');}else reader.uncertain('TRANSFORM_SOURCE_NOT_FOUND');
   }
  }
 }
 if(app&&sections.includes('authentication')){
  for(const relative of ['modules/shared/interceptors/index.ts','modules/shared/interceptors/CTBC-interceptor.ts','modules/bcuf/interceptor/rq-header-setter.interceptor.ts','modules/bcuf/bcuf.module.ts','modules/bcuf/LoginScreen/LoginScreen.component.ts','modules/bcuf/service/CustomPropertyService.ts','modules/bcuf/service/authentication.service.ts','modules/shared/globalConfig.ts']){
   const path=app+'/'+relative;await reader.directory(posix.dirname(path));
   const source=await reader.optional(path,'authentication');
   if(source!==null){const id=reader.addNode('authentication',relative,'authentication',path);for(const apiNode of reader.knowledge.nodes.filter(n=>n.kind==='api'))reader.edge(apiNode.id,id,'authenticates','authentication');
    if(relative.endsWith('CustomPropertyService.ts')){const runtime=source.match(/customPropertyUrl\s*=\s*['"]([^'"]+)['"]/)?.[1];if(runtime&&/^\/assets\/[\w./-]+\.json$/.test(runtime)){const runtimePath=posix.normalize(app+'/../'+runtime.slice(1));await reader.directory(posix.dirname(runtimePath));if(await reader.optional(runtimePath,'authentication')!==null){const configId=reader.addNode('configuration','caller runtime configuration','authentication',runtimePath);reader.edge(id,configId,'depends_on','authentication');}else reader.uncertain('CALLER_RUNTIME_CONFIG_MISSING');}}
   }else reader.uncertain('CALLER_AUTHENTICATION_SOURCE_INCOMPLETE');
  }
 }
}
