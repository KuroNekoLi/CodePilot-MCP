import {hasSecretText,hasSecretDiff} from './secret-scanner.js';
import {validateCommitSubject, COMMIT_MESSAGE_INSTRUCTIONS} from './commit-policy.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import sharp from 'sharp';
import {mkdtemp,mkdir,writeFile,readFile,rm,rename,symlink,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Script} from 'node:vm';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {requestProjectRegistration,approveProjectRegistration,getProjectMetadata} from '../workspace/registry.js';
import {centralTrust} from '../trust/manager.js';
import {LocalOwnerVerifier} from '../trust/owner.js';
import {gitLog,gitShow,gitCompare,gitFile,gitBlame} from './inspect.js';
import {gitStatus,gitSecretReview,previewGitStage,applyGitStage,previewGitCommit,getGitCommitPreview,applyGitCommit} from './workflow.js';
import {previewGitOperation,applyGitOperation} from './operations.js';

const command=(root:string,...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
async function fixture(){const dir=await mkdtemp(resolve(tmpdir(),'codepilot-git-'));const previous=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(dir,'data');const root=resolve(dir,'repo');await mkdir(root);command(root,'init','-b','main');command(root,'config','user.name','Test Author');command(root,'config','user.email','test@example.test');const r=await requestProjectRegistration(root);const p=await approveProjectRegistration(r.request_id,'read_write');return {dir,root,id:p.project_id,close:async()=>{if(previous===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=previous;await rm(dir,{recursive:true,force:true});}};}
async function commit(root:string,message:string){command(root,'add','--all');command(root,'commit','-m',message);return command(root,'rev-parse','HEAD');}

test('MCP global Full Trust reads and writes unregistered repositories by absolute path', async () => {
 const f = await fixture();
 const client = new Client({name:'global-git-test',version:'1'});
 try {
  const repositoryPath = resolve(f.dir, 'unregistered repo');
  await mkdir(repositoryPath);
  command(repositoryPath, 'init', '-b', 'main');
  command(repositoryPath, 'config', 'user.name', 'Test Author');
  command(repositoryPath, 'config', 'user.email', 'test@example.test');
  await writeFile(resolve(repositoryPath, 'a.txt'), 'first\n');
  await commit(repositoryPath, 'initial commit');
  await client.connect(new StdioClientTransport({
   command: process.execPath,
   args: [resolve('dist/index.js')],
   env: {...process.env as Record<string, string>, CODEPILOT_DATA_DIR: process.env.CODEPILOT_DATA_DIR!},
   stderr: 'pipe',
  }));
  const call = (action: string, args: Record<string, unknown> = {}) =>
   client.callTool({name:'git_manage',arguments:{action,repository_path:repositoryPath,...args}});
  const previewId = async (action: string, args: Record<string, unknown>) => {
   const result = await call(action, args);
   assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
   return (result.structuredContent as { data: { proposal_id: string } }).data.proposal_id;
  };
  const errorCode = (result: Awaited<ReturnType<typeof call>>) =>
   (result.structuredContent as {error: {code: string}}).error.code;
  const owner = () => new LocalOwnerVerifier(async () => true).verify();
  const project = await getProjectMetadata(f.id);
  const enableGlobal = async () => centralTrust.enableFull({
   global: true, projects: [], postman_accounts: [], adapters: [],
   terminal: 'native_commands', browser_origins: '*', desktop_apps: '*',
  }, await owner());

  assert.equal(errorCode(await call('status')), 'TRUST_GLOBAL_FULL_TRUST_REQUIRED');
  await centralTrust.enableFull({
   projects: [{project_id:f.id,canonical_root:project.canonical_root,approval_id:project.approval_id}],
   postman_accounts: [], adapters: [],
   terminal: 'registered_commands', browser_origins: '*', desktop_apps: '*',
  }, await owner());
  assert.equal(errorCode(await call('status', {project_id:f.id})), 'TRUST_GLOBAL_FULL_TRUST_REQUIRED');
  await enableGlobal();
  const status = await call('status');
  assert.equal(status.isError, undefined);
  const statusData = status.structuredContent as {project_id: string | null; repository_path: string};
  assert.equal(statusData.project_id, null);
  assert.equal(statusData.repository_path, repositoryPath);
  assert.equal(errorCode(await call('status', {repository_path:'.'})), 'GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED');

  await writeFile(resolve(repositoryPath, 'a.txt'), 'second\n');
  const stage = await previewId('stage_preview', {paths:['a.txt']});
  assert.equal((await call('stage_apply', {proposal_id:stage})).isError, undefined);
  assert.equal(command(repositoryPath, 'diff', '--cached', '--name-only'), 'a.txt');
  const commitId = await previewId('commit_preview', {message:'fix: 更新測試內容'});
  assert.equal((await call('commit_apply', {proposal_id:commitId})).isError, undefined);
  assert.equal(command(repositoryPath, 'log', '-1', '--format=%s'), 'fix: 更新測試內容');

  const bareRoot = resolve(f.dir, 'bare.git');
  command(f.dir, 'clone', '--bare', repositoryPath, bareRoot);
  const bare = await call('status', {repository_path:bareRoot});
  assert.equal((bare.structuredContent as {data: {bare:boolean}}).data.bare, true);
  const branch = await previewId('operation_preview', {operation:'branch_create',name:'global-branch',repository_path:bareRoot});
  assert.equal(errorCode(await call('operation_apply', {proposal_id:branch})), 'GIT_REPOSITORY_MISMATCH');
  assert.equal((await call('operation_apply', {proposal_id:branch,repository_path:bareRoot})).isError, undefined);
  assert.ok(command(bareRoot, 'branch', '--list', 'global-branch'));

  const alias = resolve(f.dir, 'repo alias');
  await symlink(repositoryPath, alias, 'junction');
  const rebound = await previewId('operation_preview', {operation:'branch_create',name:'rebound',repository_path:alias});
  await unlink(alias);
  await symlink(bareRoot, alias, 'junction');
  assert.equal(errorCode(await call('operation_apply', {proposal_id:rebound,repository_path:alias})), 'GIT_REPOSITORY_MISMATCH');
  assert.equal(command(bareRoot, 'branch', '--list', 'rebound'), '');

  const stale = await previewId('operation_preview', {operation:'branch_create',name:'stale'});
  centralTrust.revoke();
  assert.equal(errorCode(await call('operation_apply', {proposal_id:stale})), 'TRUST_GLOBAL_FULL_TRUST_REQUIRED');
  await enableGlobal();
  assert.equal(errorCode(await call('operation_apply', {proposal_id:stale})), 'TRUST_AUTHORIZATION_CHANGED');
  assert.equal(command(repositoryPath, 'branch', '--list', 'stale'), '');
 } finally {
  await client.close();
  await f.close();
 }
});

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
 const s=await previewGitStage(f.id,['a.txt']);await applyGitStage(s.proposal_id);const c=await previewGitCommit(f.id,'fix: 修正測試檔案內容');await applyGitCommit(c.proposal_id);assert.equal(command(f.root,'log','-1','--format=%s'),'fix: 修正測試檔案內容');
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


test('global commit subject policy accepts Chinese conventional commits and rejects invalid subjects',()=>{
 for(const message of ['fix: 修正錯誤','feat(player): 新增播放功能','refactor(core)!: 重構狀態','docs: 更新 README','test: 驗證回歸\n\n測試結果','revert: 還原變更']) assert.doesNotThrow(()=>validateCommitSubject(message));
 for(const message of ['Fix playback','fix: Fix playback','fix:修正錯誤','fix:  修正錯誤','other: 修正錯誤','fix: ','fix: 修正錯誤 ','fix: fix playback\n\n中文內文']) assert.throws(()=>validateCommitSubject(message),/GIT_COMMIT_MESSAGE_POLICY_INVALID/);
});

test('commit preview and apply reject noncompliant messages without changing HEAD or staged files',async()=>{
 const f=await fixture();try{
 await writeFile(resolve(f.root,'a.txt'),'one');const head=await commit(f.root,'legacy English history');
 await writeFile(resolve(f.root,'a.txt'),'two');command(f.root,'add','a.txt');
 const before=command(f.root,'diff','--cached');
 await assert.rejects(()=>previewGitCommit(f.id,'fix: English only'),/GIT_COMMIT_MESSAGE_POLICY_INVALID/);
 assert.equal(command(f.root,'rev-parse','HEAD'),head);
 assert.equal(command(f.root,'diff','--cached'),before);
 const valid=await previewGitCommit(f.id,'fix: 修正測試內容');
 const file=resolve(process.env.CODEPILOT_DATA_DIR!,'git-proposals.json');
 const proposals=JSON.parse(await readFile(file,'utf8'));
 proposals.find((item:any)=>item.proposal_id===valid.proposal_id).message='Legacy pending commit';
 await writeFile(file,JSON.stringify(proposals));
 await assert.rejects(()=>getGitCommitPreview(valid.proposal_id),/GIT_COMMIT_MESSAGE_POLICY_INVALID/);
 await assert.rejects(()=>applyGitCommit(valid.proposal_id),/GIT_COMMIT_MESSAGE_POLICY_INVALID/);
 assert.equal(command(f.root,'rev-parse','HEAD'),head);
 assert.equal(command(f.root,'diff','--cached'),before);
 const next=await previewGitCommit(f.id,'fix: 修正測試內容');
 const applied=await applyGitCommit(next.proposal_id);
 assert.equal(applied.message,'fix: 修正測試內容');
 assert.equal(command(f.root,'log','-1','--format=%s'),applied.message);
 assert.equal(command(f.root,'log','-2','--format=%s').split('\n')[1],'legacy English history');
 }finally{await f.close();}
});

test('MCP initialization and git/terminal tool metadata expose the global policy',async()=>{
 const f=await fixture();const client=new Client({name:'commit-policy-host',version:'1'});try{
 const transport=new StdioClientTransport({command:process.execPath,args:[resolve('dist/index.js')],env:{...process.env as Record<string,string>,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!},stderr:'pipe'});
 await client.connect(transport);
 assert.ok(client.getInstructions()?.includes(COMMIT_MESSAGE_INSTRUCTIONS));
 const tools=await client.listTools();
 for(const name of ['git_manage','computer_shell']) assert.ok(tools.tools.find(t=>t.name===name)?.description?.includes(COMMIT_MESSAGE_INSTRUCTIONS));
 const result=await client.callTool({name:'git_manage',arguments:{project_id:f.id,action:'commit_preview',message:'fix: English only'}});
 assert.equal((result.structuredContent as any).error.code,'GIT_COMMIT_MESSAGE_POLICY_INVALID');
 assert.match((result.structuredContent as any).error.message,/繁體中文摘要/);
 }finally{await client.close();await f.close();}
});

test('secret review distinguishes credential literals from source references and reviewed fixtures',()=>{
 const pw='password',access='accessToken',auth='Authorization',label='secret';
 const opaque=['A7x','fK3z','sU9v','nQ2'].join('');
 const fixture='hidden-test-value';
 const assignment=(name:string,value:string)=>name+': '+value;
 const src='src/workflows/sample.ts',testFile='src/workflows/sample.test.ts',config='settings.yaml';
 const literal=(key:string,value:string)=>'const '+key+' = '+JSON.stringify(value)+';';
 const header=(value:string)=>"{key:"+JSON.stringify(auth)+",value:"+value+"}";
 const blocked=(value:string,path=src)=>assert.equal(hasSecretText(value,path),true,path);
 const allowed=(value:string,path=src)=>assert.equal(hasSecretText(value,path),false,path);
 blocked(literal(pw,opaque));
 blocked(assignment(auth,'Bearer '+opaque),config);
 blocked(assignment(pw,opaque),config);
 blocked(assignment(pw,'opaque.part.value'),config);
 blocked("const data = "+JSON.stringify(assignment(pw,'opaque.part.value'))+";");
 blocked(header(JSON.stringify(opaque)));
 blocked("headers.put("+JSON.stringify(auth)+","+JSON.stringify(opaque)+");");
 blocked('const '+pw+' = "ab" + '+JSON.stringify(opaque)+';');
 blocked('const '+pw+' = "ab'+String.fromCharCode(92)+'"'+opaque+'";');
 blocked(JSON.stringify(assignment(pw,opaque)));
 blocked(literal(pw,fixture)); // exact sentinel is permitted only in tests
 blocked(literal(pw,opaque),testFile);
 blocked(literal(pw,'arbitrary-test-fixture'),testFile);
 for(const signature of [
  ['PMAK','-','A'.repeat(24)].join(''),
  ['ghp','_','X'.repeat(36)].join(''),
  ['AK','IA','Z'.repeat(16)].join(''),
  ['-----BEGIN',' PRIVATE',' KEY-----'].join(''),
  ['eyJ','a'.repeat(9),'.','b'.repeat(12),'.','c'.repeat(12)].join('')
 ])blocked('const sample = '+JSON.stringify(signature),testFile);
 allowed('const '+access+' = response.json()?.payload?.accessToken;');
 allowed('const '+pw+' = credentialProvider.getValue();');
 allowed('const '+pw+' = runtimeValue;');
 allowed('const '+pw+' = process.env.CONFIG_VALUE;');
 allowed('String'+access+'=secpApAccessTokenProvider.getAccessToken();');
 allowed('return'+auth.toLowerCase()+'!=null?'+auth.toLowerCase()+':authMap.get(DEFAULT_AUTH_KEY);');
 allowed(JSON.stringify('const '+access+' = response.json()?.payload?.accessToken;'));
 allowed(header('runtimeValue'));
 const capabilityName='BBC_WORKFLOW_'+auth.toUpperCase();
 const capabilityModule='src/coordinator/store.ts';
 const capabilityDeclaration='export '+literal(capabilityName,'bbc.pipeline');
 allowed(capabilityDeclaration,capabilityModule);
 blocked(capabilityDeclaration,src);
 blocked('export '+literal(capabilityName,opaque),capabilityModule);
 blocked(capabilityDeclaration+'\n'+literal(pw,opaque),capabilityModule);
 blocked(capabilityDeclaration+' '+literal(pw,opaque),capabilityModule);
 const dartSource='lib/features/sync/firebase_sync_panel.dart';
 const namedArgument='  '+pw+': entered.'+pw+',';
 const availableName='canUseUsername'+pw[0]!.toUpperCase()+pw.slice(1);
 const availability='final '+availableName+' = endpoint != null;';
 allowed(namedArgument,dartSource);
 allowed(availability,dartSource);
 blocked('  '+pw+': '+JSON.stringify(opaque)+',',dartSource);
 blocked('final '+availableName+' = '+JSON.stringify(opaque)+';',dartSource);
 blocked(namedArgument+' '+literal(pw,opaque),dartSource);
 blocked(availability+' '+literal(pw,opaque),dartSource);
 blocked('  '+pw+': entered.'+pw+' + '+JSON.stringify(opaque)+',',dartSource);
 blocked(namedArgument,src);
 const storageDart='lib/features/sync/data/firebase_storage_objects.dart';
 const firebaseHeader=(expression:string)=>"    headers: {'"+auth+"': "+expression+"},";
 const interpolated="'Firebase "+'$'+"token'";
 allowed(firebaseHeader(interpolated),storageDart);
 blocked(firebaseHeader(interpolated),dartSource);
 blocked(firebaseHeader("'Firebase "+opaque+"'"),storageDart);
 blocked(firebaseHeader("'Firebase "+String.fromCharCode(92)+'$'+"token'"),storageDart);
 blocked(firebaseHeader(interpolated+' + '+JSON.stringify(opaque)),storageDart);
 blocked(firebaseHeader(interpolated)+'\n'+literal(pw,opaque),storageDart);
 const emulatorRules='test/firebase/rules.test.cjs';
 const contextName='ordinary'+pw[0]!.toUpperCase()+pw.slice(1);
 const contextCall='const '+contextName+' = environment.authenticatedContext('+JSON.stringify('ordinary-password')+', {\n';
 allowed(contextCall+'firebase: { sign_in_provider: "password" }\n}).firestore();',emulatorRules);
 blocked(contextCall+'firebase: { sign_in_provider: "password" }\n}).firestore();',src);
 blocked(contextCall+literal(pw,opaque)+'\n}).firestore();',emulatorRules);
 blocked(literal(contextName,opaque),emulatorRules);
 blocked(contextCall.replace('ordinary-password',opaque)+'}).firestore();',emulatorRules);
 const emulatorPublisher='src/coordinator/firebase-emulator.test.ts';
 const publicOwner='Bearer '+'owner';
 const publisherHeader=(value:string)=>'fetch(emulatorUrl,{headers:{'+auth.toLowerCase()+':'+JSON.stringify(value)+'}});';
 allowed(publisherHeader(publicOwner),emulatorPublisher);
 blocked(publisherHeader(publicOwner),testFile);
 blocked(publisherHeader(publicOwner),src);
 blocked(publisherHeader('Bearer '+opaque),emulatorPublisher);
 blocked(publisherHeader(publicOwner+opaque),emulatorPublisher);
 blocked(publisherHeader(publicOwner).replace(JSON.stringify(publicOwner),JSON.stringify(publicOwner)+' + '+JSON.stringify(opaque)),emulatorPublisher);
 blocked(publisherHeader(publicOwner)+' '+literal(pw,opaque),emulatorPublisher);
 blocked(publisherHeader(publicOwner)+'\n'+literal(pw,opaque),emulatorPublisher);
 blocked(literal(pw,publicOwner),emulatorPublisher);
 assert.equal(hasSecretDiff(['diff --git a/'+emulatorPublisher+' b/'+emulatorPublisher,'--- a/'+emulatorPublisher,'+++ b/'+emulatorPublisher,'@@ -1 +1 @@','-'+publisherHeader(publicOwner),'+'+publisherHeader(publicOwner)].join('\n')),false);
 assert.equal(hasSecretDiff(['diff --git a/'+emulatorPublisher+' b/'+emulatorPublisher,'--- a/'+emulatorPublisher,'+++ b/'+emulatorPublisher,'@@ -1 +1 @@','-'+publisherHeader('Bearer '+opaque),'+'+publisherHeader(publicOwner)].join('\n')),true);
 const tick=String.fromCharCode(96);
 allowed(header(tick+'{{'+'$'+'{authVar}}}'+tick));
 blocked(header(tick+'{{'+'$'+'{authVar}}}'+opaque+tick));
 const lineage='CTBCInterceptor → sessionStorage → CustomPropertyService runtime JSON';
 allowed('const report={caller_header_evidence:{'+auth.toLowerCase()+':'+JSON.stringify(lineage)+'}};');
 blocked('const report={caller_header_evidence:{'+auth.toLowerCase()+':'+JSON.stringify(lineage+opaque)+'}};');
 blocked(literal(pw,lineage));

 allowed(header('"{{binding}}"'));
 allowed(header('authVar?\'{{\'+authVar+\'}}\':\'{{codepilot_source_authorization}}\''));
 allowed(assignment(auth,'Basic {{binding}}'),config);
 allowed(assignment(pw,'\${CONFIG_VALUE}'),config);
 allowed(assignment(label,fixture),testFile);
 allowed(assignment(label,'another-value'),testFile);
 allowed(assignment(auth,'\n  mapping-key: value'),config);
 allowed(assignment(label,fixture)+'\n'+assignment(label,'another-value'),testFile);
 allowed('$'+label+' = New-Object System.Text.StringBuilder 1024','script.ps1');
 assert.equal(hasSecretText('diff --git a/x b/x\n@@ -1 +1 @@\n'+assignment(pw,opaque),src),true,'fake diff syntax in a source file cannot hide a literal');
});

test('secret review keeps both hunk versions and never grants a blanket test-file exemption',()=>{
 const label='password',opaque=['uV5','eS7','rT9','yA1'].join('');
 const patch=(path:string,oldLine:string,newLine:string)=>[
  'diff --git a/'+path+' b/'+path,
  '--- a/'+path,'+++ b/'+path,'@@ -1 +1 @@','-'+oldLine,'+'+newLine
 ].join('\n');
 const sentinel=label+': hidden-test-value';
 assert.equal(hasSecretDiff(patch('src/x.test.ts',sentinel,label+': another-value')),false);
 assert.equal(hasSecretDiff(patch('src/x.ts',sentinel,'clean')),true);
 assert.equal(hasSecretDiff(patch('src/x.test.ts','clean',label+': '+opaque)),true);
 assert.equal(hasSecretDiff(patch('src/x.test.ts',label+': '+opaque,'clean')),true);
 assert.equal(hasSecretDiff(patch('src/x.ts','const '+label+' = provider.oldValue();','const '+label+' = provider.newValue();')),false);
});

test('stage preview and commit preview enforce the same secret boundary without modifying Git state',async()=>{
 const f=await fixture();try{
  const label='password',opaque=['sA4','rQ7','vB2','mN6'].join('');
  await writeFile(resolve(f.root,'a.ts'),'const x = 0;\n');const initial=await commit(f.root,'initial');
  const path='a.test.ts';
  await writeFile(resolve(f.root,path),'const '+label+' = '+JSON.stringify(opaque)+';\n');
  await assert.rejects(()=>previewGitStage(f.id,[path]),/GIT_SECRET_REVIEW_BLOCKED/);
  assert.equal(command(f.root,'diff','--cached'),'');
  command(f.root,'add',path); // deliberately exercise independent commit gate in a disposable fixture
  await assert.rejects(()=>previewGitCommit(f.id,'fix: 測試憑證防護'),/GIT_SECRET_REVIEW_BLOCKED/);
  assert.equal(command(f.root,'rev-parse','HEAD'),initial);
  command(f.root,'reset','--',path);
  await writeFile(resolve(f.root,path),'const '+label+' = provider.getValue();\n');
  const stage=await previewGitStage(f.id,[path]);await applyGitStage(stage.proposal_id);
  const plan=await previewGitCommit(f.id,'fix: 驗證來源變數');await applyGitCommit(plan.proposal_id);
  assert.notEqual(command(f.root,'rev-parse','HEAD'),initial);
 }finally{await f.close();}
});

test('image review supports add, modify, delete and mixed staged text with byte-bound receipts', async () => {
 const f = await fixture();
 try {
  const png = (width: number) => sharp({create:{width,height:16,channels:3,background:'#00aa66'}}).png().toBuffer();
  const a = await png(16), b = await png(32);
  await writeFile(resolve(f.root,'existing.png'),a);
  await writeFile(resolve(f.root,'remove.png'),a);
  await writeFile(resolve(f.root,'note.txt'),'old');
  await commit(f.root,'initial');
  await writeFile(resolve(f.root,'existing.png'),b);
  await writeFile(resolve(f.root,'new icon.png'),a);
  await unlink(resolve(f.root,'remove.png'));
  await writeFile(resolve(f.root,'note.txt'),'new');
  const stage = await previewGitStage(f.id,['existing.png','new icon.png','remove.png','note.txt']);
  assert.match(stage.diff,/Image resource: existing.png/);
  assert.match(stage.diff,/32x16/);
  assert.match(stage.diff,/SHA-256/);
  await applyGitStage(stage.proposal_id);
  const plan = await previewGitCommit(f.id,'feat: 新增應用程式圖示');
  assert.match(plan.diff,/Image resource: new icon.png/);
  assert.match(plan.diff,/After: \(deleted\)/);
  assert.match(plan.diff,/\+new/);
  assert.doesNotMatch(plan.diff,/GIT binary patch/);
  await writeFile(resolve(f.root,'existing.png'),a); // unstaged change must not alter staged review
  const result = await applyGitCommit(plan.proposal_id);
  assert.equal(command(f.root,'rev-parse','HEAD'),result.commit_sha);
  assert.equal(command(f.root,'status','--porcelain'),'M existing.png');
 } finally { await f.close(); }
});

test('image review refuses invalid formats, unknown binaries and stale previews', async () => {
 const f = await fixture();
 try {
  await writeFile(resolve(f.root,'note.txt'),'old'); await commit(f.root,'initial');
  const a = await sharp({create:{width:8,height:8,channels:3,background:'#123456'}}).png().toBuffer();
  const b = await sharp({create:{width:9,height:8,channels:3,background:'#654321'}}).png().toBuffer();
  await writeFile(resolve(f.root,'fake.png'),Buffer.from([0,1,2,3]));
  await assert.rejects(()=>previewGitStage(f.id,['fake.png']),/GIT_IMAGE_FORMAT_INVALID/);
  command(f.root,'add','fake.png');
  await assert.rejects(()=>previewGitCommit(f.id,'fix: 驗證錯誤圖示'),/GIT_IMAGE_FORMAT_INVALID/);
  command(f.root,'reset','--','fake.png'); await unlink(resolve(f.root,'fake.png'));
  await writeFile(resolve(f.root,'unknown.bin'),Buffer.from([0,1,2,3]));
  await assert.rejects(()=>previewGitStage(f.id,['unknown.bin']),/BINARY_FILE_DENIED/);
  command(f.root,'add','unknown.bin');
  await assert.rejects(()=>previewGitCommit(f.id,'fix: 驗證未知資源'),/GIT_BINARY_REVIEW_BLOCKED/);
  command(f.root,'reset','--','unknown.bin'); await unlink(resolve(f.root,'unknown.bin'));
  await writeFile(resolve(f.root,'wrong.jpg'),a);
  await assert.rejects(()=>previewGitStage(f.id,['wrong.jpg']),/GIT_IMAGE_FORMAT_INVALID/);
  await writeFile(resolve(f.root,'icon.png'),a);
  const stage = await previewGitStage(f.id,['icon.png']);
  await writeFile(resolve(f.root,'icon.png'),b);
  await assert.rejects(()=>applyGitStage(stage.proposal_id),/GIT_WORKTREE_CHANGED/);
  const next = await previewGitStage(f.id,['icon.png']); await applyGitStage(next.proposal_id);
  const plan = await previewGitCommit(f.id,'fix: 驗證圖示變更');
  await writeFile(resolve(f.root,'icon.png'),a); command(f.root,'add','icon.png');
  await assert.rejects(()=>applyGitCommit(plan.proposal_id),/GIT_STATE_CHANGED/);
 } finally { await f.close(); }
});

test('image-only review supports initial commits and leaves staged credential checks intact', async () => {
 const f = await fixture();
 try {
  const png = await sharp({create:{width:16,height:16,channels:3,background:'#123456'}}).png().toBuffer();
  await writeFile(resolve(f.root,'icon.png'),png);
  command(f.root,'add','icon.png');
  const plan = await previewGitCommit(f.id,'feat: 新增圖示');
  assert.match(plan.diff,/Image resource: icon.png/);
  // Runtime-assembled synthetic secret; never use a real token in tests.
  await writeFile(resolve(f.root,'credentials.ts'),'const token = "' + 'gh' + 'p_' + 'a'.repeat(36) + '";');
  command(f.root,'add','credentials.ts');
  await assert.rejects(()=>previewGitCommit(f.id,'fix: 驗證敏感內容'),/GIT_SECRET_REVIEW_BLOCKED/);
  command(f.root,'rm','--cached','credentials.ts');
  const next = await previewGitCommit(f.id,'feat: 新增圖示');
  await applyGitCommit(next.proposal_id);
  assert.equal(command(f.root,'ls-tree','--name-only','HEAD'),'icon.png');
 } finally { await f.close(); }
});

test('Flutter test fixtures use exact reviewed dummy values without exempting real credentials', async () => {
 const path='test/features/sync/firebase_sync_state_transport_test.dart';
 const field='apiKey';
 const literal=(value:string)=>field+': '+JSON.stringify(value)+',';
 const harmless=literal('demo-key');
 const unknown=literal('unknown-opaque-value');
 assert.equal(hasSecretText(harmless,path),false);
 assert.equal(hasSecretText(literal('test-key'),path.replaceAll('/',String.fromCharCode(92))),false);
 assert.equal(hasSecretText(harmless,'lib/firebase.dart'),true);
 assert.equal(hasSecretText(harmless,'stdin.txt'),true);
 assert.equal(hasSecretText(unknown,path),true);
 assert.equal(hasSecretText(literal('demo-key-extra'),path),true);
 assert.equal(hasSecretText(harmless+'\n'+unknown,path),true);
 const signature=['ghp','_', 'X'.repeat(36)].join('');
 assert.equal(hasSecretText(literal(signature),path),true);
 const f=await fixture();
 try {
  await mkdir(resolve(f.root,'test/features/sync'),{recursive:true});
  await writeFile(resolve(f.root,path),harmless+'\n');
  await commit(f.root,'initial');
  await writeFile(resolve(f.root,path),harmless+'\n// changed\n');
  const stage=await previewGitStage(f.id,[path]);
  await applyGitStage(stage.proposal_id);
  const plan=await previewGitCommit(f.id,'fix: 修正測試資料辨識');
  await applyGitCommit(plan.proposal_id);
  await writeFile(resolve(f.root,path),unknown+'\n');
  await assert.rejects(()=>previewGitStage(f.id,[path]),/GIT_SECRET_REVIEW_BLOCKED/);
 } finally {await f.close();}
});

test('V2 historical review is read-only, reports scope and never returns credential text',async()=>{
 const f=await fixture();
 try{
  const path='settings.yaml',label=['pass','word'].join(''),sample=['zP8','aB4','rD6','wQ1'].join('');
  await writeFile(resolve(f.root,path),label+': '+sample+'\n');
  const head=await commit(f.root,'fixture initial');
  await writeFile(resolve(f.root,path),'enabled: true\n');
  const before=command(f.root,'status','--porcelain');
  const result=await gitSecretReview(f.id,path);
  assert.equal(result.read_only,true);
  assert.equal(result.head_sha,head);
  assert.equal(result.review.scope,'HISTORICAL_ONLY');
  assert.equal(result.review.authorization_granted,false);
  assert.equal(result.review.decision,'BLOCKED');
  assert.equal(JSON.stringify(result).includes(sample),false);
  assert.equal(command(f.root,'status','--porcelain'),before);
  assert.equal(command(f.root,'rev-parse','HEAD'),head);
  await assert.rejects(()=>previewGitStage(f.id,[path]),/GIT_SECRET_REVIEW_BLOCKED/);
  await writeFile(resolve(f.root,path),label+': '+sample+'\n');
  assert.equal((await gitSecretReview(f.id,path)).review.scope,'PROPOSED_CONTENT');
  await assert.rejects(()=>gitSecretReview(f.id,'../outside'),/INVALID_GIT_PATH/);
  await assert.rejects(()=>gitSecretReview(f.id,'.env'),/SENSITIVE_FILE_DENIED/);
 }finally{await f.close();}
});

test('commit preview inspects complete staged changed blob outside the diff context',async()=>{
 const f=await fixture();
 try{
  const path='settings.yaml',label=['pass','word'].join(''),sample=['zB8','rX6','qD2','nP9'].join('');
  const original=label+': '+sample+'\n'+Array.from({length:25},(_,i)=>'setting_'+i+': false').join('\n')+'\n';
  await writeFile(resolve(f.root,path),original);await commit(f.root,'fixture initial');
  await writeFile(resolve(f.root,path),original.replace('setting_24: false','setting_24: true'));
  command(f.root,'add','--',path);
  assert.equal(command(f.root,'diff','--cached').includes(sample),false);
  await assert.rejects(()=>previewGitCommit(f.id,'fix: 驗證完整暫存內容'),/GIT_SECRET_REVIEW_BLOCKED/);
 }finally{await f.close();}
});


test('configured repository filter still requires local review in isolated CI',async()=>{
 const f=await fixture();
 try{
  await writeFile(resolve(f.root,'fixture.txt'),'initial\n');await commit(f.root,'fixture');
  command(f.root,'branch','fixture-other');
  command(f.root,'config','filter.fixture.required','true');
  const plan=await previewGitOperation(f.id,{operation:'branch_switch',name:'fixture-other'});
  await assert.rejects(()=>applyGitOperation(plan.proposal_id,f.id),/GIT_FILTERS_REQUIRE_LOCAL_REVIEW/);
  assert.equal(command(f.root,'branch','--show-current'),'main');
 }finally{await f.close();}
});
