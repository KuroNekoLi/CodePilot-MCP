/** Empty container creation cannot smuggle requests, scripts, auth or credentials past GBP readiness. */
export function isEmptyCollectionCreation(tool:string,args:Record<string,unknown>):boolean {
 if(tool!=='createCollection'||Object.keys(args).some(k=>!['workspace','collection'].includes(k))||typeof args.workspace!=='string'||!args.workspace)return false;
 const c=args.collection as Record<string,unknown>|undefined;if(!c||typeof c!=='object'||Object.keys(c).some(k=>!['info','item','variable'].includes(k))||!Array.isArray(c.item)||c.item.length)return false;
 const info=c.info as Record<string,unknown>|undefined;if(!info||Object.keys(info).some(k=>!['name','schema','description'].includes(k))||typeof info.name!=='string'||!info.name||!['https://schema.postman.com/json/collection/v2.1.0/collection.json','https://schema.getpostman.com/json/collection/v2.1.0/collection.json'].includes(String(info.schema)))return false;
 const variables=c.variable??[];if(!Array.isArray(variables)||variables.length>1)return false;
 return variables.every(v=>{if(!v||typeof v!=='object'||Object.keys(v).some(k=>!['key','value','type'].includes(k))||v.key!=='middlewareBaseUrl'||typeof v.value!=='string')return false;try{const u=new URL(v.value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{return false;}});
}
