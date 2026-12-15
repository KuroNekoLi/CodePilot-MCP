import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const normalize = x => String(x).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const fields = ['kind','title','source_kind','source_ref','observed_at','problem','decision','changes','verification','limitations'];
const types = new Set(['duplicate','distinct','possible_conflict','supersession_review','related','insufficient_evidence']);

function checkedClaim(c) {
  if(!c || !ID.test(c.project_id??'') || fields.some(k=>typeof c[k]!=='string'||!c[k].trim()) || !Number.isFinite(Date.parse(c.observed_at))) throw Error('INVALID_CLAIM');
  return c;
}
export function claimFingerprint(c) {
  checkedClaim(c);
  // Exact replay identity, not a semantic or evidence judgment.
  return digest([c.project_id,...fields.map(k=>c[k]),c.evidence??[]]);
}
function tokens(x){
  const v=normalize(x);
  const result=new Set(v.match(/[a-z0-9]+/g)??[]);
  for(const run of v.match(/[\p{Script=Han}]+/gu)??[]){
    const chars=[...run];for(let i=0;i+1<chars.length;i++) result.add(chars[i]+chars[i+1]);
  }
  return result;
}
function similarity(a,b){
  const aa=tokens(a),bb=tokens(b);let overlap=0;
  for(const x of aa) if(bb.has(x)) overlap++;
  return aa.size&&bb.size?overlap/Math.sqrt(aa.size*bb.size):0;
}
function numbers(x){return [...new Set(normalize(x).match(/\d+(?:\s*天|\s*秒|\s*days?\b|\s*seconds?\b|\s*slots?\b)?/g)??[])].sort();}
function recordText(r){
  return [r.title,r.decision??r.body??''].join(' ');
}

export function reviewPlan(claim, groups, projectIds, localClaims=[]){
  checkedClaim(claim);
  if(!Array.isArray(projectIds)||!projectIds.length||projectIds.length>5||new Set(projectIds).size!==projectIds.length||projectIds.some(p=>!ID.test(p))||!projectIds.includes(claim.project_id))throw Error('INVALID_SCOPE');
  if(!Array.isArray(groups)||!Array.isArray(localClaims)||localClaims.length>500)throw Error('INVALID_INPUT');
  const fp=claimFingerprint(claim), leads=[], replays=[], seen=new Set();
  if(new Set(groups.map(g=>g.project_id)).size!==groups.length)throw Error('DUPLICATE_GROUP');
  for(const g of groups){
    if(!projectIds.includes(g.project_id)||!Array.isArray(g.memories)||g.memories.length>20)throw Error('UNSCOPED_MEMORY_RESULTS');
    for(const m of g.memories){
      if(!ID.test(m.memory_id??'')||!['approved','active'].includes(m.status)||typeof m.title!=='string'||(m.project_id&&m.project_id!==g.project_id))throw Error('INVALID_MEMORY_RESULT');
      const id=g.project_id+':'+m.memory_id;
      if(seen.has(id))throw Error('DUPLICATE_MEMORY_RESULT');seen.add(id);
      const text=recordText(m), score=similarity(recordText(claim),text);
      // All retrieved records remain leads even at low lexical similarity.
      const a=numbers(claim.decision), b=numbers(m.decision??m.body??'');
      const numericDifference=score>=0.2&&a.length>0&&b.length>0&&a.join(',')!==b.join(',');
      leads.push({project_id:g.project_id,memory_id:m.memory_id,similarity_hint:Number(score.toFixed(3)),
        flags:[...(numericDifference?['numeric_difference_review']:[]),...(g.project_id!==claim.project_id?['cross_project_review']:[]),...(m.freshness?.usable_as_current_fact===false||m.usable_as_current_fact===false?['historical_or_unverified']:[])],
        suggested_action:'agent_compare',usable_as_current_fact:false});
    }
  }
  for(const c of localClaims){
    checkedClaim(c);
    if(!projectIds.includes(c.project_id))throw Error('UNSCOPED_LOCAL_CLAIM');
    if(claimFingerprint(c)===fp)replays.push(fp);
  }
  const searched=new Set(groups.map(g=>g.project_id));
  return {schema:1,claim_fingerprint:fp,project_ids:[...projectIds],unsearched_projects:projectIds.filter(p=>!searched.has(p)),exact_local_replay:replays.length>0,
    leads:leads.sort((a,b)=>b.similarity_hint-a.similarity_hint||a.memory_id.localeCompare(b.memory_id)),
    state:'review_required',automatic_mutation:false,usable_as_current_fact:false};
}

export function recordJudgments(plan,judgments){
  if(plan?.schema!==1||plan.state!=='review_required'||!Array.isArray(judgments))throw Error('INVALID_REVIEW_PLAN');
  const pending=new Set(plan.leads.map(l=>l.project_id+':'+l.memory_id)), out=[];
  for(const j of judgments){
    const key=j.project_id+':'+j.memory_id;
    if(!pending.delete(key)||!types.has(j.classification)||typeof j.rationale!=='string'||!j.rationale.trim()||j.rationale.length>700)throw Error('INVALID_JUDGMENT');
    out.push({project_id:j.project_id,memory_id:j.memory_id,classification:j.classification,rationale:j.rationale.trim()});
  }
  const needsReview=out.some(j=>['possible_conflict','supersession_review','insufficient_evidence'].includes(j.classification));
  return {schema:1,claim_fingerprint:plan.claim_fingerprint,judgments:out,unreviewed_count:pending.size,
    state:pending.size||plan.unsearched_projects.length||needsReview?'hold_for_review':'reviewed_leads',automatic_mutation:false,approval_attested:false};
}

// Only creates an evidence proposal. The existing MCP capture validates commit ancestry in the target project.
export function proposeGitEvidence(commitSha, rationale){
  if(!SHA.test(commitSha??'')||typeof rationale!=='string'||!rationale.trim()||rationale.length>700)throw Error('INVALID_GIT_EVIDENCE');
  return {evidence_type:'git_commit',commit_sha:commitSha,notes:rationale.trim()};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const [action,input]=process.argv.slice(2);
    if(!input)throw Error('INPUT_REQUIRED');
    const x=JSON.parse(readFileSync(input,'utf8'));
    if(action==='plan')console.log(JSON.stringify(reviewPlan(x.claim,x.groups,x.project_ids,x.local_claims??[])));
    else if(action==='judge')console.log(JSON.stringify(recordJudgments(x.plan,x.judgments)));
    else throw Error('UNKNOWN_ACTION');
  }catch(e){console.error(e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:'RECONCILIATION_FAILED');process.exitCode=1;}
}
