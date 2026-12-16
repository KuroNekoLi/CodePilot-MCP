import {execFileSync} from 'node:child_process';
import {appendFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {fingerprint as coordinator} from './coordinator-build-fingerprint.mjs';
import {fingerprint as publisher} from './publisher-build-fingerprint.mjs';
const SHA=/^[a-f0-9]{40}$/;
const FP=/^[a-f0-9]{64}$/;
export function validateReceipt(r,{commit,coordinatorFingerprint,publisherFingerprint,now=Date.now()}){
 if(!SHA.test(commit)||!FP.test(coordinatorFingerprint)||!FP.test(publisherFingerprint)||r?.schema!==1||r.commit!==commit||r.health!=='PASS'||r.maintenance!=='OPEN'||!Number.isSafeInteger(r.observed_at_ms)||Math.abs(now-r.observed_at_ms)>120000)throw Error('RUNTIME_SERVICE_RECEIPT_INVALID');
 for(const [name,expected] of [['coordinator',coordinatorFingerprint],['publisher',publisherFingerprint]]){
  const svc=r[name];
  if(!svc||!SHA.test(svc.revision)||svc.fingerprint!==expected||!new RegExp('^ghcr[.]io/kuronekoli/codepilot-'+name+'@sha256:[a-f0-9]{64}$').test(svc.image))throw Error('RUNTIME_SERVICE_RECEIPT_MISMATCH');
 }
 return r;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const env=process.env,commit=env.GITHUB_SHA,host=env.DEPLOY_HOST,identity=process.argv[2];
 if(env.GITHUB_EVENT_NAME!=='push'||env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_REPOSITORY!=='KuroNekoLi/CodePilot-MCP'||!SHA.test(commit??'')||!/^codepilot-deploy@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host??'')||!identity)throw Error('RUNTIME_READBACK_CONTEXT_INVALID');
 const coordinatorFingerprint=coordinator({ref:commit,epoch:env.COORDINATOR_BUILD_EPOCH??''});
 const publisherFingerprint=publisher({ref:commit,epoch:env.PUBLISHER_BUILD_EPOCH??''});
 const remote='runtime-readback '+commit+' '+coordinatorFingerprint+' '+publisherFingerprint;
 const raw=execFileSync('ssh',['-i',identity,'-p','22','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','IdentitiesOnly=yes','-o','ConnectTimeout=15',host,remote],{encoding:'utf8',timeout:120000,maxBuffer:65536,stdio:['ignore','pipe','inherit']});
 const r=validateReceipt(JSON.parse(raw),{commit,coordinatorFingerprint,publisherFingerprint});
 writeFileSync(env.RUNTIME_SERVICE_RECEIPT,JSON.stringify(r,null,2)+'\n');
 appendFileSync(env.GITHUB_OUTPUT,'verified=true\nobserved_at_ms='+r.observed_at_ms+'\n');
 console.log('Verified live service fingerprints and maintenance readiness; no deploy requested.');
}
