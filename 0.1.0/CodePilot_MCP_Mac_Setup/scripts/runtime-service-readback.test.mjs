import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateReceipt} from './runtime-service-readback.mjs';
const now=Date.now(),commit='a'.repeat(40),coordinatorFingerprint='b'.repeat(64),publisherFingerprint='c'.repeat(64);
const options={commit,coordinatorFingerprint,publisherFingerprint,now};
const r={schema:1,commit,health:'PASS',maintenance:'OPEN',observed_at_ms:now,coordinator:{revision:commit,fingerprint:coordinatorFingerprint,image:'ghcr.io/kuronekoli/codepilot-coordinator@sha256:'+coordinatorFingerprint},publisher:{revision:commit,fingerprint:publisherFingerprint,image:'ghcr.io/kuronekoli/codepilot-publisher@sha256:'+publisherFingerprint}};
test('exact current commit and both live service identities required',()=>assert.equal(validateReceipt(r,options),r));
test('missing stale mismatched or unhealthy proof rejected',()=>{for(const delta of [{commit:'d'.repeat(40)},{observed_at_ms:now-120001},{observed_at_ms:now+120001},{health:'FAIL'},{maintenance:'CLOSED'},{publisher:null},{publisher:{...r.publisher,fingerprint:coordinatorFingerprint}},{coordinator:{...r.coordinator,image:'codepilot:latest'}}])assert.throws(()=>validateReceipt({...r,...delta},options))});
