import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CONTRACT_VERSION = 1;
const sha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const commit = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const digest = v => typeof v === 'string' && /^sha256:[a-f0-9]{64}$/.test(v);
const fail = code => { throw new Error(code); };
const own = (obj, fields) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj,k));
const exact = (obj, fields, code) => { if (!own(obj,fields)) fail(code); };
const same = (a,b,fields) => fields.every(k=>a[k]===b[k]);
const binding = ['coordinatorCommit','elpCommit','imageDigest','bundleSha256'];
const targetFields = ['project','bucket','serviceAccount','pool','provider','subject'];
const validTime = v => typeof v==='string' && Number.isFinite(Date.parse(v)) &&
  new Date(Date.parse(v)).toISOString()===v;
export function validatePlan(plan) {
  exact(plan,['schemaVersion',...binding,'target'],'PLAN_FIELDS');
  if(plan.schemaVersion!==CONTRACT_VERSION || !commit(plan.coordinatorCommit) ||
     !commit(plan.elpCommit) || !digest(plan.imageDigest) || !sha(plan.bundleSha256)) fail('PLAN_PINNING');
  exact(plan.target,targetFields,'TARGET_FIELDS');
  const t=plan.target;
  if(t.project!=='english-learning-player-auth' ||
     t.bucket!==t.project+'.firebasestorage.app' ||
     t.serviceAccount!=='elp-content-projection@'+t.project+'.iam.gserviceaccount.com' ||
     t.pool!=='elp-vps-projection' || t.provider!=='vps-local-oidc' ||
     t.subject!=='elp-private-projection-b1') fail('TARGET_MISMATCH');
  return plan;
}
function identity(plan,receipt,fields,code) {
  exact(receipt,['schemaVersion',...binding,'target','checkedAt',...fields],code);
  if(receipt.schemaVersion!==CONTRACT_VERSION || !same(plan,receipt,binding) ||
    !own(receipt.target,targetFields)||!same(plan.target,receipt.target,targetFields)||
    !validTime(receipt.checkedAt)) fail('RECEIPT_BINDING');
}
export function evaluateProvisioning(plan,{owner,preflight,readback}={},now=Date.now()) {
  validatePlan(plan);
  if(!Number.isFinite(now)) fail('CLOCK_INVALID');
  const stages=['OWNER_PROVISIONING_REQUIRED','RUNTIME_PREFLIGHT_REQUIRED','DEPLOYMENT_READBACK_REQUIRED'];
  if(!owner) return {decision:stages[0],activationVerified:false};
  identity(plan,owner,['ownerInteractive','identityMode','userManagedKeys','credentialMountReadOnly','refreshServiceReady'],'OWNER_RECEIPT_FIELDS');
  if(owner.ownerInteractive!==true||owner.identityMode!=='wif'||owner.userManagedKeys!==0||
    owner.credentialMountReadOnly!==true||owner.refreshServiceReady!==true) fail('OWNER_PROVISIONING_INCOMPLETE');
  if(Date.parse(owner.checkedAt)>now) fail('RECEIPT_FUTURE');
  if(!preflight) return {decision:stages[1],activationVerified:false};
  identity(plan,preflight,['tokenExchange','firestoreAllowed','storageReadAllowed','storageCreateAllowed','outOfScopeDenied','noOverwriteOrDelete','refreshVerified'],'PREFLIGHT_FIELDS');
  if(!['tokenExchange','firestoreAllowed','storageReadAllowed','storageCreateAllowed','outOfScopeDenied','noOverwriteOrDelete','refreshVerified'].every(k=>preflight[k]===true)) fail('PREFLIGHT_FAILED');
  if(Date.parse(preflight.checkedAt)<Date.parse(owner.checkedAt)||Date.parse(preflight.checkedAt)>now||now-Date.parse(preflight.checkedAt)>15*60*1000) fail('PREFLIGHT_STALE');
  if(!readback) return {decision:stages[2],activationVerified:false};
  identity(plan,readback,['maintenanceOwned','drained','backupVerified','rollbackImageDigest','runningImageDigest','health','readiness','projectionMode','volumesUnchanged','publisherUnchanged','maintenanceReleased','admission'],'READBACK_FIELDS');
  if(!['maintenanceOwned','drained','backupVerified','volumesUnchanged','publisherUnchanged','maintenanceReleased'].every(k=>readback[k]===true)||
     !digest(readback.rollbackImageDigest)||readback.rollbackImageDigest===plan.imageDigest||
     readback.runningImageDigest!==plan.imageDigest||readback.health!=='ok'||readback.readiness!=='ready'||
     readback.projectionMode!=='enabled'||readback.admission!=='OPEN') fail('DEPLOYMENT_READBACK_FAILED');
  if(Date.parse(readback.checkedAt)<Date.parse(preflight.checkedAt)||Date.parse(readback.checkedAt)>now) fail('READBACK_TIME');
  return {decision:'ACTIVATION_EVIDENCE_COMPLETE',activationVerified:true,canaryRequired:true};
}
// Metadata validation only. Never reads credential files, signs tokens,
// changes IAM, acquires maintenance, deploys, or grants authorization.
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try {
  if(process.argv.length!==4) fail('USAGE: node elp-owner-provisioning-contract.mjs PLAN.json EVIDENCE.json');
  const plan=JSON.parse(readFileSync(process.argv[2],'utf8'));
  const evidence=JSON.parse(readFileSync(process.argv[3],'utf8'));
  exact(evidence,['owner','preflight','readback'],'EVIDENCE_FIELDS');
  console.log(JSON.stringify(evaluateProvisioning(plan,evidence)));
 } catch(e) { console.error(String(e.message).match(/^[A-Z_]+$/)?.[0]??'INVALID_CONTRACT_INPUT'); process.exitCode=1; }
}
