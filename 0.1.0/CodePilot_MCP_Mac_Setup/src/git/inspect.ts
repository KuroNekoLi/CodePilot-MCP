import {checkSource} from './workflow.js';
import {git,projectRoot,normalizeGitPath,checkDiff} from './workflow.js';
import {scrub} from '../memory/tasks.js';
export function commitRef(root:string,value='HEAD'){
 if(!value||value.length>300||value.startsWith('-')||/[\x00-\x20\x7f]/.test(value))throw new Error('GIT_REVISION_INVALID');
 try{return git(root,['rev-parse','--verify','--end-of-options',value+'^{commit}']).toString().trim();}catch{throw new Error('GIT_REVISION_NOT_FOUND');}
}
const format='%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B';
function metadata(parts:string[]){return {sha:parts[0]!,parents:parts[1]?.split(' ').filter(Boolean)??[],author:{name:parts[2],email:parts[3],date:parts[4]},committer:{name:parts[5],email:parts[6],date:parts[7]},message:scrub(parts[8]??'').replace(/\n+$/,'')};}
export async function gitLog(project:string|null,options:{ref?:string;path?:string;limit?:number;skip?:number}={},repositoryPath="."){
 const root=await projectRoot(project,repositoryPath),sha=commitRef(root,options.ref);const limit=options.limit??30,skip=options.skip??0;
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(skip)||skip<0||skip>1000000)throw new Error('GIT_PAGINATION_INVALID');
 const args=['log','-z','--format='+format,'--max-count='+String(limit+1),'--skip='+String(skip),sha,'--',...(options.path?[normalizeGitPath(options.path)]:[])];
 const parts=git(root,args).toString().split('\0');if(parts.at(-1)==='')parts.pop();const commits=[];for(let i=0;i<parts.length;i+=9)commits.push(metadata(parts.slice(i,i+9)));
 return {project_id:project,ref_sha:sha,commits:commits.slice(0,limit),has_more:commits.length>limit,next_skip:commits.length>limit?skip+limit:null};
}
export function changedFiles(raw:string){
 const fields=raw.split('\0');const result=[];
 for(let i=0;i<fields.length;){const status=fields[i++];if(!status)continue;const first=fields[i++]!;const renamed=/^[RC]/.test(status);result.push({status,change:({A:'added',M:'modified',D:'deleted',R:'renamed',C:'copied',T:'type_changed',U:'unmerged'} as Record<string,string>)[status[0]!]??'other',...(renamed?{old_path:first,path:fields[i++]!}:{path:first})});}
 return result;
}
export async function gitShow(project:string|null,options:{ref?:string;parent?:number;path?:string;offset?:number;max_chars?:number;include_diff?:boolean}={},repositoryPath="."){
 const root=await projectRoot(project,repositoryPath),sha=commitRef(root,options.ref);const meta=metadata(git(root,['show','-s','--format='+format,sha]).toString().split('\0'));
 const parent=options.parent??1;if(!Number.isInteger(parent)||parent<1||parent>Math.max(1,meta.parents.length))throw new Error('GIT_PARENT_INVALID');
 const base=meta.parents[parent-1]??null;const paths=options.path?[normalizeGitPath(options.path)]:[];
 const range=base?[base,sha]:[sha];
 const prefix=base?['diff']:['diff-tree','--root','--no-commit-id','-r'];
 const files=changedFiles(git(root,[...prefix,'--name-status','-z','--find-renames',...range,'--',...paths]).toString());
 const raw=options.include_diff===false?'':git(root,[...prefix,'--no-ext-diff','--no-textconv','--binary','--full-index','--find-renames','--unified=3',...range,'--',...paths]).toString();
 checkDiff(raw);
 const offset=options.offset??0,size=options.max_chars??60000;if(!Number.isInteger(offset)||offset<0||offset>raw.length||!Number.isInteger(size)||size<1||size>200000)throw new Error('GIT_PAGINATION_INVALID');
 return {project_id:project,...meta,parent_number:parent,base_sha:base,root_commit:base===null,files,diff:raw.slice(offset,offset+size),diff_total_chars:raw.length,diff_offset:offset,next_offset:offset+size<raw.length?offset+size:null,diff_complete:offset===0&&raw.length<=size,binary_patch_included:true};
}
export async function gitCompare(project:string|null,baseRef:string,ref:string,path?:string,offset=0,maxChars=60000,repositoryPath="."){
 const root=await projectRoot(project,repositoryPath),base=commitRef(root,baseRef),sha=commitRef(root,ref);const paths=path?[normalizeGitPath(path)]:[];
 const args=['--no-ext-diff','--no-textconv',base,sha,'--',...paths];
 const files=changedFiles(git(root,['diff','--name-status','-z','--find-renames',...args]).toString());
 const diff=git(root,['diff','--binary','--full-index','--find-renames',...args]).toString();checkDiff(diff);
 if(!Number.isInteger(offset)||offset<0||offset>diff.length||!Number.isInteger(maxChars)||maxChars<1||maxChars>200000)throw new Error('GIT_PAGINATION_INVALID');
 return {project_id:project,base_sha:base,commit_sha:sha,files,diff:diff.slice(offset,offset+maxChars),diff_total_chars:diff.length,next_offset:offset+maxChars<diff.length?offset+maxChars:null,diff_complete:offset===0&&diff.length<=maxChars};
}
export async function gitFile(project:string|null,ref:string,path:string,repositoryPath="."){
 const root=await projectRoot(project,repositoryPath),sha=commitRef(root,ref),file=normalizeGitPath(path);const content=git(root,['cat-file','blob',sha+':'+file]);if(content.includes(0))throw new Error('GIT_BINARY_FILE');checkSource(content.toString(),file);return {project_id:project,commit_sha:sha,path:file,content:content.toString()};
}
export async function gitOverview(project:string|null,action:'branches'|'tags'|'remotes'|'stash_list'|'reflog',repositoryPath="."){
 const root=await projectRoot(project,repositoryPath);
 const args={branches:['for-each-ref','--sort=-committerdate','--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)','refs/heads','refs/remotes'],tags:['for-each-ref','--sort=-creatordate','--format=%(refname:short)%00%(objectname)%00%(creatordate:iso-strict)','refs/tags'],remotes:['remote'],stash_list:['stash','list','--max-count=100','--format=%gd%x00%H%x00%aI%x00%s'],reflog:['reflog','--max-count=100','--format=%H%x00%gD%x00%gs']}[action];
 const rows=git(root,args).toString().trim().split('\n').filter(Boolean).map(line=>line.split('\0').map(v=>scrub(v)));
 return {project_id:project,action,columns:({branches:['ref','sha','current','upstream'],tags:['name','object_sha','date'],remotes:['name'],stash_list:['stash','sha','date','message'],reflog:['sha','selector','message']})[action],rows};
}
export async function gitBlame(project:string|null,path:string,ref='HEAD',start=1,end=200,repositoryPath="."){
 if(!Number.isInteger(start)||!Number.isInteger(end)||start<1||end<start||end-start>1000)throw new Error('GIT_LINE_RANGE_INVALID');
 const root=await projectRoot(project,repositoryPath),sha=commitRef(root,ref);const result=git(root,['blame','--line-porcelain','-L',`${start},${end}`,sha,'--',normalizeGitPath(path)]).toString();checkSource(result,normalizeGitPath(path));return {project_id:project,commit_sha:sha,path,start,end,porcelain:result};
}
