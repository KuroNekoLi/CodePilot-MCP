import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,writeFileSync,copyFileSync,constants,chmodSync,realpathSync,readFileSync,lstatSync,readdirSync,renameSync} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {platformPaths,loadConfig,findTunnel,mcpCommand,run} from './codepilot.mjs';
import {releaseTargetMatches} from './release-lifecycle.mjs';
import {ownerAdminRequest} from './worker-native-deployment.mjs';
import {fetchApproval,readAutoPin,readAutoConfig,assertNoRecovery,releaseRoot,ensureRoot} from './runtime-auto-update.mjs';
import {resolveVersionedSupervisor} from './runtime-supervisor-bootstrap.mjs';

export const MAC_LABEL='com.codepilot.runtime-auto-v2';
export const WINDOWS_TASK='CodePilotMCP-AutoRuntimeV2';
const xml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
function validatePaths(node,script){if(!isAbsolute(node)||!isAbsolute(script)||/[\r\n\0]/.test(node+script))throw Error('AUTO_UPDATE_SCHEDULE_PATH_INVALID');}
export function macSchedule(node,script,path){
 validatePaths(node,script);
 if(typeof path!=='string'||!path||/[\r\n\0]/.test(path))throw Error('AUTO_UPDATE_SCHEDULE_PATH_INVALID');
 return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${MAC_LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string></array>
<key>StartInterval</key><integer>60</integer>
<key>RunAtLoad</key><false/>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
</dict></plist>
`;
}
export function windowsSchedule(node,script,sid,start,host,launcher){
 validatePaths(node,script);validatePaths(host,launcher);
 if([node,script,host,launcher].some(v=>/["%]/.test(v)))throw Error("AUTO_UPDATE_SCHEDULE_PATH_INVALID");
 if(!/^S-1-(?:\d+-)+\d+$/.test(sid)||!/^[0-9T:.-]+Z$/.test(start)||script.includes('"'))throw Error('AUTO_UPDATE_SCHEDULE_IDENTITY_INVALID');
 return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><TimeTrigger><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled></TimeTrigger><LogonTrigger><Enabled>true</Enabled><UserId>${xml(sid)}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="Owner"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT45M</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
<Actions Context="Owner"><Exec><Command>${xml(host)}</Command><Arguments>${xml('//B //NoLogo "'+launcher+'" "'+node+'" "'+script+'"')}</Arguments></Exec></Actions>
</Task>`;
}
function native(bin,args){
 const r=spawnSync(bin,args,{encoding:'utf8',timeout:20000,windowsHide:true,stdio:['ignore','pipe','pipe']});
 if(r.error||r.status!==0)throw Error('AUTO_UPDATE_NATIVE_PROVISION_FAILED');
 return r.stdout.trim();
}
// Existing production installation repair is intentionally owner-terminal only.
function ps(command){
 return native('powershell.exe',['-NoProfile','-NonInteractive','-Command','[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference="Stop"; '+command]);
}
function psLiteral(value){return "'"+String(value).replace(/'/g,"''")+"'";}
function taskInfo(){
 return JSON.parse(ps('$t=Get-ScheduledTask -TaskName '+psLiteral(WINDOWS_TASK)+' -TaskPath "\\"; $u=$t.Principal.UserId; if($u -notmatch "^S-1-"){ $u=([System.Security.Principal.NTAccount]$u).Translate([System.Security.Principal.SecurityIdentifier]).Value }; [pscustomobject]@{state=$t.State.ToString();sid=$u;logon=$t.Principal.LogonType.ToString();level=$t.Principal.RunLevel.ToString();multiple=$t.Settings.MultipleInstances.ToString();actions=@($t.Actions|Select-Object Execute,Arguments);intervals=@($t.Triggers|ForEach-Object {$_.Repetition.Interval});triggers=@($t.Triggers|ForEach-Object {$x=$_;$v=$x.UserId;if($v -and $v -notmatch "^S-1-"){$v=([System.Security.Principal.NTAccount]$v).Translate([System.Security.Principal.SecurityIdentifier]).Value};[pscustomobject]@{type=$x.CimClass.CimClassName;enabled=$x.Enabled;interval=$x.Repetition.Interval;user=$v}})}|ConvertTo-Json -Compress -Depth 4'));
}
export function validateRepairTask(task,{sid,executable,args,disabled=false}){
 const action=task.actions?.[0];
 if(task.sid!==sid||task.logon!=='Interactive'||task.level!=='Limited'||task.multiple!=='IgnoreNew'||task.actions?.length!==1||task.intervals?.length!==1||task.intervals[0]!=='PT1M'||String(action?.Execute).toLowerCase()!==executable.toLowerCase()||action?.Arguments!==args)throw Error('AUTO_UPDATE_EXISTING_TASK_REVIEW_REQUIRED');
 if(disabled?task.state!=='Disabled':task.state!=='Ready')throw Error('AUTO_UPDATE_TASK_NOT_QUIESCENT');
}
function assertNoUpdaterProcesses(){
 // Only inspect names and count. Never surface process command lines.
 const count=ps('$self='+process.pid+'; @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {$_.ProcessId -ne $self -and $_.Name -match "^(node|wscript|cscript|cmd|git|ssh)(\\.exe)?$" -and $_.CommandLine -match "runtime-auto-update|update-v2-auto|update-windows-runtime|maintenance-supervisor|worker-native-deployment"}).Count');
 if(count!=='0')throw Error('AUTO_UPDATE_PROCESS_REVIEW_REQUIRED');
}
export function validateLegacyLock(dir,allow){
 const path=join(dir,'automatic-runtime-update.lock');
 if(!existsSync(path))return false;
 const st=lstatSync(path);
 // Old versions published an empty directory. Do not treat unknown or new
 // lock generations as recoverable just because a process is absent.
 if(!allow||!st.isDirectory()||st.isSymbolicLink()||readdirSync(path).length!==0)throw Error('AUTO_UPDATE_LEGACY_LOCK_REVIEW_REQUIRED');
 return true;
}
async function repairWindows({dir,root,script,launcher,schedule,pin,request,allowLegacy}){
 const sid=ps('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
 const host=join(process.env.SystemRoot||process.env.WINDIR||'C:/Windows','System32','wscript.exe');
 const node=process.execPath,oldArgs='"'+script+'"',newArgs='//B //NoLogo "'+launcher+'" "'+node+'" "'+script+'"';
 // Reuse path and identity validation from the fresh installer.
 windowsSchedule(node,script,sid,new Date(Date.now()+120000).toISOString(),host,launcher);
 if(!existsSync(host)||existsSync(launcher))throw Error('AUTO_UPDATE_EXISTING_INSTALL_REVIEW_REQUIRED');
 for(const file of [script,schedule]){const st=lstatSync(file);if(!st.isFile()||st.isSymbolicLink())throw Error('AUTO_UPDATE_EXISTING_INSTALL_REVIEW_REQUIRED');}
 validateRepairTask(taskInfo(),{sid,executable:node,args:oldArgs});
 assertNoUpdaterProcesses();
 assertNoRecovery(dir);
 validateLegacyLock(dir,allowLegacy);
 // A disabled task cannot acquire another lease during repair. Never stop
 // a running task; if state/process evidence changes, leave it for review.
 const task=' -TaskName '+psLiteral(WINDOWS_TASK)+' -TaskPath "\\"';
 ps('Disable-ScheduledTask'+task+' | Out-Null');
 validateRepairTask(taskInfo(),{sid,executable:node,args:oldArgs,disabled:true});
 assertNoUpdaterProcesses();
 assertNoRecovery(dir);
 const legacy=validateLegacyLock(dir,allowLegacy);
 const central=await request({method:'GET',path:'/api/v2/maintenance/status'});
 if(central?.maintenance_protocol!==2||central.global?.admission!=='OPEN'||fetchApproval()!==pin.commit)throw Error('AUTO_UPDATE_CUTOVER_INCOMPLETE');
 validateRepairTask(taskInfo(),{sid,executable:node,args:oldArgs,disabled:true});
 assertNoUpdaterProcesses();assertNoRecovery(dir);validateLegacyLock(dir,allowLegacy);
 const backup=join(dir,'auto-update-repair-'+randomUUID());mkdirSync(backup,{mode:0o700});
 copyFileSync(script,join(backup,'runtime-auto-update.mjs'),constants.COPYFILE_EXCL);
 copyFileSync(schedule,join(backup,WINDOWS_TASK+'.xml'),constants.COPYFILE_EXCL);
 const exportXml=()=>Buffer.concat([Buffer.from([255,254]),Buffer.from(ps('Export-ScheduledTask'+task),'utf16le')]);
 writeFileSync(join(backup,'registered-task.xml'),exportXml(),{flag:'wx'});
 if(legacy)renameSync(join(dir,'automatic-runtime-update.lock'),join(backup,'legacy-lock'));
 const temp=script+'.'+randomUUID();
 copyFileSync(join(root,'scripts','runtime-supervisor-bootstrap.mjs'),temp,constants.COPYFILE_EXCL);
 renameSync(temp,script);
 copyFileSync(join(root,'scripts','runtime-auto-update-launcher.vbs'),launcher,constants.COPYFILE_EXCL);
 ps('$a=New-ScheduledTaskAction -Execute '+psLiteral(host)+' -Argument '+psLiteral(newArgs)+'; Set-ScheduledTask'+task+' -Action $a | Out-Null');
 validateRepairTask(taskInfo(),{sid,executable:host,args:newArgs,disabled:true});
 // Export the final enabled task after reenabling; fail closed on errors.
 ps('Enable-ScheduledTask'+task+' | Out-Null');
 try{
  const tmp=schedule+'.'+randomUUID();writeFileSync(tmp,exportXml(),{flag:'wx'});renameSync(tmp,schedule);
 }catch(e){ps('Disable-ScheduledTask'+task+' | Out-Null');throw e;}
 console.log(JSON.stringify({state:'REPAIRED',revision:pin.commit,interval_seconds:60,legacy_lock_archived:legacy,scope:'current_os_user'}));
}

// Migrate the already installed silent V2 task in-place, with an exact owner
// identity and action match. The stable scheduled filename does not change.
async function migrateWindowsV3({dir,root,script,launcher,schedule,pin,request,verifyRelease,verifyActiveTarget,approved,recovery=false}){
 const sid=ps('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
 const host=join(process.env.SystemRoot||process.env.WINDIR||'C:/Windows','System32','wscript.exe');
 const node=process.execPath,args='//B //NoLogo "'+launcher+'" "'+node+'" "'+script+'"';
 const task=' -TaskName '+psLiteral(WINDOWS_TASK)+' -TaskPath "\\"';
 const source=join(root,'scripts','runtime-supervisor-bootstrap.mjs');
 const validateExisting=(task,disabled=false)=>{
  const expected={sid,executable:host,args,disabled};
  if(task.triggers?.length===2||recovery)return validateV3Task(task,expected);
  return validateRepairTask(task,expected);
 };
 const exportXml=()=>Buffer.concat([Buffer.from([255,254]),Buffer.from(ps('Export-ScheduledTask'+task),'utf16le')]);
 const plan=windowsSchedule(node,script,sid,new Date(Date.now()+120000).toISOString(),host,launcher);
 for(const p of [script,launcher,schedule,source]){
  const st=lstatSync(p);
  if(!st.isFile()||st.isSymbolicLink())throw Error('AUTO_UPDATE_EXISTING_INSTALL_REVIEW_REQUIRED');
 }
 if(!readFileSync(join(root,'scripts','runtime-auto-update.mjs'),'utf8').includes('export const SUPERVISOR_BOOTSTRAP_PROTOCOL=1;'))throw Error('AUTO_UPDATE_SUPERVISOR_PROTOCOL_UNSUPPORTED');
 if(readFileSync(launcher,'utf8')!==readFileSync(join(root,'scripts','runtime-auto-update-launcher.vbs'),'utf8'))throw Error('AUTO_UPDATE_EXISTING_INSTALL_REVIEW_REQUIRED');
 validateExisting(taskInfo());
 verifyRelease();verifyActiveTarget();
 assertNoUpdaterProcesses();assertNoRecovery(dir);
 if(existsSync(join(dir,'automatic-runtime-update.lock')))throw Error('AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE');
 const backup=join(dir,'supervisor-v3-migration-'+randomUUID());
 mkdirSync(backup,{mode:0o700});
 const oldScript=join(backup,'runtime-auto-update.mjs'),oldSchedule=join(backup,'schedule.xml'),oldTask=join(backup,'registered-task.xml'),newTask=join(backup,'v3-task.xml');
 copyFileSync(script,oldScript,constants.COPYFILE_EXCL);
 copyFileSync(schedule,oldSchedule,constants.COPYFILE_EXCL);
 writeFileSync(oldTask,exportXml(),{flag:'wx'});
 writeFileSync(newTask,Buffer.concat([Buffer.from([255,254]),Buffer.from(plan,'utf16le')]),{flag:'wx'});
 let disabled=false,changed=false;
 const replace=(from,to)=>{const temp=to+'.'+randomUUID();copyFileSync(from,temp,constants.COPYFILE_EXCL);renameSync(temp,to);};
 try{
  ps('Disable-ScheduledTask'+task+' | Out-Null');disabled=true;
  validateExisting(taskInfo(),true);
  assertNoUpdaterProcesses();assertNoRecovery(dir);
  if(existsSync(join(dir,'automatic-runtime-update.lock')))throw Error('AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE');
  const central=await request({method:'GET',path:'/api/v2/maintenance/status'});
  if(central?.maintenance_protocol!==2||central.global?.admission!=='OPEN'||(recovery&&central.central_leases?.drained!==true))throw Error('AUTO_UPDATE_CUTOVER_INCOMPLETE');
  verifyRelease();verifyActiveTarget();
  validateExisting(taskInfo(),true);
  assertNoUpdaterProcesses();assertNoRecovery(dir);
  if(existsSync(join(dir,'automatic-runtime-update.lock')))throw Error('AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE');
  changed=true;
  replace(source,script);
  // Register the replacement disabled, so it cannot race the file migration.
  ps('$xml=[IO.File]::ReadAllText('+psLiteral(newTask)+').Replace("<Enabled>true</Enabled></Settings>","<Enabled>false</Enabled></Settings>"); Register-ScheduledTask'+task+' -Xml $xml -Force | Out-Null');
  const observed=taskInfo();
  validateV3Task(observed,{sid,executable:host,args,disabled:true});
  if(readFileSync(script,'utf8')!==readFileSync(source,'utf8'))throw Error('AUTO_UPDATE_BOOTSTRAP_COPY_UNVERIFIED');
  ps('Enable-ScheduledTask'+task+' | Out-Null');disabled=false;
  // A login/interval trigger may already have started the new task.
  validateV3Task(taskInfo(),{sid,executable:host,args,allowRunning:true});
  const temp=schedule+'.'+randomUUID();writeFileSync(temp,exportXml(),{flag:'wx'});renameSync(temp,schedule);
  console.log(JSON.stringify({state:recovery?'BOOTSTRAP_RECOVERED':'MIGRATED_V3',revision:pin.commit,approved_revision:approved,interval_seconds:60,backup}));
 }catch(e){
  if(changed){
   // Do not restore files beneath an executing supervisor.
   if(!disabled||taskInfo().state!=='Disabled')throw Error('AUTO_UPDATE_MIGRATION_REVIEW_REQUIRED');
   assertNoUpdaterProcesses();assertNoRecovery(dir);
   if(existsSync(join(dir,'automatic-runtime-update.lock')))throw Error('AUTO_UPDATE_MIGRATION_REVIEW_REQUIRED');
   replace(oldScript,script);replace(oldSchedule,schedule);
   ps('$xml=[IO.File]::ReadAllText('+psLiteral(oldTask)+'); Register-ScheduledTask'+task+' -Xml $xml -Force | Out-Null');
   disabled=false;
  }
  if(disabled)ps('Enable-ScheduledTask'+task+' | Out-Null');
  throw e;
 }
}
export function validateV3Task(task,{sid,executable,args,disabled=false,allowRunning=false}){
 const action=task.actions?.[0];
 const triggers=task.triggers;
 if(task.sid!==sid||task.logon!=='Interactive'||task.level!=='Limited'||task.multiple!=='IgnoreNew'||task.actions?.length!==1||String(action?.Execute).toLowerCase()!==executable.toLowerCase()||action?.Arguments!==args||
  !Array.isArray(triggers)||triggers.length!==2||triggers.filter(t=>t.type==='MSFT_TaskTimeTrigger'&&t.enabled===true&&t.interval==='PT1M').length!==1||triggers.filter(t=>t.type==='MSFT_TaskLogonTrigger'&&t.enabled===true&&t.user===sid).length!==1)throw Error('AUTO_UPDATE_V3_TASK_REVIEW_REQUIRED');
 if(disabled?task.state!=='Disabled':task.state!=='Ready'&&!(allowRunning&&task.state==='Running'))throw Error('AUTO_UPDATE_TASK_NOT_QUIESCENT');
}

async function main(){
 if(!['win32','darwin'].includes(process.platform)||!process.stdin.isTTY||!process.stdout.isTTY)throw Error('AUTO_UPDATE_REQUIRES_INDEPENDENT_OWNER_TERMINAL');
 const args=process.argv.slice(2);
 const recovery=process.platform==='win32'&&args.length===1&&args[0]==='--recover-windows-bootstrap';
 const migrate=process.platform==='win32'&&args.length===1&&(args[0]==='--migrate-windows-v3'||recovery);
 const repair=process.platform==='win32'&&args[0]==='--repair-windows'&&(args.length===1||args.length===2&&args[1]==='--recover-legacy-lock');
 if(!repair&&!migrate&&(args.length!==5||args[0]!=='--install'||args[1]!=='--ssh-target'||args[3]!=='--ssh-identity'||!(/^[a-z_][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/).test(args[2])||!isAbsolute(args[4])||!existsSync(args[4])))throw Error('AUTO_UPDATE_INSTALL_ARGUMENTS_INVALID');
 const paths=platformPaths(),dir=paths.configDir,pin=readAutoPin(dir),root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
 const approved=fetchApproval();
 const currentRoot=recovery?releaseRoot(pin.commit):root;
 const verifyRelease=()=>{
  if(fetchApproval()!==approved||readAutoPin(dir).commit!==pin.commit)throw Error('AUTO_UPDATE_APPROVAL_CHANGED');
  ensureRoot(root,recovery?approved:pin.commit);
  if(!recovery){if(approved!==pin.commit)throw Error('AUTO_UPDATE_CURRENT_RELEASE_NOT_APPROVED');return;}
  // Explicit owner recovery only: validate the current pinned installation and the exact approved successor.
  const selected=resolveVersionedSupervisor();
  if(selected.revision!==pin.commit||realpathSync(selected.root)!==realpathSync(currentRoot))throw Error('AUTO_UPDATE_RUNTIME_NOT_VERIFIED');
  ensureRoot(currentRoot,pin.commit);
  run('git',['merge-base','--is-ancestor',pin.commit,approved],{cwd:root,capture:true});
  const entry='scripts/runtime-supervisor-bootstrap.mjs';
  const g=a=>run('git',a,{cwd:root,capture:true}).trim();
  const expected=g(['rev-parse','HEAD:0.1.0/CodePilot_MCP_Mac_Setup/'+entry]);
  if(g(['ls-files','--error-unmatch',entry])!==entry||g(['hash-object','--no-filters',entry])!==expected)throw Error('AUTO_UPDATE_BOOTSTRAP_SOURCE_UNVERIFIED');
 };
 verifyRelease();
 assertNoRecovery(dir);
 const config=loadConfig(paths),alias=config.alias||paths.alias,tunnel=findTunnel(config);
 const verifyActiveTarget=()=>{
  const status=JSON.parse(run(tunnel,['runtimes','status',alias,'--json'],{capture:true,timeout:15000}));
  if(!releaseTargetMatches(status,config.tunnelId,alias,mcpCommand(process.execPath,join(currentRoot,'scripts','codepilot.mjs'))))throw Error('AUTO_UPDATE_RUNTIME_NOT_VERIFIED');
 };
 verifyActiveTarget();
 const owner=repair||migrate?readAutoConfig(dir):{schema:1,enabled:true,ssh_target:args[2],ssh_identity:args[4]};
 const request=ownerAdminRequest({CODEPILOT_RELEASE_DRAIN_SSH_TARGET:owner.ssh_target,CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:owner.ssh_identity});
 const central=await request({method:'GET',path:'/api/v2/maintenance/status'});
 if(central?.maintenance_protocol!==2||central.global?.admission!=='OPEN')throw Error('AUTO_UPDATE_CUTOVER_INCOMPLETE');
 const configFile=join(dir,'automatic-runtime-update.json'),script=join(dir,'runtime-auto-update.mjs');
 const launcher=join(dir,'runtime-auto-update-launcher.vbs');
 const schedule=process.platform==='darwin'?join(homedir(),'Library','LaunchAgents',MAC_LABEL+'.plist'):join(dir,WINDOWS_TASK+'.xml');
 if(repair)return repairWindows({dir,root,script,launcher,schedule,pin,request,allowLegacy:args[1]==='--recover-legacy-lock'});
 if(migrate)return migrateWindowsV3({dir,root,script,launcher,schedule,pin,request,verifyRelease,verifyActiveTarget,approved,recovery});
 if([configFile,script,schedule,...(process.platform==='win32'?[launcher]:[])].some(existsSync))throw Error('AUTO_UPDATE_EXISTING_INSTALL_REVIEW_REQUIRED');
 let data;
 if(process.platform==='darwin'){
  native('/bin/launchctl',['print','gui/'+process.getuid()]);
  const path=(process.env.PATH??'').split(':').filter(isAbsolute).join(':');
  data=macSchedule(process.execPath,script,path);
 }else{
  const sid=native('powershell.exe',['-NoProfile','-NonInteractive','-Command','[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value']);
  const host=join(process.env.SystemRoot||process.env.WINDIR||'C:/Windows','System32','wscript.exe');
  if(!existsSync(host))throw Error('AUTO_UPDATE_SILENT_HOST_UNAVAILABLE');
  data=windowsSchedule(process.execPath,script,sid,new Date(Date.now()+120000).toISOString(),host,launcher);
 }
 mkdirSync(dir,{recursive:true,mode:0o700});mkdirSync(resolve(schedule,'..'),{recursive:true,mode:0o700});
 copyFileSync(join(root,'scripts',process.platform==='win32'?'runtime-supervisor-bootstrap.mjs':'runtime-auto-update.mjs'),script,constants.COPYFILE_EXCL);
 if(process.platform==='darwin'){chmodSync(script,0o600);copyFileSync(join(root,'scripts','runtime-supervisor-state.mjs'),join(dir,'runtime-supervisor-state.mjs'),constants.COPYFILE_EXCL);}
 else copyFileSync(join(root,'scripts','runtime-auto-update-launcher.vbs'),launcher,constants.COPYFILE_EXCL);
 writeFileSync(configFile,JSON.stringify(owner,null,2)+'\n',{flag:'wx',mode:0o600});
 writeFileSync(schedule,process.platform==='darwin'?data:Buffer.concat([Buffer.from([255,254]),Buffer.from(data,'utf16le')]),{flag:'wx',mode:0o600});
 // Never overwrite an existing scheduler job; ambiguous failure requires owner review.
 if(process.platform==='darwin'){
  native('/usr/bin/plutil',['-lint',schedule]);
  native('/bin/launchctl',['bootstrap','gui/'+process.getuid(),schedule]);
 }else native('schtasks.exe',['/Create','/TN',WINDOWS_TASK,'/XML',schedule]);
 console.log(JSON.stringify({state:'INSTALLED',revision:pin.commit,interval_seconds:60,scope:'current_os_user'}));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'AUTO_UPDATE_PROVISIONING_REVIEW_REQUIRED');process.exitCode=1;});
