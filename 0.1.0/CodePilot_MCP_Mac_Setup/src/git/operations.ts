import {createHash,randomUUID} from 'node:crypto';
import {mkdir,open,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {git,projectRoot,currentHead,currentIndexHash,normalizeGitPath,gitProposalTarget,gitProposalRoot,requireGitWriteAccess,isBareRepository,type GitProposalTarget} from './workflow.js';
import {commitRef} from './inspect.js';
import {getDataDirectory} from '../storage.js';
import {centralTrust,currentTrustSignal} from '../trust/manager.js';
import {runOwnedProcess} from '../trust/process.js';
export type GitOperation='unstage'|'branch_create'|'branch_switch'|'branch_delete'|'tag_create'|'tag_delete'|'stash_push'|'stash_apply'|'stash_drop'|'fetch'|'pull_ff'|'push';
export type GitOperationInput={operation:GitOperation;name?:string|undefined;ref?:string|undefined;remote?:string|undefined;paths?:string[]|undefined;message?:string|undefined};
type Plan=GitProposalTarget & {id:string;created:number;state:'pending'|'executing'|'applied'|'failed';input:GitOperationInput;args:string[];baseline:string;summary:Record<string,unknown>;target_sha?:string;remote_url_hash?:string;remote_sha?:string;failure_code?:string};
const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
export const nativeGitModeEnabled=()=>process.env.CODEPILOT_GIT_NATIVE_MODE==='enabled';
export async function executeNativeGit(repositoryPath:string,args:string[]){
 if(!nativeGitModeEnabled())throw new Error('GIT_NATIVE_MODE_DISABLED');
 if(!Array.isArray(args)||args.length<1||args.length>100||args.some(arg=>typeof arg!=='string'||arg.length>4096||arg.includes('\0'))||args.reduce((total,arg)=>total+Buffer.byteLength(arg,'utf8'),0)>65536)throw new Error('GIT_NATIVE_ARGUMENTS_INVALID');
 if(!/^[a-z][a-z0-9-]*$/i.test(args[0]!))throw new Error('GIT_NATIVE_SUBCOMMAND_REQUIRED');
 const root=await projectRoot(null,repositoryPath);
 const env={...process.env} as Record<string,string>;
 for(const key of Object.keys(env))if(key.startsWith('GIT_'))delete env[key];
 env.GIT_TERMINAL_PROMPT='0';env.GIT_PAGER='cat';env.GCM_INTERACTIVE='Never';
 const result=await runOwnedProcess('git',args,{cwd:root,timeout:120_000,maxBytes:2*1024*1024,env,...(currentTrustSignal()?{signal:currentTrustSignal()!}:{})});
 centralTrust.requireGlobalFullTrust();
 return {command:args[0],exit_code:result.exit_code,stdout:result.stdout,stderr:result.stderr};
}
function file(id:string){if(!/^gitop_[a-f0-9]{32}$/.test(id))throw new Error('GIT_PROPOSAL_INVALID');return resolve(getDataDirectory(),'git-operations',id+'.json');}
async function save(plan:Plan){const f=file(plan.id);await mkdir(dirname(f),{recursive:true,mode:0o700});const t=f+'.'+randomUUID()+'.tmp';await writeFile(t,JSON.stringify(plan),{mode:0o600,flag:'wx'});await rename(t,f);}
function optionalGit(root:string,args:string[]){try{return git(root,args).toString();}catch{return '';}}
function snapshot(root:string) {
 const refs = [currentHead(root), optionalGit(root, ['symbolic-ref', '-q', 'HEAD']), optionalGit(root, ['show-ref', '--head'])];
 if (isBareRepository(root)) return digest(refs.join('\0'));
 return digest([
  refs[0], currentIndexHash(root), refs[1],
  git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).toString(),
  git(root, ['diff', '--binary', '--no-ext-diff', '--no-textconv']).toString(),
  refs[2],
 ].join('\0'));
}
function branch(root:string,name:string|undefined){if(!name||name.startsWith('-')||name.length>200)throw new Error('GIT_BRANCH_NAME_REQUIRED');try{git(root,['check-ref-format','refs/heads/'+name]);}catch{throw new Error('GIT_BRANCH_NAME_INVALID');}return name;}
function safeMessage(message:string|undefined){if(message&&(/[\x00-\x1f\x7f]/.test(message)||message.length>500))throw new Error('GIT_MESSAGE_INVALID');return message??'CodePilot stash';}
function cleanWorktree(root:string){if(git(root,['status','--porcelain=v1','-z','--untracked-files=all']).length)throw new Error('GIT_CLEAN_WORKTREE_REQUIRED');}
function remote(root:string,name:string|undefined){const names=git(root,['remote']).toString().trim().split('\n');if(!name||name.startsWith('-')||!names.includes(name))throw new Error('GIT_REMOTE_REQUIRED');return name;}
function remoteHash(root:string,name:string){const urls=[git(root,['remote','get-url','--all',name]).toString(),git(root,['remote','get-url','--push','--all',name]).toString()];for(const url of urls.join('\n').split('\n').filter(Boolean)){if(/[\x00-\x1f\x7f]/.test(url)||(/^[a-z][\w+.-]*:/i.test(url)&&! /^(https?|ssh|git|file):/i.test(url)&&! /^[^@\s]+@[^:]+:/.test(url)&&! /^[a-z]:[\\/]/i.test(url)))throw new Error('GIT_REMOTE_PROTOCOL_DENIED');}return digest(JSON.stringify(urls));}
function remoteBranch(root:string,name:string,branchName:string){return git(root,['ls-remote','--refs',name,'refs/heads/'+branchName],undefined,true).toString().split(/\s/)[0]??'';}
export async function previewGitOperation(project:string|null,input:GitOperationInput,repositoryPath="."){
 const root=await projectRoot(project,repositoryPath);await requireGitWriteAccess(project);
 const repository = gitProposalTarget(project, repositoryPath, root);
 const bare = isBareRepository(root);
 if (bare && !['branch_create','branch_delete','tag_create','tag_delete','fetch','push'].includes(input.operation))
  throw new Error('GIT_WORKTREE_REQUIRED');
 const args:string[]=[];const summary:Record<string,unknown>={operation:input.operation};let target:string|undefined,remoteSha:string|undefined,remoteUrlHash:string|undefined;
 switch(input.operation){
 case 'unstage':{if(!input.paths?.length||input.paths.length>100)throw new Error('GIT_PATHS_REQUIRED');const paths=input.paths.map(normalizeGitPath);args.push('restore','--staged','--source=HEAD','--',...paths);summary.paths=paths;summary.worktree_preserved=true;break;}
 case 'branch_create':{const name=branch(root,input.name);target=commitRef(root,input.ref);args.push('branch',name,target);summary.name=name;summary.commit_sha=target;break;}
 case 'branch_switch':{cleanWorktree(root);const name=branch(root,input.name);target=commitRef(root,'refs/heads/'+name);args.push('switch','--no-guess',name);summary.name=name;summary.commit_sha=target;break;}
 case 'branch_delete':{const name=branch(root,input.name);target=commitRef(root,'refs/heads/'+name);args.push('branch','-d',name);summary.name=name;summary.commit_sha=target;summary.requires_merged=true;break;}
 case 'tag_create':{const name=branch(root,input.name);target=commitRef(root,input.ref);args.push('tag',name,target);summary.name=name;summary.commit_sha=target;break;}
 case 'tag_delete':{const name=branch(root,input.name);target=git(root,['rev-parse','--verify','--end-of-options','refs/tags/'+name]).toString().trim();args.push('tag','-d',name);summary.name=name;summary.object_sha=target;break;}
 case 'stash_push':{args.push('stash','push','-m',safeMessage(input.message));summary.tracked_files_only=true;summary.message=safeMessage(input.message);break;}
 case 'stash_apply':case 'stash_drop':{const ref=input.ref;if(!ref||!/^stash@\{\d+\}$/.test(ref))throw new Error('GIT_STASH_SELECTOR_REQUIRED');target=commitRef(root,ref);if(input.operation==='stash_apply')cleanWorktree(root);args.push('stash',input.operation==='stash_apply'?'apply':'drop',ref);summary.stash=ref;summary.commit_sha=target;summary.stash_retained=input.operation==='stash_apply';break;}
 case 'fetch':{const name=remote(root,input.remote);args.push('fetch','--no-tags','--no-recurse-submodules',name);remoteUrlHash=remoteHash(root,name);summary.remote=name;break;}
 case 'pull_ff':case 'push':{if(!bare)cleanWorktree(root);const name=remote(root,input.remote),branchName=branch(root,input.name);const current=git(root,['symbolic-ref','--short','HEAD']).toString().trim();if(current!==branchName)throw new Error('GIT_CURRENT_BRANCH_REQUIRED');remoteUrlHash=remoteHash(root,name);remoteSha=remoteBranch(root,name,branchName);args.push(...(input.operation==='push'?['push','--porcelain','--no-verify','--recurse-submodules=no',name,'refs/heads/'+branchName+':refs/heads/'+branchName]:['pull','--ff-only','--no-rebase','--no-tags','--recurse-submodules=no',name,branchName]));summary.remote=name;summary.branch=branchName;summary.remote_sha=remoteSha;summary.local_sha=currentHead(root);summary.force=false;if(input.operation==='push'){git(root,['-c','core.sshCommand=ssh','-c','protocol.ext.allow=never','push','--dry-run','--porcelain','--no-verify','--recurse-submodules=no',name,'refs/heads/'+branchName+':refs/heads/'+branchName],undefined,true);summary.authentication_preflight='passed';}break;}
 default:throw new Error('GIT_OPERATION_UNSUPPORTED');
 }
 const plan:Plan={...repository,id:'gitop_'+randomUUID().replaceAll('-',''),created:Date.now(),state:'pending',input,args,baseline:snapshot(root),summary,...(target?{target_sha:target}:{}),...(remoteUrlHash?{remote_url_hash:remoteUrlHash}:{}),...(remoteSha!==undefined?{remote_sha:remoteSha}:{})};await save(plan);return {proposal_id:plan.id,project_id:project,status:'preview',summary,head_sha:currentHead(root),expires_in_seconds:600};
}
// Read-only reconciliation after an approved push. Never reapply the operation.
export async function pushReceipt(id:string,project:string,sha:string,branchName:string) {
 const plan=JSON.parse(await readFile(file(id),"utf8")) as Plan;
 if (plan.id!==id || plan.project_id!==project || (plan.repository_path??".")!=="." ||
     plan.input.operation!=="push" || plan.input.remote!=="origin" || plan.input.name!==branchName ||
     plan.summary.local_sha!==sha) throw Error("AGENT_PUSH_MISMATCH");
 if (plan.state==="failed" || (plan.state!=="applied" && Date.now()-plan.created>600000))
   throw Error("AGENT_PUSH_RECONCILE");
 return plan.state==="applied";
}
export async function readGitOperation(id:string,project:string|null){const plan=JSON.parse(await readFile(file(id),'utf8')) as Plan;if(plan.project_id!==project)throw new Error('GIT_PROJECT_MISMATCH');if(Date.now()-plan.created>600000)throw new Error('GIT_PROPOSAL_EXPIRED');if(plan.state!=='pending')throw new Error('GIT_PROPOSAL_NOT_PENDING');return plan;}
export async function applyGitOperation(id:string,project:string|null){
 const plan=await readGitOperation(id,project);await requireGitWriteAccess(project);const root=await gitProposalRoot(plan);
 const lockPath=resolve(getDataDirectory(),'git-operations',digest(root)+'.lock');const lock=await open(lockPath,'wx',0o600).catch(()=>{throw new Error('GIT_OPERATION_BUSY');});
 try{
 if(snapshot(root)!==plan.baseline)throw new Error('GIT_STATE_CHANGED');
 if(plan.remote_url_hash&&remoteHash(root,plan.input.remote!)!==plan.remote_url_hash)throw new Error('GIT_REMOTE_CHANGED');
 if(plan.remote_sha!==undefined&&remoteBranch(root,plan.input.remote!,plan.input.name!)!==plan.remote_sha)throw new Error('GIT_REMOTE_CHANGED');
 // Native Git writes must not execute project hooks, custom filters, merge drivers or signing programs.
 const config=git(root,['config','--list','--name-only']).toString().split('\n');
 if(['branch_switch','stash_push','stash_apply','pull_ff'].includes(plan.input.operation)&&config.some(k=>/^filter\./i.test(k)))throw new Error('GIT_FILTERS_REQUIRE_LOCAL_REVIEW');
 const hooks=resolve(getDataDirectory(),'git-empty-hooks');await mkdir(hooks,{recursive:true,mode:0o700});
 if (plan.repository_binding) await gitProposalRoot(plan);
 plan.state='executing';await save(plan);
 try{git(root,['-c','core.hooksPath='+hooks,'-c','core.sshCommand=ssh','-c','protocol.ext.allow=never','-c','commit.gpgSign=false','-c','tag.gpgSign=false',...plan.args],undefined,['fetch','pull_ff','push'].includes(plan.input.operation));}
 catch(error){plan.state='failed';const code=error instanceof Error && /^GIT_[A-Z_]+$/.test(error.message)?error.message:'GIT_WRITE_FAILED_REVIEW_STATE';plan.failure_code=code;await save(plan);throw new Error(code);}
 plan.state='applied';await save(plan);return {status:'applied',project_id:project,proposal_id:id,operation:plan.input.operation,head_sha:currentHead(root),summary:plan.summary};
 }finally{await lock.close();await rm(lockPath,{force:true});}
}
