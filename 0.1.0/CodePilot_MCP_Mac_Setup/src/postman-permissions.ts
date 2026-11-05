import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {getDataDirectory} from './storage.js';
type Policy={version:1;project_id:string;account_id:string;always_allow:boolean;updated_at:string};
function path(project:string,account:string){if(!/^[\w-]{1,100}$/.test(project)||!/^\d+$/.test(account))throw new Error('POSTMAN_PERMISSION_SCOPE_INVALID');return resolve(getDataDirectory(),'postman-permissions',`${project}-${account}.json`);}
export async function allowsPostman(project:string,account:string){try{const value=JSON.parse(await readFile(path(project,account),'utf8')) as Policy;return value.version===1&&value.project_id===project&&value.account_id===account&&value.always_allow===true;}catch{return false;}}
export async function setPostmanPermission(project:string,account:string,allow:boolean){const target=path(project,account);await mkdir(resolve(target,'..'),{recursive:true,mode:0o700});const temp=target+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify({version:1,project_id:project,account_id:account,always_allow:allow,updated_at:new Date().toISOString()}),{mode:0o600,flag:'wx'});await rename(temp,target);}
