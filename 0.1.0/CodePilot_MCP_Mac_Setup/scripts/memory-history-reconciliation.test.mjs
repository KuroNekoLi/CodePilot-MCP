import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewPlan,recordJudgments,claimFingerprint,proposeGitEvidence} from './memory-history-reconciliation.mjs';
const p='p_'+'a'.repeat(32), q='p_'+'b'.repeat(32), id='m_'+'c'.repeat(32);
const claim={project_id:p,kind:'architecture_decision',title:'Worker 教材保留期限',source_kind:'file',source_ref:'export#message=1',observed_at:'2026-12-01T00:00:00Z',problem:'保留期限',decision:'Worker 教材保留期限預設 3 天',changes:'歷史決策',verification:'原始訊息',limitations:'未驗證現行實作'};
const group={project_id:p,memories:[{memory_id:id,status:'approved',title:'Worker 教材保留期限',body:'Worker 教材保留期限預設 7 天',usable_as_current_fact:false}]};
test('scoped review detects exact local replay and numeric differences as hints only',()=>{
 const result=reviewPlan(claim,[group],[p,q],[claim]);
 assert.equal(result.exact_local_replay,true);
 assert.deepEqual(result.unsearched_projects,[q]);
 assert.ok(result.leads[0].flags.includes('numeric_difference_review'));
 assert.equal(result.leads[0].usable_as_current_fact,false);
 assert.equal(result.automatic_mutation,false);
 assert.notEqual(claimFingerprint(claim),claimFingerprint({...claim,decision:'7 天'}));
});
test('reject foreign projects, candidates and duplicate endpoints',()=>{
 assert.throws(()=>reviewPlan(claim,[{...group,project_id:q}],[p]),/UNSCOPED/);
 assert.throws(()=>reviewPlan(claim,[{...group,memories:[{...group.memories[0],status:'candidate'}]}],[p]),/INVALID_MEMORY/);
 assert.throws(()=>reviewPlan(claim,[group,group],[p]),/DUPLICATE_GROUP/);
});
test('conflicts and incomplete scope hold; agent judgment never mutates',()=>{
 const plan=reviewPlan(claim,[group],[p]);
 const result=recordJudgments(plan,[{project_id:p,memory_id:id,classification:'possible_conflict',rationale:'兩個不同的預設保留期限'}]);
 assert.equal(result.state,'hold_for_review');
 assert.equal(result.approval_attested,false);
 assert.equal(recordJudgments(plan,[]).state,'hold_for_review');
 assert.equal(recordJudgments(plan,[{project_id:p,memory_id:id,classification:'distinct',rationale:'不同適用範圍'}]).state,'reviewed_leads');
 assert.throws(()=>recordJudgments(plan,[{project_id:q,memory_id:id,classification:'duplicate',rationale:'wrong scope'}]),/INVALID_JUDGMENT/);
});
test('commit reference is a proposal not proof',()=>{
 assert.deepEqual(proposeGitEvidence('a'.repeat(40),'檢查提交內容'),{evidence_type:'git_commit',commit_sha:'a'.repeat(40),notes:'檢查提交內容'});
 assert.throws(()=>proposeGitEvidence('main','not pinned'),/INVALID_GIT/);
});
