/** Compatibility facade: there is no independent Postman Always Allow store. */
import {centralTrust} from './trust/manager.js';
import {getProjectMetadata} from './workspace/registry.js';
export async function allowsPostman(project:string,account:string){const metadata=await getProjectMetadata(project);const state=centralTrust.state();if(state.mode!=='full')return false;return centralTrust.decision({project:metadata,domain:'postman',operation:'postman_permission',effect:'write',account_id:account}).decision==='allow';}
export async function setPostmanPermission(_project:string,_account:string,allow:boolean){if(allow)throw Error('TRUST_LOCAL_UI_REQUIRED');centralTrust.revoke();}
