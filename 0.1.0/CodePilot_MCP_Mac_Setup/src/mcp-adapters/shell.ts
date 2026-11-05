import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {getDefaultEnvironment} from '@modelcontextprotocol/client/stdio';
import {loadRegistry} from './config.js';import {validateArgs,type AdapterManager} from './manager.js';import {forwardResult} from './forward.js';
const exec=promisify(execFile);
export async function runShell(manager:AdapterManager,project:string,sessionId:string,id:string,args:string[]=[],signal?:AbortSignal){
 const session=await manager.sessions.require(project,sessionId,'interactive');
 const command=(await loadRegistry()).shell_commands[id];if(!command)throw new Error('MCP_SHELL_COMMAND_NOT_REGISTERED');
 if(args.length>60||args.some(a=>a.length>2000||/[\x00\r\n]/.test(a)))throw new Error('MCP_SHELL_ARGUMENTS_INVALID');validateArgs(command.arguments_schema,{args});
 const combined=signal?AbortSignal.any([signal,session.abort.signal]):session.abort.signal;
 let stdout='',stderr='',exit_code=0;
 try{const result=await exec(command.command,[...command.fixed_args,...args],{cwd:session.root,env:getDefaultEnvironment(),timeout:command.timeout_ms,maxBuffer:128000,signal:combined,windowsHide:true});stdout=result.stdout;stderr=result.stderr;}
 catch(error){const e=error as {stdout?:string;stderr?:string;code?:number;killed?:boolean};if(combined.aborted)throw new Error('MCP_CALL_CANCELLED');if(e.killed)throw new Error('MCP_SHELL_TIMEOUT');if(typeof e.code!=='number')throw new Error('MCP_SHELL_FAILED');stdout=e.stdout??'';stderr=e.stderr??'';exit_code=e.code;}
 await manager.sessions.require(project,sessionId,'interactive');await manager.audit(project,'computer_shell_call',{command_id:id,exit_code});
 return forwardResult({content:[{type:'text',text:JSON.stringify({command_id:id,stdout,stderr,exit_code})}],structuredContent:{command_id:id,stdout,stderr,exit_code},isError:exit_code!==0});
}
