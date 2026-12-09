import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,writeFileSync,copyFileSync,constants,chmodSync,realpathSync,readFileSync} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {platformPaths,loadConfig,findTunnel,mcpCommand,run} from './codepilot.mjs';
import {releaseTargetMatches} from './release-lifecycle.mjs';
import {ownerAdminRequest} from './worker-native-deployment.mjs';
import {fetchApproval,readAutoPin,assertNoRecovery,releaseRoot,ensureRoot} from './runtime-auto-update.mjs';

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
export function windowsSchedule(node,script,sid,start){
 validatePaths(node,script);
 if(!/^S-1-(?:\d+-)+\d+$/.test(sid)||!/^[0-9T:.-]+Z$/.test(start)||script.includes('"'))throw Error('AUTO_UPDATE_SCHEDULE_IDENTITY_INVALID');
 return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><TimeTrigger><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>
<Principals><Principal id="Owner"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT45M</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
<Actions Context="Owner"><Exec><Command>${xml(node)}</Command><Arguments>${xml('"'+script+'"')}</Arguments></Exec></Actions>
</Task>`;
}
function native(bin,args){
 const r=spawnSync(bin,args,{encoding:'utf8',timeout:20000,windowsHide:true,stdio:['ignore','pipe','pipe']});
 if(r.error||r.status!==0)throw Error('AUTO_UPDATE_NATIVE_PROVISION_FAILED');
 return r.stdout.trim();
}
async function main(){
 if(!['win32','darwin'].includes(process.platform)||!process.stdin.isTTY||!process.stdout.isTTY)throw Error('AUTO_UPDATE_REQUIRES_INDEPENDENT_OWNER_TERMINAL');
 const args=process.argv.slice(2);
 if(args.length!==5||args[0]!=='--install'||args[1]!=='--ssh-target'||args[3]!=='--ssh-identity'||!(/^[a-z_][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/).test(args[2])||!isAbsolute(args[4])||!existsSync(args[4]))throw Error('AUTO_UPDATE_INSTALL_ARGUMENTS_INVALID');
 const paths=platformPaths(),dir=paths.configDir,pin=readAutoPin(dir),root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
 ensureRoot(root,pin.commit);
 if(fetchApproval()!==pin.commit)throw Error('AUTO_UPDATE_CURRENT_RELEASE_NOT_APPROVED');
 assertNoRecovery(dir);
 const config=loadConfig(paths),alias=config.alias||paths.alias,tunnel=findTunnel(config);
 const status=JSON.parse(run(tunnel,['runtimes','status',alias,'--json'],{capture:true,timeout:15000}));
 if(!releaseTargetMatches(status,config.tunnelId,alias,mcpCommand(process.execPath,join(root,'scripts','codepilot.mjs'))))throw Error('AUTO_UPDATE_RUNTIME_NOT_VERIFIED');
 const owner={schema:1,enabled:true,ssh_target:args[2],ssh_identity:args[4]};
 const request=ownerAdminRequest({CODEPILOT_RELEASE_DRAIN_SSH_TARGET:owner.ssh_target,CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:owner.ssh_identity});
 const central=await request({method:'GET',path:'/api/v2/maintenance/status'});
 if(central?.maintenance_protocol!==2||central.global?.admission!=='OPEN')throw Error('AUTO_UPDATE_CUTOVER_INCOMPLETE');
 const configFile=join(dir,'automatic-runtime-update.json'),script=join(dir,'runtime-auto-update.mjs');
 const schedule=process.platform==='darwin'?join(homedir(),'Library','LaunchAgents',MAC_LABEL+'.plist'):join(dir,WINDOWS_TASK+'.xml');
 if([configFile,script,schedule].some(existsSync))throw Error('AUTO_UPDATE_EXISTING_INSTALL_REVIEW_REQUIRED');
 let data;
 if(process.platform==='darwin'){
  native('/bin/launchctl',['print','gui/'+process.getuid()]);
  const path=(process.env.PATH??'').split(':').filter(isAbsolute).join(':');
  data=macSchedule(process.execPath,script,path);
 }else{
  const sid=native('powershell.exe',['-NoProfile','-NonInteractive','-Command','[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value']);
  data=windowsSchedule(process.execPath,script,sid,new Date(Date.now()+120000).toISOString());
 }
 mkdirSync(dir,{recursive:true,mode:0o700});mkdirSync(resolve(schedule,'..'),{recursive:true,mode:0o700});
 copyFileSync(join(root,'scripts','runtime-auto-update.mjs'),script,constants.COPYFILE_EXCL);
 if(process.platform==='darwin')chmodSync(script,0o600);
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
