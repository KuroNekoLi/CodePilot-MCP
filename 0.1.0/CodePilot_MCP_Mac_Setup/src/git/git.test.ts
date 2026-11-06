import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Script} from 'node:vm';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {gitLog,gitShow,gitCompare,gitFile,gitBlame} from './inspect.js';
import {gitStatus,previewGitStage,applyGitStage,previewGitCommit,applyGitCommit} from './workflow.js';
import {previewGitOperation,applyGitOperation} from './operations.js';

const command=(root:string,...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
async function fixture(){const dir=await mkdtemp(resolve(tmpdir(),'codepilot-git-'));const previous=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(dir,'data');const root=resolve(dir,'repo');await mkdir(root);command(root,'init','-b','main');command(root,'config','user.name','Test Author');command(root,'config','user.email','test@example.test');const r=await requestProjectRegistration(root);const p=await approveProjectRegistration(r.request_id,'read_write');return {dir,root,id:p.project_id,close:async()=>{if(previous===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=previous;await rm(dir,{recursive:true,force:true});}};}
async function commit(root:string,message:string){command(root,'add','--all');command(root,'commit','-m',message);return command(root,'rev-parse','HEAD');}

test('history includes complete metadata, root/merge parents, renamed/deleted files and reconstructable full diff',async()=>{
 const f=await fixture();try{
 await writeFile(resolve(f.root,'a file.txt'),'one\ntwo\n');await writeFile(resolve(f.root,'delete.txt'),'remove\n');const first=await commit(f.root,'root subject\n\nfull body');
 const root=await gitShow(f.id,{ref:first});assert.equal(root.root_commit,true);assert.match(root.message,/full body/);assert.equal(root.author.name,'Test Author');assert.match(root.author.date!,/^\d{4}-/);assert.ok(root.files.every(x=>x.status==='A'));assert.match(root.diff,/\+one/);
 await rename(resolve(f.root,'a file.txt'),resolve(f.root,'renamed file.txt'));await rm(resolve(f.root,'delete.txt'));await writeFile(resolve(f.root,'added.txt'),'new\n');const second=await commit(f.root,'rename and delete');
 const detail=await gitShow(f.id,{ref:second});assert.equal(detail.base_sha,first);assert.ok(detail.files.some(x=>x.change==='renamed'&&'old_path' in x&&x.old_path==='a file.txt'&&x.path==='renamed file.txt'));assert.ok(detail.files.some(x=>x.change==='deleted'));assert.ok(detail.files.some(x=>x.change==='added'));
 const firstPage=await gitLog(f.id,{limit:1});assert.equal(firstPage.commits[0]?.sha,second);assert.equal(firstPage.has_more,true);const next=await gitLog(f.id,{limit:1,skip:1});assert.equal(next.commits[0]?.sha,first);assert.equal(next.commits[0]?.message,'root subject\n\nfull body');
 let rebuilt='',offset=0;do{const part=await gitShow(f.id,{ref:second,offset,max_chars:25});rebuilt+=part.diff;if(part.next_offset===null)break;offset=part.next_offset;}while(true);assert.equal(rebuilt,detail.diff);
 assert.equal((await gitShow(f.id,{ref:second,path:'added.txt'})).files.length,1);assert.equal((await gitFile(f.id,first,'a file.txt')).content,'one\ntwo\n');assert.match((await gitBlame(f.id,'renamed file.txt',second,1,2)).porcelain,/author Test Author/);
 command(f.root,'switch','-c','side');await writeFile(resolve(f.root,'side.txt'),'side\n');const side=await commit(f.root,'side');command(f.root,'switch','main');await writeFile(resolve(f.root,'main.txt'),'main\n');const main=await commit(f.root,'main');command(f.root,'merge','--no-ff','side','-m','merge');const merge=await gitShow(f.id);assert.deepEqual(merge.parents,[main,side]);assert.equal(merge.base_sha,main);assert.equal((await gitShow(f.id,{parent:2})).base_sha,side);await assert.rejects(()=>gitShow(f.id,{parent:3}),/PARENT_INVALID/);assert.equal((await gitCompare(f.id,first,second)).diff,detail.diff);
 await assert.rejects(()=>gitShow(f.id,{ref:'--output=/tmp/x'}),/REVISION_INVALID/);await assert.rejects(()=>gitFile(f.id,'HEAD','../escape'),/INVALID_GIT_PATH/);
 }finally{await f.close();}
});

test('literal pathspecs and status rename parsing do not select other files',async()=>{
 const f=await fixture();try{await writeFile(resolve(f.root,'a.txt'),'a');await writeFile(resolve(f.root,'b.txt'),'b');await commit(f.root,'init');command(f.root,'mv','a.txt','renamed.txt');const status=await gitStatus(f.id);assert.equal(status.files.length,1);assert.equal(status.files[0]?.original_path,'a.txt');await assert.rejects(()=>gitFile(f.id,'HEAD',':(glob)*'),/./);}finally{await f.close();}
});

test('local operations enforce project access/state, preserve worktree on unstage and retain stash on apply',async()=>{
 const f=await fixture();try{
 await writeFile(resolve(f.root,'a.txt'),'one');await commit(f.root,'init');
 const branch=await previewGitOperation(f.id,{operation:'branch_create',name:'feature'});assert.equal(command(f.root,'branch','--list','feature'),'');await applyGitOperation(branch.proposal_id,f.id);assert.ok(command(f.root,'branch','--list','feature'));await assert.rejects(()=>applyGitOperation(branch.proposal_id,f.id),/NOT_PENDING/);
 const stale=await previewGitOperation(f.id,{operation:'branch_create',name:'stale'});await writeFile(resolve(f.root,'a.txt'),'two');await assert.rejects(()=>applyGitOperation(stale.proposal_id,f.id),/STATE_CHANGED/);
 const stage=await previewGitStage(f.id,['a.txt']);await applyGitStage(stage.proposal_id);const unstage=await previewGitOperation(f.id,{operation:'unstage',paths:['a.txt']});await applyGitOperation(unstage.proposal_id,f.id);assert.equal(command(f.root,'diff','--cached'),'');assert.equal(await readFile(resolve(f.root,'a.txt'),'utf8'),'two');
 const stash=await previewGitOperation(f.id,{operation:'stash_push',message:'save work'});await applyGitOperation(stash.proposal_id,f.id);assert.equal(await readFile(resolve(f.root,'a.txt'),'utf8'),'one');const restore=await previewGitOperation(f.id,{operation:'stash_apply',ref:'stash@{0}'});await applyGitOperation(restore.proposal_id,f.id);assert.equal(await readFile(resolve(f.root,'a.txt'),'utf8'),'two');assert.ok(command(f.root,'stash','list'));
 const s=await previewGitStage(f.id,['a.txt']);await applyGitStage(s.proposal_id);const c=await previewGitCommit(f.id,'CodePilot commit');await applyGitCommit(c.proposal_id);assert.equal(command(f.root,'log','-1','--format=%s'),'CodePilot commit');
 for(const input of [{operation:'branch_switch' as const,name:'feature'},{operation:'tag_create' as const,name:'v-test'},{operation:'tag_delete' as const,name:'v-test'}]){const p=await previewGitOperation(f.id,input);await applyGitOperation(p.proposal_id,f.id);}
 }finally{await f.close();}
});

test('remote operations work against a local bare repository and changed remote destinations are rejected',async()=>{
 const f=await fixture();try{
 const remote=resolve(f.dir,'remote.git');await mkdir(remote);command(remote,'init','--bare');await writeFile(resolve(f.root,'a.txt'),'one');await commit(f.root,'init');command(f.root,'remote','add','origin',remote);
 const push=await previewGitOperation(f.id,{operation:'push',remote:'origin',name:'main'});await applyGitOperation(push.proposal_id,f.id);assert.equal(command(remote,'rev-parse','main'),command(f.root,'rev-parse','HEAD'));
 const fetch=await previewGitOperation(f.id,{operation:'fetch',remote:'origin'});await applyGitOperation(fetch.proposal_id,f.id);
 const pull=await previewGitOperation(f.id,{operation:'pull_ff',remote:'origin',name:'main'});await applyGitOperation(pull.proposal_id,f.id);
 const stale=await previewGitOperation(f.id,{operation:'push',remote:'origin',name:'main'});command(f.root,'remote','set-url','--push','origin',resolve(f.dir,'elsewhere'));await assert.rejects(()=>applyGitOperation(stale.proposal_id,f.id),/REMOTE_CHANGED/);
 }finally{await f.close();}
});

test('MCP Git App refuses cross-project writes, denies safely, and executes each approved operation once',async()=>{
 const f=await fixture();const client=new Client({name:'git-test-host',version:'1'});try{
 await writeFile(resolve(f.root,'a.txt'),'one');await commit(f.root,'init');
 const transport=new StdioClientTransport({command:process.execPath,args:[resolve('dist/index.js')],env:{...process.env as Record<string,string>,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!},stderr:'pipe'});await client.connect(transport);
 const tools=await client.listTools();const git=tools.tools.find(t=>t.name==='git_manage')!;assert.equal(git._meta?.ui,undefined);const show=tools.tools.find(t=>t.name==='git_approval_show')!;assert.equal((show._meta?.ui as {resourceUri:string}).resourceUri,'ui://codepilot/git-approval-v2.html');const decision=tools.tools.find(t=>t.name==='git_approval_decide')!;assert.deepEqual((decision._meta?.ui as {visibility:string[]}).visibility,['app']);
 const resource=await client.readResource({uri:'ui://codepilot/git-approval-v2.html'});const html=resource.contents[0]!;assert.ok('text' in html);const text=String(html.text);assert.match(text,/允許並執行/);new Script(text.match(/<script>([\s\S]*)<\/script>/)![1]!);
 const call=async(args:Record<string,unknown>)=>client.callTool({name:'git_manage',arguments:{project_id:f.id,...args}});
 const metadata=await call({action:'show'});assert.equal(metadata.isError,undefined);
 const preview=await call({action:'operation_preview',operation:'branch_create',name:'app-branch'});const proposal=(preview.structuredContent as any).data.proposal_id;
 const mismatch=await client.callTool({name:'git_manage',arguments:{project_id:'other',action:'operation_apply',proposal_id:proposal}});assert.equal((mismatch.structuredContent as any).error.code,'GIT_PROJECT_MISMATCH');
 const pending=await call({action:'operation_apply',proposal_id:proposal});const id=(pending.structuredContent as any).data.approval_request_id;assert.equal(command(f.root,'branch','--list','app-branch'),'');await client.callTool({name:'git_approval_decide',arguments:{approval_request_id:id,decision:'deny'}});assert.equal(command(f.root,'branch','--list','app-branch'),'');
 const pending2=await call({action:'operation_apply',proposal_id:proposal});const id2=(pending2.structuredContent as any).data.approval_request_id;const result=await client.callTool({name:'git_approval_decide',arguments:{approval_request_id:id2,decision:'approve'}});assert.equal(result.isError,undefined);assert.ok(command(f.root,'branch','--list','app-branch'));const repeat=await client.callTool({name:'git_approval_decide',arguments:{approval_request_id:id2,decision:'approve'}});assert.equal(repeat.isError,true);
 }finally{await client.close();await f.close();}
});

test('read-only projects can inspect commits but cannot stage or request other writes',async()=>{
 const f=await fixture();try{await writeFile(resolve(f.root,'a.txt'),'one');await commit(f.root,'init');const registration=await requestProjectRegistration(f.root);await approveProjectRegistration(registration.request_id,'read_only');assert.equal((await gitShow(f.id)).message,'init');await assert.rejects(()=>previewGitOperation(f.id,{operation:'branch_create',name:'denied'}),/PROJECT_READ_ONLY/);}finally{await f.close();}
});
