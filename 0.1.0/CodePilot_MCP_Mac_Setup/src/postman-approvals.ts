import {centralTrust} from "./trust/manager.js";
import { allowsPostman } from "./postman-permissions.js";
import { randomUUID } from 'node:crypto';

const recoverableCodes=new Set(['POSTMAN_REQUEST_VERIFY_FAILED','POSTMAN_REMOTE_FIELD_CONFLICT','POSTMAN_CREATE_VERIFY_AMBIGUOUS','GBP_COLLECTION_CHANGED_REPREVIEW','GBP_REFERENCE_CHANGED_REPREVIEW','GBP_SOURCE_CHANGED_REANALYZE']);
const preserveSafeError=(error:unknown)=>error instanceof Error&&recoverableCodes.has(error.message);

type Pending = { account_id?:string; project_id:string; summary:unknown; execute:()=>Promise<unknown>; expires:number;revision:number };
/** Secrets and execution callbacks stay in RAM; a restart requires a new preview. */
export class PostmanApprovalQueue {
 private readonly pending=new Map<string,Pending>();
 constructor(private readonly now=Date.now){}
 request(project_id:string,summary:unknown,execute:()=>Promise<unknown>,accountId?:string){
  for(const [id,p] of this.pending)if(p.expires<=this.now())this.pending.delete(id);
  if(this.pending.size>=100)throw new Error('POSTMAN_APPROVAL_QUEUE_FULL');
  const approval_request_id=randomUUID();this.pending.set(approval_request_id,{...(accountId?{account_id:accountId}:{}),project_id,summary,execute,expires:this.now()+600000,revision:centralTrust.assertRunning().revision});
  return {ok:true,status:'pending_approval',ui:{required:true},next_action:{tool:'postman_approval_show',arguments:{project_id,approval_request_id}},data:{approval_request_id,project_id,summary,can_remember:false,account_id:accountId??null,expires_in_seconds:600},message:'MUST call next_action.tool with next_action.arguments to display the Postman approval card, then wait for the person to choose Allow or Deny. Review the Postman approval card and choose Allow or Deny. No remote change has occurred. Do not request CLI approval.'};
 }
 show(project:string,id:string){
  const pending=this.pending.get(id);if(!pending||pending.project_id!==project)throw new Error('POSTMAN_APPROVAL_NOT_PENDING');
  if(pending.expires<=this.now())throw new Error('POSTMAN_APPROVAL_EXPIRED');
  return {ok:true,status:'pending_approval',data:{approval_request_id:id,project_id:project,summary:pending.summary,can_remember:false,account_id:pending.account_id??null,expires_in_seconds:Math.max(0,Math.floor((pending.expires-this.now())/1000))},message:'This only redisplays the existing pending card. It does not approve, renew or execute the operation.'};
 }
 async requestWithPolicy(project:string,account:string|undefined,summary:unknown,execute:()=>Promise<unknown>,record:(project:string,event:string,payload:unknown)=>Promise<void>){
  if(centralTrust.state().mode==='full'){
   if(!account)throw new Error('TRUST_SERVICE_ACCOUNT_NOT_GRANTED');
   await allowsPostman(project,account);
   await record(project,'postman_always_allow_used',{account_id:account});
   try{const data=await execute();await record(project,'postman_auto_write_succeeded',{account_id:account});return {ok:true,status:'applied',approval_mode:'full_trust',ui:{required:false},data};}
   catch(error){await record(project,'postman_auto_write_failed',{account_id:account,...(preserveSafeError(error)?{code:(error as Error).message}:{})});if(preserveSafeError(error))throw error;throw new Error('POSTMAN_AUTO_WRITE_FAILED_REVIEW_REMOTE_STATE');}
  }
  return this.request(project,summary,execute,account);
 }
 async decide(id:string,decision:'approve'|'deny',record:(project:string,event:string,payload:unknown)=>Promise<void>,remember=false){
  const pending=this.pending.get(id);if(!pending)throw new Error('POSTMAN_APPROVAL_NOT_PENDING');
  this.pending.delete(id); // Claim before awaiting: duplicate clicks cannot execute twice.
  if(pending.expires<=this.now())throw new Error('POSTMAN_APPROVAL_EXPIRED');
  await record(pending.project_id,'postman_approval_decision',{approval_request_id:id,decision});
  if(remember&&decision==='approve')throw new Error('TRUST_LOCAL_UI_REQUIRED');
  if(pending.revision!==centralTrust.assertRunning().revision)throw new Error('TRUST_AUTHORIZATION_CHANGED');
  if(decision==='deny')return {ok:true,status:'denied',approval_request_id:id};
  try{const data=await pending.execute();await record(pending.project_id,'postman_approval_succeeded',{approval_request_id:id});return {ok:true,status:'applied',approval_request_id:id,data};}
  catch(error){await record(pending.project_id,'postman_approval_failed',{approval_request_id:id,...(preserveSafeError(error)?{code:(error as Error).message}:{})});if(preserveSafeError(error))throw error;throw new Error('POSTMAN_APPROVED_WRITE_FAILED_REVIEW_REMOTE_STATE');}
 }
}
