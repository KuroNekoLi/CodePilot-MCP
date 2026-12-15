import test from 'node:test';
import assert from 'node:assert/strict';
import {newLedger,enqueue,acceptCapture,nextReview,acceptReview,acceptReadback,report} from './memory-history-bulk-review.mjs';
import {claimFingerprint,reviewPlan,recordJudgments} from './memory-history-reconciliation.mjs';
const p='p_'+'a'.repeat(32),q='p_'+'b'.repeat(32),mid='m_'+'c'.repeat(32);
const c={project_id:p,kind:'architecture_decision',title:'Worker retention',source_kind:'file',source_ref:'fixture',observed_at:'2026-12-01T00:00:00Z',problem:'p',decision:'d',changes:'c',verification:'v',limitations:'l'};
const fp=claimFingerprint(c);
const reviewed=recordJudgments(reviewPlan(c,[{project_id:p,memories:[]}],[p]),[]);
const receipt={ok:true,data:{project_id:p,memory_id:mid,status:'candidate',duplicate:false,approval_required:true,content_class:'historical_engineering_record',usable_as_current_fact:false}};
const reviewedReceipt={ok:true,data:{project_id:p,memory_id:mid,status:'approved',action:'approve',review_event_id:'fixture-event',reviewed_at:'2026-12-01T00:00:00Z'}};
const readback={ok:true,project_id:p,data:{memory_id:mid,status:'approved',historical:true,usable_as_current_fact:false}};
test('batch checkpoint is idempotent and approval is separate from readback',()=>{
 const l=newLedger('windows',[p]);enqueue(l,[{claim:c,reconciliation:reviewed},{claim:c,reconciliation:reviewed}]);
 assert.equal(report(l).total,1);acceptCapture(l,c,receipt);
 assert.equal(nextReview(l)[0].memory_id,mid);assert.equal(report(l).complete,false);
 assert.throws(()=>acceptReview(l,fp,{ok:false,status:'denied'}),/INVALID_REVIEW/);
 acceptReview(l,fp,reviewedReceipt);assert.equal(report(l).counts.awaiting_readback,1);
 assert.throws(()=>acceptReadback(l,fp,{...readback,project_id:q}),/READBACK/);
 acceptReadback(l,fp,readback);assert.equal(report(l).complete,true);
 assert.equal(report(l).conversation_completion_attested,false);
});
test('adopt only actual duplicate capture result, never an untracked new candidate',()=>{
 const l=newLedger('windows',[p]);assert.throws(()=>acceptCapture(l,c,receipt,{adoptExisting:true}),/UNKNOWN_BATCH/);
 acceptCapture(l,c,{...receipt,data:{...receipt.data,duplicate:true}},{adoptExisting:true});
 assert.equal(report(l).counts.pending_review,1);
 assert.throws(()=>acceptCapture(l,c,{...receipt,data:{...receipt.data,memory_id:'m_'+'d'.repeat(32)}}),/CONFLICT/);
});
test('scope and unresolved reconciliation block queue',()=>{
 const l=newLedger('mac',[p]);assert.throws(()=>enqueue(l,[{claim:{...c,project_id:q},reconciliation:reviewed}]),/SCOPE/);
 assert.throws(()=>enqueue(l,[{claim:c,reconciliation:{...reviewed,state:'hold_for_review'}}]),/RECONCILIATION/);
 assert.throws(()=>enqueue(l,[{claim:c,reconciliation:{...reviewed,judgments:[{classification:'duplicate',project_id:p}]}}]),/REUSE/);
 assert.equal(report(l).total,0);
});
test('reject receipt does not count as approved readback',()=>{
 const l=newLedger('windows',[p]);enqueue(l,[{claim:c,reconciliation:reviewed}]);acceptCapture(l,c,receipt);
 acceptReview(l,fp,{ok:true,data:{...reviewedReceipt.data,status:'rejected',action:'reject'}});
 assert.equal(report(l).counts.rejected,1);assert.throws(()=>acceptReadback(l,fp,readback),/REJECTED/);
});

test('old capture and review receipts cannot regress a completed ledger',()=>{
 const l=newLedger('windows',[p]);enqueue(l,[{claim:c,reconciliation:reviewed}]);acceptCapture(l,c,receipt);
 acceptReview(l,fp,reviewedReceipt);acceptReadback(l,fp,readback);
 assert.throws(()=>acceptCapture(l,c,receipt),/STALE_CAPTURE/);
 acceptReview(l,fp,reviewedReceipt);
 acceptCapture(l,c,{...receipt,data:{...receipt.data,status:'approved',approval_required:false,duplicate:true}});
 assert.equal(report(l).counts.readback_verified,1);
});
