import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProvisioning } from './elp-owner-provisioning-contract.mjs';
const now=Date.parse('2026-12-12T15:00:00.000Z');
const plan={schemaVersion:1,coordinatorCommit:'a'.repeat(40),elpCommit:'b'.repeat(40),imageDigest:'sha256:'+'c'.repeat(64),bundleSha256:'d'.repeat(64),target:{project:'english-learning-player-auth',bucket:'english-learning-player-auth.firebasestorage.app',serviceAccount:'elp-content-projection@english-learning-player-auth.iam.gserviceaccount.com',pool:'elp-vps-projection',provider:'vps-local-oidc',subject:'elp-private-projection-b1'}};
const at=(offset=0)=>new Date(now+offset).toISOString();
const owner={...plan,checkedAt:at(-60000),ownerInteractive:true,identityMode:'wif',userManagedKeys:0,credentialMountReadOnly:true,refreshServiceReady:true};
const preflight={...plan,checkedAt:at(-30000),tokenExchange:true,firestoreAllowed:true,storageReadAllowed:true,storageCreateAllowed:true,outOfScopeDenied:true,noOverwriteOrDelete:true,refreshVerified:true};
const readback={...plan,checkedAt:at(),maintenanceOwned:true,drained:true,backupVerified:true,rollbackImageDigest:'sha256:'+'e'.repeat(64),runningImageDigest:plan.imageDigest,health:'ok',readiness:'ready',projectionMode:'enabled',volumesUnchanged:true,publisherUnchanged:true,maintenanceReleased:true,admission:'OPEN'};
const all={owner,preflight,readback};
test('ordered gate states never imply activation before readback',()=>{
 assert.equal(evaluateProvisioning(plan,{},now).decision,'OWNER_PROVISIONING_REQUIRED');
 assert.equal(evaluateProvisioning(plan,{owner},now).decision,'RUNTIME_PREFLIGHT_REQUIRED');
 assert.equal(evaluateProvisioning(plan,{owner,preflight},now).decision,'DEPLOYMENT_READBACK_REQUIRED');
 assert.deepEqual(evaluateProvisioning(plan,all,now),{decision:'ACTIVATION_EVIDENCE_COMPLETE',activationVerified:true,canaryRequired:true});
});
test('rejects unpinned versions or foreign targets',()=>{
 assert.throws(()=>evaluateProvisioning({...plan,imageDigest:'latest'},all,now),/PLAN_PINNING/);
 assert.throws(()=>evaluateProvisioning({...plan,target:{...plan.target,subject:'foreign'}},all,now),/TARGET_MISMATCH/);
 assert.throws(()=>evaluateProvisioning(plan,{...all,owner:{...owner,elpCommit:'f'.repeat(40)}},now),/RECEIPT_BINDING/);
});
test('owner interaction and keyless delivery mandatory; rejects extra secret fields',()=>{
 for(const x of [{ownerInteractive:false},{userManagedKeys:1},{identityMode:'service_account'},{refreshServiceReady:false},{credentialMountReadOnly:false}])
  assert.throws(()=>evaluateProvisioning(plan,{owner:{...owner,...x}},now),/OWNER_PROVISIONING_INCOMPLETE/);
 assert.throws(()=>evaluateProvisioning(plan,{owner:{...owner,unexpectedField:true}},now),/OWNER_RECEIPT_FIELDS/);
});
test('preflight must prove negative permissions and refresh, must be recent',()=>{
 for(const k of ['tokenExchange','firestoreAllowed','storageReadAllowed','storageCreateAllowed','outOfScopeDenied','noOverwriteOrDelete','refreshVerified'])
  assert.throws(()=>evaluateProvisioning(plan,{...all,preflight:{...preflight,[k]:false}},now),/PREFLIGHT_FAILED/);
 assert.throws(()=>evaluateProvisioning(plan,all,now+16*60*1000),/PREFLIGHT_STALE/);
 assert.throws(()=>evaluateProvisioning(plan,{...all,preflight:{...preflight,checkedAt:at(-120000)}},now),/PREFLIGHT_STALE/);
});
test('rejects wrong digest, failed health, unsafe rollback and unowned maintenance',()=>{
 for(const x of [{runningImageDigest:'sha256:'+'f'.repeat(64)},{rollbackImageDigest:plan.imageDigest},{health:'failed'},{readiness:'failed'},{maintenanceOwned:false},{drained:false},{backupVerified:false},{volumesUnchanged:false},{publisherUnchanged:false},{maintenanceReleased:false},{admission:'CLOSED'},{projectionMode:'verify'}])
  assert.throws(()=>evaluateProvisioning(plan,{...all,readback:{...readback,...x}},now),/DEPLOYMENT_READBACK_FAILED/);
});
