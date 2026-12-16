// Active reuse is deliberately narrower than the advisory impact classifier.
import {execFileSync} from 'node:child_process';
import {appendFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fromGit} from './ci-impact-plan.mjs';
import {validRun,maxAgeMs} from './runtime-verification-plan.mjs';
import {fingerprint as coordinator} from './coordinator-build-fingerprint.mjs';
import {fingerprint as publisher} from './publisher-build-fingerprint.mjs';
const root=fileURLToPath(new URL('../../..',import.meta.url));
const prefix='0.1.0/CodePilot_MCP_Mac_Setup/';
const repoName='KuroNekoLi/CodePilot-MCP';
const sha=/^[a-f0-9]{40}$/;
// These exact existing files are outside all three service tsconfig dependency closures.
const safePaths=new Set(['README.md','docs/agent/memory-v2/21_GITNEXUS_LIFECYCLE_V1.md','docs/agent/memory-v2/22_GITNEXUS_LIFECYCLE_V1_1.md',prefix+'scripts/gitnexus-local.mjs',prefix+'scripts/gitnexus-local.test.mjs',
 ...['agent-intelligence.test.ts','catalog.ts','overlays.ts','prepare.ts','protocol.test.ts','routing.ts','tools.ts'].map(name=>prefix+'src/agent-intelligence/'+name)]);
export function reviewedRuntimePaths(paths){return Array.isArray(paths)&&paths.length>0&&paths.every(p=>safePaths.has(p));}
const git=(cwd,args)=>execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']});
export function sameServiceInputs({base,head,cwd=root,coordinatorEpoch='',publisherEpoch=''}){
 if(!sha.test(base)||!sha.test(head)||base===head)return false;
 try{
  git(cwd,['merge-base','--is-ancestor',base,head]);
  const paths=git(cwd,['diff','--name-only','--no-renames','-z',base,head,'--']).split('\0').filter(Boolean);
  if(!reviewedRuntimePaths(paths))return false;
  const plan=fromGit({cwd,base,head});
  if(!plan.required.every(d=>['basic','runtime','code-intelligence','agent-intelligence'].includes(d)))return false;
  const equal=(fn,epoch)=>fn({repo:cwd,ref:base,epoch})===fn({repo:cwd,ref:head,epoch});
  return equal(coordinator,coordinatorEpoch)&&equal(publisher,publisherEpoch);
 }catch{return false;}
}
export function verifiedSourceJob(job,run,now){
 const end=Date.parse(job?.completed_at);
 return job?.name==='verify'&&job.status==='completed'&&job.conclusion==='success'&&job.run_id===run.id&&job.head_sha===run.head_sha&&Number.isSafeInteger(job.id)&&job.id>0&&Number.isFinite(end)&&end<=now&&now-end<=maxAgeMs&&Array.isArray(job.steps)&&job.steps.some(s=>s.name==='Verify Coordinator source and regression tests'&&s.status==='completed'&&s.conclusion==='success');
}
export function verifiedPublisherJob(job,run,now){
 const end=Date.parse(job?.completed_at);
 return job?.name==='publisher / verify'&&job.status==='completed'&&job.conclusion==='success'&&job.run_id===run.id&&job.head_sha===run.head_sha&&Number.isSafeInteger(job.id)&&job.id>0&&Number.isFinite(end)&&end<=now&&now-end<=maxAgeMs&&Array.isArray(job.steps)&&job.steps.some(s=>s.name==='Verify Publisher-specific contract'&&s.status==='completed'&&s.conclusion==='success');
}
export function decide({head,event,repository,now=Date.now(),query,equivalent}){
 const fresh={schema:1,head,mode:'fresh',reason:'no_equivalent_verified_source'};
 if(!sha.test(head??'')||repository!==repoName||!['push','pull_request'].includes(event))return {...fresh,reason:'full_verification_required'};
 try{
  const runs=query('repos/'+repository+'/actions/workflows/coordinator-cicd.yml/runs?branch=main&event=push&status=success&per_page=30').workflow_runs;
  if(!Array.isArray(runs))return fresh;
  for(const run of runs){
   if(!validRun(run,repository,now)||run.head_sha===head||!equivalent(run.head_sha,head))continue;
   const jobs=query('repos/'+repository+'/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs?per_page=100').jobs;
   const job=Array.isArray(jobs)?jobs.find(j=>verifiedSourceJob(j,run,now)):null;
   if(job){
    const pub=jobs.find(j=>verifiedPublisherJob(j,run,now));
    return {schema:1,head,mode:'reuse',reason:'equivalent_trusted_main_source_suite',sourceCommit:run.head_sha,runId:run.id,runAttempt:run.run_attempt,jobId:job.id,completedAt:job.completed_at,independentEligible:!!pub,...(pub?{publisherJobId:pub.id,publisherCompletedAt:pub.completed_at}:{})};
   }
  }
 }catch{return {...fresh,reason:'evidence_unavailable'};}
 return fresh;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const e=process.env;
 const query=endpoint=>JSON.parse(execFileSync('gh',['api',endpoint],{encoding:'utf8',timeout:15000,maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']}));
 const r=decide({head:e.GITHUB_SHA,event:e.GITHUB_EVENT_NAME,repository:e.GITHUB_REPOSITORY,query,equivalent:(base,head)=>sameServiceInputs({base,head,coordinatorEpoch:e.COORDINATOR_BUILD_EPOCH??'',publisherEpoch:e.PUBLISHER_BUILD_EPOCH??''})});
 console.log(JSON.stringify(r,null,2));
 appendFileSync(e.GITHUB_OUTPUT,'mode='+r.mode+'\nindependent_eligible='+String(r.independentEligible===true)+'\n');
 writeFileSync(e.SERVICE_VERIFICATION_RECEIPT,JSON.stringify(r,null,2)+'\n');
}
