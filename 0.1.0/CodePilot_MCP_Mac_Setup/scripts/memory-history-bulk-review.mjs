import { readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claimFingerprint } from './memory-history-reconciliation.mjs';

const P=/^p_[a-f0-9]{32}$/, M=/^m_[a-f0-9]{32}$/, H=/^[a-f0-9]{64}$/;
const RUNTIMES=new Set(['mac','windows']);
const key=(runtime,fp)=>runtime+':'+fp;
function safeScope(runtime,projects){
  if(!RUNTIMES.has(runtime)||!Array.isArray(projects)||!projects.length||projects.length>5||new Set(projects).size!==projects.length||projects.some(p=>!P.test(p)))throw Error('INVALID_BATCH_SCOPE');
}
export function newLedger(runtime,projects){
  safeScope(runtime,projects);
  return {schema:1,runtime,projects:[...projects],entries:[]};
}
function assertLedger(l){
  if(!l||l.schema!==1||!Array.isArray(l.entries))throw Error('INVALID_LEDGER');
  safeScope(l.runtime,l.projects);
}
export function enqueue(l,claims){
  assertLedger(l);
  if(!Array.isArray(claims)||claims.length<1||claims.length>25)throw Error('INVALID_BATCH_SIZE');
  const staged=[];
  for(const item of claims){
    const c=item.claim, fp=claimFingerprint(c);
    if(!l.projects.includes(c.project_id))throw Error('PROJECT_OUT_OF_SCOPE');
    const review=item.reconciliation;
    if(!review||review.claim_fingerprint!==fp||review.state!=='reviewed_leads'||review.unreviewed_count!==0||review.automatic_mutation!==false||review.approval_attested!==false)throw Error('RECONCILIATION_REQUIRED');
    if(!Array.isArray(review.judgments)||review.judgments.some(j=>j.classification==='duplicate'||!l.projects.includes(j.project_id)))throw Error('REUSE_OR_SCOPE_REVIEW_REQUIRED');
    const id=key(l.runtime,fp);
    if(!l.entries.some(e=>e.id===id)&&!staged.some(e=>e.id===id))staged.push({id,fingerprint:fp,project_id:c.project_id,state:'ready'});
  }
  l.entries.push(...staged);return l;
}
export function acceptCapture(l,claim,result,{adoptExisting=false}={}){
  assertLedger(l);
  const fp=claimFingerprint(claim), id=key(l.runtime,fp);
  let entry=l.entries.find(e=>e.id===id);
  if(!l.projects.includes(claim.project_id))throw Error('PROJECT_OUT_OF_SCOPE');
  const d=result?.data;
  if(result?.ok!==true||!d||d.project_id!==claim.project_id||!M.test(d.memory_id??'')||
    !['candidate','approved','active'].includes(d.status)||d.content_class!=='historical_engineering_record'||d.usable_as_current_fact!==false||
    d.approval_required!==(d.status==='candidate')||typeof d.duplicate!=='boolean')throw Error('INVALID_CAPTURE_RECEIPT');
  if(!entry){
    if(!adoptExisting||d.duplicate!==true)throw Error('UNKNOWN_BATCH_CLAIM');
    entry={id,fingerprint:fp,project_id:claim.project_id,state:'ready',adopted:true};
    l.entries.push(entry);
  }
  if(entry.memory_id&&entry.memory_id!==d.memory_id)throw Error('CAPTURE_ID_CONFLICT');
  if(entry.state==='rejected')throw Error('REJECTED_CLAIM');
  if(['awaiting_readback','readback_verified'].includes(entry.state)&&d.status==='candidate')throw Error('STALE_CAPTURE_RECEIPT');
  if(entry.state==='readback_verified')return l;
  entry.memory_id=d.memory_id;
  entry.last_capture_status=d.status;
  entry.state=d.status==='candidate'?'pending_review':'awaiting_readback';
  delete entry.readback;
  return l;
}
export function nextReview(l,limit=10){
  assertLedger(l);
  if(!Number.isInteger(limit)||limit<1||limit>25)throw Error('INVALID_BATCH_SIZE');
  return l.entries.filter(e=>e.state==='pending_review').slice(0,limit).map(e=>({
    runtime:l.runtime,fingerprint:e.fingerprint,project_id:e.project_id,memory_id:e.memory_id,
    next_action:{tool:'memory_manage',action:'review',review_action:'approve',project_id:e.project_id,memory_id:e.memory_id}
  }));
}
// A human review receipt is never manufactured or inferred from a denied request.
export function acceptReview(l,fp,result){
  assertLedger(l);
  const e=l.entries.find(e=>e.id===key(l.runtime,fp));
  if(!e||!e.memory_id)throw Error('UNKNOWN_BATCH_CLAIM');
  const d=result?.data;
  if(result?.ok!==true||!d||d.project_id!==e.project_id||d.memory_id!==e.memory_id||!['approve','reject'].includes(d.action)||
    !['approved','active','rejected'].includes(d.status)||!d.review_event_id||!Number.isFinite(Date.parse(d.reviewed_at))||
    (d.action==='reject')!==(d.status==='rejected'))throw Error('INVALID_REVIEW_RECEIPT');
  if(e.review_event_id===d.review_event_id)return l;
  if(e.state!=='pending_review')throw Error('INVALID_REVIEW_TRANSITION');
  e.state=d.status==='rejected'?'rejected':'awaiting_readback';
  e.review_event_id=d.review_event_id;delete e.readback;return l;
}
export function acceptReadback(l,fp,result){
  assertLedger(l);
  const e=l.entries.find(e=>e.id===key(l.runtime,fp));
  if(!e||!e.memory_id)throw Error('UNKNOWN_BATCH_CLAIM');
  if(e.state==='rejected')throw Error('REJECTED_CLAIM');
  const d=result?.data;
  if(result?.ok!==true||result.project_id!==e.project_id||!d||d.memory_id!==e.memory_id||
    !['approved','active'].includes(d.status)||d.historical!==true||d.usable_as_current_fact!==false)
    throw Error('READBACK_NOT_VERIFIED');
  if(!['pending_review','awaiting_readback','readback_verified'].includes(e.state))throw Error('INVALID_READBACK_TRANSITION');
  // Readback establishes scoped visibility, not current implementation or runtime truth.
  e.state='readback_verified';e.readback={status:d.status,historical:true,usable_as_current_fact:false};
  return l;
}
export function report(l){
  assertLedger(l);
  const counts={ready:0,pending_review:0,awaiting_readback:0,readback_verified:0,rejected:0};
  for(const e of l.entries)counts[e.state]=(counts[e.state]??0)+1;
  return {runtime:l.runtime,projects:l.projects,total:l.entries.length,counts,
    complete:l.entries.length>0&&l.entries.every(e=>['readback_verified','rejected'].includes(e.state)),
    approval_automatic:false,conversation_completion_attested:false};
}
function save(path,l){
  if(existsSync(path)&&!lstatSync(path).isFile())throw Error('INVALID_LEDGER_PATH');
  const tmp=path+'.'+process.pid+'.tmp';
  writeFileSync(tmp,JSON.stringify(l,null,2)+'\n',{flag:'wx',mode:0o600});
  try{renameSync(tmp,path);}catch(e){unlinkSync(tmp);throw e;}
}
function main(){
  const [action,ledgerPath,inputPath]=process.argv.slice(2);
  if(!action||!ledgerPath)throw Error('USAGE');
  const path=resolve(ledgerPath), load=p=>JSON.parse(readFileSync(p,'utf8'));
  const input=inputPath?load(inputPath):null;
  if(action==='init'){
    if(existsSync(path))throw Error('LEDGER_EXISTS');
    save(path,newLedger(input.runtime,input.projects));return;
  }
  const l=load(path);
  if(action==='enqueue')enqueue(l,input);
  else if(action==='capture')acceptCapture(l,input.claim,input.result,{adoptExisting:input.adopt_existing===true});
  else if(action==='review')acceptReview(l,input.fingerprint,input.result);
  else if(action==='readback')acceptReadback(l,input.fingerprint,input.result);
  else if(action==='next'){console.log(JSON.stringify(nextReview(l)));return;}
  else if(action==='report'){console.log(JSON.stringify(report(l)));return;}
  else throw Error('UNKNOWN_ACTION');
  save(path,l);console.log(JSON.stringify(report(l)));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{main();}catch(e){console.error(e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:'BATCH_REVIEW_FAILED');process.exitCode=1;}
}
