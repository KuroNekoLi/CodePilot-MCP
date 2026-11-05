import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolveProjectFilePath } from '../workspace/registry.js';
import { getProjectWorkflow } from './gbp.js';
export function extractHeaderBindings(xml:string,javaFiles:Array<{path:string;text:string}>) {
 javaFiles=javaFiles.map(f=>({...f,text:f.text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,part=>part.startsWith('//')||part.startsWith('/*')?part.replace(/[^\r\n]/g,' '):part)}));
 const cleanXml=xml.replace(/<!--[\s\S]*?-->/g,'');
 return [...cleanXml.matchAll(/header-inserter\s*=\s*["']([^"']+)["']/g)].map(match=>{
  const bean=match[1]!;
  const serviceOpen=cleanXml.lastIndexOf('<service ',match.index);
  const serviceId=serviceOpen>=0?cleanXml.slice(serviceOpen,match.index).match(/\bid\s*=\s*["']([^"']+)["']/)?.[1]:undefined;
  const sources=javaFiles.filter(f=>new RegExp('@(?:Component|Service|Named)\\s*\\(\\s*["\']'+bean.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'["\']\\s*\\)').test(f.text));
  for(const source of javaFiles){
   const implicit=[...source.text.matchAll(/@(?:Component|Service|Named)(?:\(\s*\))?\s+(?:(?:public|abstract|final)\s+)*class\s+(\w+)/g)];
   if(implicit.some(m=>{const name=m[1]!;return (/^[A-Z]{2}/.test(name)?name:name[0]!.toLowerCase()+name.slice(1))===bean;})&&!sources.includes(source))sources.push(source);
  }
  if(!sources.length){
   for(const factory of javaFiles){
    const methods=[...factory.text.matchAll(/@Bean\s*\(\s*(?:name\s*=\s*)?["']([^"']+)["']\s*\)[\s\S]{0,400}?\breturn\s+new\s+(\w+)\s*\(/g)];
    for(const method of methods)if(method[1]===bean){const className=method[2]!;sources.push(...javaFiles.filter(f=>new RegExp('class\\s+'+className+'\\b').test(f.text)));}
   }
  }
  if(sources.length!==1)return {service_id:serviceId??null,inserter:bean,status:'unresolved',reason:'EXACT_BEAN_SOURCE_REQUIRED'};
  const source=sources[0]!;
  const properties=[...source.text.matchAll(/@Value\s*\(\s*["']\$\{([^}:]+)(?::[^}]*)?\}["']\s*\)/g)].map(m=>m[1]!);
  const headers=[...source.text.matchAll(/\bheaders\.put\s*\(\s*["']([^"']+)["']/g)].map(m=>m[1]!);
  const fieldProperties=new Map([...source.text.matchAll(/@Value\s*\(\s*["']\$\{([^}:]+)(?::[^}]*)?\}["']\s*\)\s*(?:private|protected|public)?\s*\w+\s+(\w+)/g)].map(m=>[m[2]!,m[1]!]));
  const header_rules=[...source.text.matchAll(/\bheaders\.put\s*\(\s*["']([^"']+)["']\s*,\s*([^;]+)\);/g)].map(m=>({header:m[1],source:fieldProperties.has(m[2]!.trim())?'yaml_property':/accessToken/.test(m[2]!)?'token_provider':'source_expression',yaml_property:fieldProperties.get(m[2]!.trim())??null,requires_token_provider:/accessToken/.test(m[2]!),condition:/accessToken/.test(m[2]!)&&source.text.includes('essoFlag')?'ctbc.secp.essoFlag == Y':null}));
  return {service_id:serviceId??null,inserter:bean,status:'source_candidate',header_rules,properties:[...new Set(properties)],headers:[...new Set(headers)],token_provider:source.text.includes('SecpApAccessTokenProvider')?'SecpApAccessTokenProvider':null,conditional:/\bif\s*\(/.test(source.text),evidence:{path:source.path,sha256:createHash('sha256').update(source.text).digest('hex')},requires_review:'Verify the property field reaches the actual header value and check runtime branch; a property annotation alone does not prove an Authorization binding.'};
 });
}
export async function inspectHeaderBindings(projectId:string,xmlPath:string,javaPaths:string[]) {
 if(!(await getProjectWorkflow(projectId)).matched)throw new Error('GBP_IDENTITY_NOT_PROVEN');
 async function read(path:string){const p=await resolveProjectFilePath(projectId,path);const text=await readFile(p.realFile,'utf8');if(text.length>1000000)throw new Error('SOURCE_TOO_LARGE');return text;}
 const xml=await read(xmlPath);const sources=[];for(const path of javaPaths)sources.push({path,text:await read(path)});
 return {xml_path:xmlPath,bindings:extractHeaderBindings(xml,sources),runtime_verified:false};
}
