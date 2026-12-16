// Shadow decision only. CI and release gates remain authoritative.
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {appendFileSync,writeFileSync} from 'node:fs';
const prefix='0.1.0/CodePilot_MCP_Mac_Setup/';
export const domains=Object.freeze(['basic','runtime','coordinator','publisher','memory','memory-image','memory-history','agent-intelligence','code-intelligence','media']);
const hints={docs:['basic'],'mcp-runtime':['runtime'],runtime:['runtime'],coordinator:['coordinator'],publisher:['publisher'],memory:['memory'],'memory-image':['memory-image'],'memory-history':['memory-history'],'agent-intelligence':['agent-intelligence'],'code-intelligence':['code-intelligence'],media:['media'],full:domains};
function classify(path){
 if(path==='README.md')return ['basic'];
 if(['docs/agent/memory-v2/21_GITNEXUS_LIFECYCLE_V1.md','docs/agent/memory-v2/22_GITNEXUS_LIFECYCLE_V1_1.md'].includes(path))return ['runtime','code-intelligence'];
 if(!path.startsWith(prefix))return null;
 const p=path.slice(prefix.length);
 if(/^src\/agent-intelligence\//.test(p))return ['runtime','agent-intelligence'];
 if(['scripts/gitnexus-local.mjs','scripts/gitnexus-local.test.mjs'].includes(p))return ['runtime','code-intelligence'];
 if(/^src\/memory\/shared\//.test(p))return ['runtime','memory','memory-image'];
 if(/^scripts\/memory-history-[\w.-]+\.mjs$/.test(p))return ['runtime','memory-history'];
 if(/^src\/(coordinator|publisher|workflows)\//.test(p))return ['runtime','coordinator','publisher','media'];
 return null;
}
export function plan({paths=[],trailerScopes=[],complete=false,forceFull=false}={}){
 const selected=new Set(['basic']), reasons=[];
 function add(items,reason){for(const d of items)selected.add(d);reasons.push({reason,domains:items});}
 if(!complete||forceFull||!Array.isArray(paths)||!paths.length)add(domains,forceFull?'explicit_full':'incomplete_or_empty_diff');
 else for(const p of paths){
  const matched=typeof p==='string'&&p.length&&!p.includes('\\')&&!p.startsWith('/')&&!p.split('/').some(s=>s==='..'||s==='.')?classify(p):null;
  add(matched??domains,matched?'path:'+p:'unknown_path:'+String(p));
 }
 for(const scope of trailerScopes){const key=String(scope).trim().toLowerCase();add(Object.hasOwn(hints,key)?hints[key]:domains,'advisory_hint:'+key);}
 if(selected.has('memory-image'))selected.add('memory');
 if(['agent-intelligence','code-intelligence','memory','memory-history'].some(d=>selected.has(d)))selected.add('runtime');
 return {schema:1,mode:'advisory-only',required:domains.filter(d=>selected.has(d)),reasons,releaseAuthority:false,skipExistingChecks:false};
}
const git=(cwd,args)=>execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']});
export function fromGit({cwd=process.cwd(),base,head,forceFull=false}={}){
 if(!/^[a-f0-9]{40}$/.test(base??'')||!/^[a-f0-9]{40}$/.test(head??''))return plan({forceFull:true});
 try{
  git(cwd,['merge-base','--is-ancestor',base,head]);
  const paths=git(cwd,['diff','--name-only','--no-renames','-z',base,head,'--']).split('\0').filter(Boolean);
  const commits=git(cwd,['rev-list',base+'..'+head]).split(/\r?\n/).filter(Boolean);
  const scopes=[];
  for(const commit of commits){
   const keyed=git(cwd,['show','-s','--format=%(trailers:only,unfold)',commit]);
   for(const line of keyed.split(/\r?\n/)){
    const match=line.match(/^CI-Scope:\s*(.*)$/i);if(match)scopes.push(...match[1].split(',').map(x=>x.trim()).filter(Boolean));
    const level=line.match(/^CI-Level:\s*(.*)$/i);if(level&&/^(full|release|integration)$/i.test(level[1].trim()))scopes.push('full');
   }
  }
  return {...plan({paths,trailerScopes:scopes,complete:true,forceFull}),base,head};
 }catch{return plan({forceFull:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [base,head]=process.argv.slice(2);
 const result=fromGit({base,head,forceFull:!['push','pull_request'].includes(process.env.GITHUB_EVENT_NAME??'push')});
 const json=JSON.stringify(result,null,2)+'\n';
 console.log(json);
 if(process.env.CI_IMPACT_RECEIPT)writeFileSync(process.env.CI_IMPACT_RECEIPT,json);
 if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,'### V4 shadow impact plan (no checks skipped)\n- Recommended: '+result.required.join(', ')+'\n');
}
