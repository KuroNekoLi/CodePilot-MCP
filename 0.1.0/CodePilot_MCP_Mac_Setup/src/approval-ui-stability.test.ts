import {before,after} from 'node:test';
import {mkdtemp as trustMkdtemp,rm as trustRm} from 'node:fs/promises';
import {tmpdir as trustTmpdir} from 'node:os';
import {join as trustJoin} from 'node:path';
let trustFixtureDirectory='',trustPreviousDirectory:string|undefined;
before(async()=>{trustPreviousDirectory=process.env.CODEPILOT_DATA_DIR;trustFixtureDirectory=await trustMkdtemp(trustJoin(trustTmpdir(),'codepilot-permission-tests-'));process.env.CODEPILOT_DATA_DIR=trustFixtureDirectory;});
after(async()=>{if(trustPreviousDirectory===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=trustPreviousDirectory;await trustRm(trustFixtureDirectory,{recursive:true,force:true});});
import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import {distinctResult,connectApprovalCard} from './approval-ui-stability.js';import {PostmanApprovalQueue} from './postman-approvals.js';import {GitApprovalQueue} from './git/approval.js';
test('duplicate/reordered results do not reset the card and size is reported once',async()=>{
 const changed=distinctResult();assert.equal(changed({status:'pending',data:{id:'1',project:'p'}}),true);assert.equal(changed({data:{project:'p',id:'1'},status:'pending'}),false);assert.equal(changed({status:'pending',data:{id:'2',project:'p'}}),true);
 let connected=0;const sizes:unknown[]=[];await connectApprovalCard({connect:async()=>{connected++;},sendSizeChanged:async(size)=>{sizes.push(size);}},576);assert.equal(connected,1);assert.deepEqual(sizes,[{height:576}]);
 for(const name of ['postman','change','git','project']){const html=await readFile(name+'-approval.html','utf8');assert.doesNotMatch(html,/\d(?:d|s|l)?vh\b/);assert.match(html,/height: (?:540|360)px/);const source=await readFile('src/'+name+'-approval-ui.ts','utf8');assert.match(source,/autoResize:false/);assert.match(source,/connectApprovalCard/);}
});
test('showing Postman/Git approvals never executes or renews them; consumed cards cannot be reopened',async()=>{
 let now=0,writes=0;const postman=new PostmanApprovalQueue(()=>now);const request=postman.request('p',{operation:'update'},async()=>{writes++;});const id=request.data.approval_request_id;assert.equal(postman.show('p',id).status,'pending_approval');assert.equal(postman.show('p',id).status,'pending_approval');assert.equal(writes,0);assert.throws(()=>postman.show('other',id),/NOT_PENDING/);now=600001;assert.throws(()=>postman.show('p',id),/EXPIRED/);assert.equal(writes,0);
 const git=new GitApprovalQueue();const pending=git.request('p',{},async()=>{writes++;});assert.equal(git.show('p',pending.data.approval_request_id).status,'pending_approval');assert.equal(writes,0);await git.decide(pending.data.approval_request_id,'deny',async()=>{});assert.throws(()=>git.show('p',pending.data.approval_request_id),/NOT_PENDING/);
});
