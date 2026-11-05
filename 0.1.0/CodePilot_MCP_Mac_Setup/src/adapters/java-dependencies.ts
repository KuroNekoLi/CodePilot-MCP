import { Client, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, realpath, stat, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { getApprovedProject } from '../workspace/registry.js';
import { getDataDirectory } from '../storage.js';
import { scrub } from '../memory/tasks.js';

const run = promisify(execFile);
const CFR_HASH = 'f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2';
export type JarBinding = { canonical_root: string; jar_roots: string[]; cfr_path?: string };
export type JarDescriptor = { class_name: string; jar_path: string; entry: string; jar_sha256?: string };
export type DependencySource = { class_name: string; path: string; text: string; sha256: string; provenance: { provider: 'jetbrains_fernflower' | 'cfr_0.152'; resolution: 'live_ide_classpath' | 'previous_ide_resolution'; jar_path: string; entry: string; jar_sha256: string; class_sha256: string; class_major_version: number; coordinates: string[]; coordinate_basis: 'pom_properties' | 'repository_layout' | 'unavailable'; line_basis: 'decompiled_source'; runtime_verified: false }; dispatch_candidates: string[] };
const inRoot = (root: string, path: string) => { const r = relative(root,path); return !isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`); };
export function validateClassName(name: string): void { if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(name) || name.length>500) throw new Error('JAVA_CLASS_NAME_INVALID'); }
export function normalizeArchiveItem(root: string, raw: string, className: string): JarDescriptor | null {
  const at=raw.indexOf('!/'); if(at<0)return null;
  const entry=raw.slice(at+2); if(entry!==className.replaceAll('.','/')+'.class')return null;
  let path=raw.slice(0,at).replace(/^jar:\/\//,'/').replace(/^jar:/,'').replace(/^file:\/\//,'');
  try{path=decodeURIComponent(path);}catch{throw new Error('JAVA_ARCHIVE_PATH_INVALID');}
  return {class_name:className,jar_path:resolve(root,path),entry};
}
export function chooseDependencyClass(root:string,rawItems:Array<{filePath:string}>,name:string):JarDescriptor {
 if(rawItems.length>=100)throw new Error('JAVA_DEPENDENCY_SEARCH_TRUNCATED');
 const candidates=rawItems.map(x=>normalizeArchiveItem(root,x.filePath,name)).filter((x):x is JarDescriptor=>!!x);
 const unique=[...new Map(candidates.map(x=>[x.jar_path+'!/'+x.entry,x])).values()];
 if(unique.length>1)throw new Error('JAVA_DEPENDENCY_VERSION_AMBIGUOUS');
 if(unique.length!==1)throw new Error('JAVA_DEPENDENCY_CLASS_NOT_RESOLVED');
 return unique[0]!;
}
export async function validateJarDescriptor(binding: JarBinding, descriptor: JarDescriptor): Promise<JarDescriptor> {
  validateClassName(descriptor.class_name);
  if(descriptor.entry!==descriptor.class_name.replaceAll('.','/')+'.class')throw new Error('JAVA_ARCHIVE_ENTRY_DENIED');
  const actual=await realpath(descriptor.jar_path); const allowed=await Promise.all(binding.jar_roots.map(p=>realpath(p)));
  if(!allowed.some(root=>inRoot(root,actual)) || !actual.endsWith('.jar'))throw new Error('JAVA_DEPENDENCY_SCOPE_DENIED');
  if((await stat(actual)).size>256*1024*1024)throw new Error('JAVA_ARCHIVE_TOO_LARGE');
  return {...descriptor,jar_path:actual};
}
function data(result: CallToolResult): unknown { if(result.isError)throw new Error('JETBRAINS_DEPENDENCY_READ_FAILED'); if(result.structuredContent)return result.structuredContent; const t=result.content.filter(i=>i.type==='text').map(i=>i.text).join('\n');try{return JSON.parse(t);}catch{return t;} }
function items(v:unknown): Array<{filePath:string}> { if(v&&typeof v==='object'&&'items' in v&&Array.isArray(v.items))return v.items.filter((x:unknown):x is {filePath:string}=>!!x&&typeof x==='object'&&'filePath' in x&&typeof x.filePath==='string');return []; }
export class JavaDependencyReader {
 private client: Client | undefined;
 private binding!: JarBinding;
 private root='';
 private constructor(private readonly projectId: string){}
 static async create(projectId:string):Promise<JavaDependencyReader>{
  const r=new JavaDependencyReader(projectId);const p=await getApprovedProject(projectId);r.root=p.canonical_root;
  try{r.binding=JSON.parse(await readFile(resolve(getDataDirectory(),'project-dependencies',`${projectId}.json`),'utf8')) as JarBinding;}catch{throw new Error('JAVA_DEPENDENCIES_NOT_CONFIGURED');}
  if(r.binding.canonical_root!==r.root || !Array.isArray(r.binding.jar_roots)||!r.binding.jar_roots.every(x=>typeof x==='string'&&isAbsolute(x)))throw new Error('JAVA_DEPENDENCY_BINDING_INVALID');
  const endpoint=process.env.CODEPILOT_JETBRAINS_URL;
  if(endpoint){const u=new URL(endpoint);if(u.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw new Error('JETBRAINS_ENDPOINT_NOT_LOCAL');
   const c=new Client({name:'codepilot-java-dependencies',version:'0.1.0'});try{await c.connect(new StreamableHTTPClientTransport(u),{timeout:10000});const tools=(await c.listTools()).tools;if(!['read_file','search_symbol'].every(name=>tools.some(t=>t.name===name && 'projectPath' in (t.inputSchema.properties??{}))))throw new Error('JETBRAINS_DEPENDENCY_CAPABILITY_UNAVAILABLE');r.client=c;}catch{await c.close().catch(()=>{});}
  }
  return r;
 }
 private cacheFile(name:string){return resolve(getDataDirectory(),'dependency-resolution',this.projectId,`${name}.json`);}
 private async refresh(){const p=await getApprovedProject(this.projectId);if(p.canonical_root!==this.root)throw new Error('PROJECT_ROOT_MISMATCH');}
 async resolveClass(name:string):Promise<{descriptor:JarDescriptor;resolution:DependencySource['provenance']['resolution']}>{
  validateClassName(name);await this.refresh();
  if(this.client){const result=await this.client.callTool({name:'search_symbol',arguments:{q:name.split('.').at(-1),include_external:true,limit:100,projectPath:this.root}},{timeout:30000});
   return {descriptor:await validateJarDescriptor(this.binding,chooseDependencyClass(this.root,items(data(result)),name)),resolution:'live_ide_classpath'};
  }
  let saved:JarDescriptor;try{saved=JSON.parse(await readFile(this.cacheFile(name),'utf8')) as JarDescriptor;}catch{throw new Error('JAVA_DEPENDENCY_IDE_UNAVAILABLE_NO_RESOLUTION');}
  const descriptor=await validateJarDescriptor(this.binding,saved);
  if(createHash('sha256').update(await readFile(descriptor.jar_path)).digest('hex')!==saved.jar_sha256)throw new Error('JAVA_DEPENDENCY_CACHED_ARTIFACT_CHANGED');
  return {descriptor,resolution:'previous_ide_resolution'};
 }
 async inspect(name:string):Promise<DependencySource>{
  const {descriptor:d,resolution}=await this.resolveClass(name);const jarHash=createHash('sha256').update(await readFile(d.jar_path)).digest('hex');
  const helper=fileURLToPath(new URL('../../scripts/jar-metadata.py',import.meta.url));
  const meta=JSON.parse((await run('python3',[helper,d.jar_path,d.entry],{maxBuffer:4*1024*1024,timeout:15000})).stdout) as {class_sha256:string;major:number;coordinates:string[];bytes_b64:string};
  let text='';let provider:DependencySource['provenance']['provider']='jetbrains_fernflower';
  if(this.client){try{const result=await this.client.callTool({name:'read_file',arguments:{file_path:`${d.jar_path}!/${d.entry}`,offset:1,limit:5000,projectPath:this.root}},{timeout:45000});const raw=data(result);if(typeof raw==='string')text=raw.split('\n').map(l=>l.replace(/^L\d+: ?/,'')).join('\n');}catch{text='';}}
  if(!text || /truncated/i.test(text) || !/\b(?:class|interface|enum|record)\s/.test(text)){
   provider='cfr_0.152';if(!this.binding.cfr_path)throw new Error('JAVA_DECOMPILER_NOT_CONFIGURED');
   const tool=await realpath(this.binding.cfr_path);if(createHash('sha256').update(await readFile(tool)).digest('hex')!==CFR_HASH)throw new Error('JAVA_DECOMPILER_INTEGRITY_FAILED');
   const temp=await mkdtemp(resolve(tmpdir(),'codepilot-class-'));
   try{const classPath=resolve(temp,basename(d.entry));await writeFile(classPath,Buffer.from(meta.bytes_b64,'base64'));text=(await run('java',['-Xmx512m','-jar',tool,classPath,'--silent','true','--extraclasspath',d.jar_path],{timeout:45000,maxBuffer:2*1024*1024})).stdout;}finally{await rm(temp,{recursive:true,force:true});}
  }
  if(!/\b(?:class|interface|enum|record)\s/.test(text))throw new Error('JAVA_DECOMPILATION_FAILED');
  const declaredPackage=text.match(/\bpackage\s+([\w.]+)\s*;/)?.[1];if(declaredPackage!==name.split('.').slice(0,-1).join('.'))throw new Error('JAVA_DECOMPILER_CLASS_MISMATCH');
  if(createHash('sha256').update(await readFile(d.jar_path)).digest('hex')!==jarHash)throw new Error('JAVA_DEPENDENCY_CHANGED_DURING_READ');
  const cache=this.cacheFile(name);await mkdir(resolve(cache,'..'),{recursive:true,mode:0o700});await writeFile(cache,JSON.stringify({...d,jar_sha256:jarHash}),{mode:0o600});
  let dispatch:string[]=[];
  if(this.client && /getCanonicalName\s*\(/.test(text) && /ClassUtils\.getClass/.test(text)){
   const candidates=items(data(await this.client.callTool({name:'search_symbol',arguments:{q:name.split('.').at(-1),include_external:true,limit:100,projectPath:this.root}},{timeout:30000})));
   for(const item of candidates){const entry=item.filePath.split('!/')[1];const fqn=entry?.replace(/\.class$/,'').replaceAll('/','.');if(fqn && fqn.startsWith(name) && fqn!==name && !fqn.endsWith('Intf'))dispatch.push(fqn);}
  }
  if(!this.client && /getCanonicalName\s*\(/.test(text) && /ClassUtils\.getClass/.test(text)){for(const file of await readdir(resolve(getDataDirectory(),'dependency-resolution',this.projectId))){const fqn=file.replace(/\.json$/,'');if(file.endsWith('.json')&&fqn.startsWith(name)&&fqn!==name&&!fqn.endsWith('Intf'))dispatch.push(fqn);}}
  let coordinates=meta.coordinates;let coordinateBasis:DependencySource['provenance']['coordinate_basis']=coordinates.length?'pom_properties':'unavailable';
  if(!coordinates.length){for(const root of this.binding.jar_roots){const parts=relative(await realpath(root),d.jar_path).split(sep);if(parts.length>=4){const artifact=parts.at(-3)!,version=parts.at(-2)!;if(parts.at(-1)!.startsWith(`${artifact}-${version}`)){coordinates=[`${parts.slice(0,-3).join('.')}:${artifact}:${version}`];coordinateBasis='repository_layout';break;}}}}
  return {class_name:name,path:`jar:${jarHash}!/${d.entry.replace(/\.class$/,'.java')}`,text:scrub(text),sha256:createHash('sha256').update(text).digest('hex'),provenance:{provider,resolution,jar_path:d.jar_path,entry:d.entry,jar_sha256:jarHash,class_sha256:meta.class_sha256,class_major_version:meta.major,coordinates,coordinate_basis:coordinateBasis,line_basis:'decompiled_source',runtime_verified:false},dispatch_candidates:[...new Set(dispatch)]};
 }
 async close(){await this.client?.close();}
}

export function javaClassContext(text:string):Map<string,string>{
 const imports=new Map<string,string>();for(const m of text.matchAll(/\bimport\s+(?!static\s)([\w.$]+)\s*;/g))imports.set(m[1]!.split('.').at(-1)!,m[1]!);return imports;
}
