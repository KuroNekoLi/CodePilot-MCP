import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Ajv from 'ajv';
export const here=path.dirname(new URL(import.meta.url).pathname);
export const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
export const readJson=p=>JSON.parse(fs.readFileSync(p,'utf8'));
export const complete=s=>s==='STATIC_RESEARCHED'||s==='VERIFIED';
export function safeFile(root,rel){
 if(typeof rel!=='string'||!rel||rel.includes('\\')||path.isAbsolute(rel)||rel.split('/').includes('..'))throw Error('UNSAFE_PATH '+rel);
 const abs=path.resolve(root,rel),real=fs.realpathSync(abs);
 if(real!==abs||!abs.startsWith(root+path.sep)||!fs.statSync(abs).isFile())throw Error('UNSAFE_FILE '+rel);
 return abs;
}
export function walk(root,sub){
 const dir=path.join(root,sub);if(!fs.existsSync(dir))return [];
 return fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).flatMap(d=>{const rel=path.posix.join(sub,d.name);if(d.isSymbolicLink()||d.name.startsWith('.'))return [];return d.isDirectory()?walk(root,rel):d.isFile()?[rel]:[]});
}
export function graphCheck(g){
 const ids=new Set(g.nodes.map(x=>x.id));if(ids.size!==g.nodes.length)throw Error('DUPLICATE_NODE');
 const edges=new Set(),map=new Map([...ids].map(x=>[x,[]]));
 for(const e of g.edges){const key=e.from+'>'+e.to+'>'+e.kind;if(!ids.has(e.from)||!ids.has(e.to)||edges.has(key)||e.from===e.to)throw Error('BAD_EDGE '+key);edges.add(key);map.get(e.from).push(e.to)}
 const gray=new Set(),done=new Set();function dfs(id){if(gray.has(id))throw Error('GRAPH_CYCLE '+id);if(done.has(id))return;gray.add(id);for(const n of map.get(id))dfs(n);gray.delete(id);done.add(id)}for(const id of ids)dfs(id);return true;
}
export function makeModel(root,mode='full'){
 const curriculum=readJson(safeFile(root,'curriculum.json')),progress=readJson(safeFile(root,'progress.json')),ed=readJson(path.join(here,'editorial.json'));
 if(curriculum.baseline!==progress.baseline)throw Error('BASELINE_MISMATCH');
 if(curriculum.units.length!==36||Object.keys(progress.units).length!==36||curriculum.units.reduce((n,u)=>n+u.chapters.length,0)!==295)throw Error('CURRICULUM_MISMATCH');
 const selected=mode==='prototype'?['NIA_01','NIA_04','NIA_20','NIA_24']:curriculum.units.map(u=>u.id);
 const allIds=new Set(curriculum.units.map(u=>u.id));const snapshots=new Map();
 function file(rel){const abs=safeFile(root,rel),hash=sha(fs.readFileSync(abs));if(snapshots.has(rel)&&snapshots.get(rel)!==hash)throw Error('SOURCE_CHANGED '+rel);snapshots.set(rel,hash);return {path:rel,sha256:hash}}
 file('curriculum.json');file('progress.json');
 for(const f of ['NIA_00_RESEARCH_STANDARD.md','NIA_00_KNOWLEDGE_INDEX.md','NIA_00_CURRICULUM.md'])file(f);
 const units=curriculum.units.filter(u=>selected.includes(u.id)).map(u=>{
  const p=progress.units[u.id];if(!p)throw Error('MISSING_PROGRESS '+u.id);
  const researched=complete(p.status);const src=researched?p.research:p.plan;
  if(!src)throw Error('MISSING_SOURCE '+u.id);
  const source={...file(src),kind:researched?'research':'plan'};
  const raw=fs.readFileSync(safeFile(root,src),'utf8');
  const sections=raw.split(/\r?\n/).flatMap((l,i)=>{const m=l.match(/^## (\d+)\.\s+(.+)$/);return m?[{number:+m[1],title:m[2],line:i+1}]:[]});
  if(researched&&(sections.length!==12||sections.some((x,i)=>x.number!==i+1)))throw Error('RESEARCH_SECTION_MISMATCH '+u.id);
  const topics=u.chapters.map((t,i)=>({id:u.id+'.'+String(i+1).padStart(2,'0'),title:t}));
  const evidence=researched?[...new Set([p.evidence,p.validation,p.test_results,p.system_results,p.screenshots,p.batch_acceptance, 'evidence/'+u.id+'_SOURCE_INDEX.md','evidence/'+u.id+'_VALIDATION.md'].filter(x=>typeof x==='string'&&fs.existsSync(path.join(root,x))))].map(file):[];
  const diagrams=researched?walk(root,'diagrams').filter(f=>path.basename(f).startsWith(u.id+'_')&&f.endsWith('.mmd')).map(file):[];
  const explorer=researched&&p.interactive?file(p.interactive):null;
  const prerequisites=(ed.prerequisites[u.id.slice(-2)]||[]).map(i=>'NIA_'+String(i).padStart(2,'0'));
  if(prerequisites.some(k=>!allIds.has(k)||k>=u.id))throw Error('INVALID_PREREQUISITE '+u.id);
  const study=researched?(ed.studies[u.id]||null):null;
  if(study?.quiz.some(q=>q.answer>=q.options.length||!sections.some(s=>s.number===q.sourceSection)))throw Error('QUIZ_INVALID '+u.id);
  const verification=Object.fromEntries(Object.entries(p).filter(([k,v])=>typeof v==='string'&&/^(static_research|gradle_build|unit_tests|device_tests|runtime_trace|verification_scope|system_probe|packaged_replay)$/.test(k)));
  return {id:u.id,batch:u.batch,title:u.english,subtitle:u.chinese,researchStatus:p.status,mastery:p.mastery||'NOT_ASSESSED',topics,outcome:u.outcome,source,sections,evidence,diagrams,explorer,prerequisites,study,verification};
 });
 const graph={nodes:[],edges:[]};
 for(const u of units){graph.nodes.push({id:u.id,title:u.title,kind:'unit',unit:u.id,batch:u.batch});for(const t of u.topics){graph.nodes.push({id:t.id,title:t.title,kind:'topic',unit:u.id,batch:u.batch});graph.edges.push({from:u.id,to:t.id,kind:'contains',provenance:'curriculum.json topic membership'})}
 for(const k of u.prerequisites)if(selected.includes(k))graph.edges.push({from:k,to:u.id,kind:'prerequisite',provenance:'editorial study-order suggestion; not runtime dependency'});}
 graphCheck(graph);
 const metrics={units:units.length,topics:units.reduce((n,u)=>n+u.topics.length,0),researched:units.filter(u=>complete(u.researchStatus)).length,verified:units.filter(u=>u.researchStatus==='VERIFIED').length,pending:units.filter(u=>!complete(u.researchStatus)).length,explorers:units.filter(u=>u.explorer).length,studies:units.filter(u=>u.study).length,quizzes:units.reduce((n,u)=>n+(u.study?.quiz.length||0),0),diagrams:units.reduce((n,u)=>n+u.diagrams.length,0),nodes:graph.nodes.length,edges:graph.edges.length};
 const model={schemaVersion:'1.0.0',bookId:'nia-interactive-textbook',baseline:progress.baseline,mode,units,graph,metrics};
 const validate=new Ajv({allErrors:true,strict:false}).compile(readJson(path.join(here,'content.schema.json')));
 if(!validate(model))throw Error('SCHEMA '+JSON.stringify(validate.errors));return {model,snapshots,editorial:ed,file};
}
export function checkSnapshots(root,map){for(const [rel,hash] of map)if(sha(fs.readFileSync(safeFile(root,rel)))!==hash)throw Error('SOURCE_CHANGED '+rel)}
