import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,open,rm} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {getDataDirectory} from '../storage.js';
import {requireProjectWriteAccess,getApprovedProject} from '../workspace/registry.js';
import {JetBrainsReadAdapter} from '../adapters/jetbrains.js';
import {scopedRunAllowed} from '../adapters/run-permissions.js';
import {saveIdeSession,refreshIdeSession} from '../adapters/ide-sessions.js';
type Job={job_id:string;project_id:string;configuration_name:string;status:'running'|'completed'|'failed'|'unknown_or_running';started_at:string;ended_at?:string;result?:unknown;error?:string};
function file(id:string){if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('BENCHMARK_JOB_INVALID');return resolve(getDataDirectory(),'ide-benchmarks',id+'.json');}
async function save(job:Job){const path=file(job.job_id);await mkdir(dirname(path),{recursive:true,mode:0o700});const temp=path+'.'+randomUUID();await writeFile(temp,JSON.stringify(job),{mode:0o600,flag:'wx'});await rename(temp,path);}
export async function getIdeBenchmark(project:string,id:string){
 await getApprovedProject(project);const job=JSON.parse(await readFile(file(id),'utf8')) as Job;if(job.project_id!==project)throw new Error('BENCHMARK_PROJECT_MISMATCH');
 if(job.status==='unknown_or_running'&&job.result&&typeof job.result==='object'&&'session_id' in job.result){
  const refreshed=await refreshIdeSession(project,String(job.result.session_id));if(refreshed.exit_code!==undefined){job.status=refreshed.exit_code===0?'completed':'failed';job.ended_at=new Date().toISOString();job.result={...job.result,...refreshed,observed_elapsed_ms:Date.now()-Date.parse(job.started_at),timing_complete:true,timing_scope:'observed_until_console_exit'};await save(job);const lock=resolve(getDataDirectory(),'ide-benchmarks',project+'.lock');if(await readFile(lock,'utf8').catch(()=>null)===job.job_id)await rm(lock,{force:true});}
 }
 return job;
}
/** The tool responds before waiting for the IDE, avoiding the Tunnel request's shorter timeout. */
type Adapter=Pick<JetBrainsReadAdapter,'callRead'|'callExecution'|'close'>;
export async function startIdeBenchmark(project:string,timeout=120000,connect:(project:string)=>Promise<Adapter>=JetBrainsReadAdapter.connect){
 await requireProjectWriteAccess(project);const name='build:esbuild';if(!scopedRunAllowed(project,name))throw new Error('JETBRAINS_RUN_CONFIGURATION_NOT_AUTHORIZED');
 const lockPath=resolve(getDataDirectory(),'ide-benchmarks',project+'.lock');await mkdir(dirname(lockPath),{recursive:true,mode:0o700});const lock=await open(lockPath,'wx',0o600).catch(()=>{throw new Error('BENCHMARK_ALREADY_RUNNING');});
 let adapter:Adapter;
 try{adapter=await connect(project);const configs=await adapter.callRead('get_run_configurations',{}) as {configurations?:Array<{name?:string}>};if(!configs?.configurations?.some(c=>c.name===name)){await adapter.close();throw new Error('JETBRAINS_RUN_CONFIGURATION_NOT_FOUND');}}
 catch(e){await lock.close();await rm(lockPath,{force:true});throw e;}
 const job:Job={job_id:randomUUID(),project_id:project,configuration_name:name,status:'running',started_at:new Date().toISOString()};
 try{await save(job);await lock.writeFile(job.job_id);}catch(e){await adapter.close();await lock.close();await rm(lockPath,{force:true});throw e;}
 void (async()=>{
 try{const raw=await adapter.callExecution('execute_run_configuration',{configurationName:name,waitForExit:true,timeout});const result=await saveIdeSession(project,name,'Run',raw,job.started_at);job.result=result;job.status=result.exit_code===undefined?'unknown_or_running':result.exit_code===0?'completed':'failed';}
 catch(e){job.status='unknown_or_running';job.error=e instanceof Error&&/^JETBRAINS_[A-Z_]+$/.test(e.message)?e.message:'IDE_EXECUTION_FAILED_CHECK_CONSOLE';}
 finally{if(job.status==='completed'||job.status==='failed')job.ended_at=new Date().toISOString();await save(job).catch(()=>{});await adapter.close().catch(()=>{});await lock.close();if(job.status!=='unknown_or_running')await rm(lockPath,{force:true});}
 })();return job;
}
