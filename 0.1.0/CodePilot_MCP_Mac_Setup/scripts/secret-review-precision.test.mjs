import test from 'node:test';
import assert from 'node:assert/strict';
import {hasSecretText,hasSecretDiff,inspectSecretText,inspectSecretDiff,classifySecretReview} from '../dist/git/secret-scanner.js';
import {inspectNativeShellStdin} from '../dist/git/credential-detector.js';
const name=['pass','word'].join(''),auth=['author','ization'].join('');
const src='src/example.ts';
const arbitrary=['tA7','qB4','zC2','vD9'].join('');
const lit=value=>JSON.stringify(value);
test('runtime fallback and nonliteral generic type declarations do not look like stored values',()=>{
 for(const sample of [
  'interface Settings { '+name+'?: string; '+auth+': ReadonlyArray<string>; }',
  'const '+name+' = config.value ?? undefined;',
  'const headers = { '+auth+': config.header ?? undefined };',
  'type Options = { '+name+': Readonly<string> };',
  'const '+name+' = provider.current() ?? null;'
 ])assert.equal(hasSecretText(sample,src),false,sample);
});
test('real literals beside legitimate source expressions remain blocked',()=>{
 for(const sample of [
  'const '+name+' = '+lit(arbitrary)+';',
  'const '+name+' = config.value ?? '+lit(arbitrary)+';',
  'const headers = { '+auth+': config.header ?? '+lit(arbitrary)+' };',
  'const '+name+' = '+lit(arbitrary)+'; const x = null;',
  'type Options = { '+name+': Readonly<'+lit(arbitrary)+'> };',
  'const '+name+' = provider.getValue('+lit(arbitrary)+');'
 ])assert.equal(hasSecretText(sample,src),true,sample);
 assert.equal(hasSecretText(name+': '+arbitrary,'settings.yaml'),true);
 assert.equal(hasSecretText('const '+name+' = '+lit(arbitrary)+';','src/example.test.ts'),true);
});
test('diagnostics report rule category without exposing matching input',()=>{
 const source='const '+name+' = '+lit(arbitrary)+';';
 const result=inspectSecretText(source,src);
 assert.deepEqual(result,{blocked:true,rule:'CREDENTIAL_LITERAL'});
 assert.equal(JSON.stringify(result).includes(arbitrary),false);
 assert.deepEqual(inspectSecretText('const '+name+' = config.value ?? undefined;',src),{blocked:false,rule:null});
});
test('removed values are still protected in historical review',()=>{
 const diff=['diff --git a/src/x.ts b/src/x.ts','--- a/src/x.ts','+++ b/src/x.ts','@@ -1 +1 @@','-'+name+': '+arbitrary,'+clean'].join('\n');
 assert.equal(hasSecretDiff(diff),true);
});

test('safe diff diagnostics distinguish old, new and unstructured content',()=>{
 const diff=(before,after)=>['diff --git a/src/x.ts b/src/x.ts','--- a/src/x.ts','+++ b/src/x.ts','@@ -1 +1 @@','-'+before,'+'+after].join('\n');
 const finding=name+': '+arbitrary;
 const old=inspectSecretDiff(diff(finding,'clean'));
 assert.deepEqual(old.old_rules,['CREDENTIAL_LITERAL']);assert.deepEqual(old.new_rules,[]);
 assert.equal(old.blocked,true);
 const next=inspectSecretDiff(diff('clean',finding));
 assert.deepEqual(next.old_rules,[]);assert.deepEqual(next.new_rules,['CREDENTIAL_LITERAL']);
 assert.equal(next.blocked,true);
 const unstructured=inspectSecretDiff(finding);
 assert.deepEqual(unstructured.other_rules,['CREDENTIAL_LITERAL']);
 assert.equal(JSON.stringify([old,next,unstructured]).includes(arbitrary),false);
});

test('AST recognizes complete type and nonliteral expressions, not arbitrary text',()=>{
 for(const value of [
  'interface Options { '+name+': ReadonlyArray<Readonly<string[]>>; }',
  'const '+name+' = credentials[currentField];',
  'const '+name+' = (provider.current() ?? undefined);',
  'const '+name+' = provider.current()!;',
  'const headers = { '+auth+': isReady ? provider.first() : provider.second() };'
 ])assert.equal(hasSecretText(value,src),false,value);
 for(const value of [
  'const '+name+' = credentials['+lit(arbitrary)+'];',
  'const '+name+' = (provider.current() ?? '+lit(arbitrary)+');',
  'const '+name+' = isReady ? '+lit(arbitrary)+' : provider.second();',
  'interface Options { '+name+': ReadonlyArray<'+lit(arbitrary)+'>; }'
 ])assert.equal(hasSecretText(value,src),true,value);
});
test('risk classification is informational and cannot authorize a historical cleanup',()=>{
 const before=name+': '+arbitrary,after='clean';
 const patch=['diff --git a/settings.yaml b/settings.yaml','--- a/settings.yaml','+++ b/settings.yaml','@@ -1 +1 @@','-'+before,'+'+after].join('\n');
 const review=classifySecretReview(before,after,patch,'settings.yaml');
 assert.equal(review.scope,'HISTORICAL_ONLY');assert.equal(review.risk,'REVIEW_REQUIRED');
 assert.equal(review.decision,'BLOCKED');assert.equal(review.authorization_granted,false);
 assert.equal(review.next_action,'LOCAL_OWNER_HISTORICAL_REVIEW');
 assert.equal(JSON.stringify(review).includes(arbitrary),false);
 const signature=['gh','p_', 'X'.repeat(36)].join('');
 const high=classifySecretReview('',signature,'','settings.yaml');
 assert.equal(high.risk,'HIGH_CONFIDENCE');assert.equal(high.decision,'BLOCKED');
 assert.equal(high.authorization_granted,false);
 const current=classifySecretReview('',before,'','settings.yaml');
 assert.equal(current.scope,'PROPOSED_CONTENT');
 assert.equal(classifySecretReview('old','new','','settings.yaml').risk,'CLEAR');
});

test('labeled precision corpus retains blocking on embedded literals and detects nonliteral source',()=>{
 const cases=[
  [false,'interface Settings { '+name+': ReadonlyArray<Readonly<string[]>>; }',src],
  [false,'const '+name+' = config.value ?? undefined;',src],
  [false,'const '+name+' = credentials[currentField];',src],
  [false,'const '+name+' = (provider.current() ?? undefined);',src],
  [false,'const '+name+' = provider.current()!;',src],
  [false,'const headers = { '+auth+': isReady ? provider.first() : provider.second() };',src],
  [true,'const '+name+' = '+lit(arbitrary)+';',src],
  [true,'const '+name+' = config.value ?? '+lit(arbitrary)+';',src],
  [true,'const '+name+' = ready ? '+lit(arbitrary)+' : provider.second();',src],
  [true,'const '+name+' = '+lit(arbitrary)+';','src/example.test.ts'],
  [true,name+': '+arbitrary,'settings.yaml'],
  [true,'const '+name+' = credentials['+lit(arbitrary)+'];',src]
 ];
 const m={tp:0,fp:0,tn:0,fn:0};
 for(const [expected,content,path] of cases){const actual=hasSecretText(content,path);m[expected?(actual?'tp':'fn'):(actual?'fp':'tn')]++;}
 assert.deepEqual(m,{tp:6,fp:0,tn:6,fn:0});
});

import {HistoricalReviewQueue} from '../dist/git/remediation-review.js';
import {LocalOwnerVerifier} from '../dist/trust/owner.js';
test('historical review requires an exact fresh snapshot and local owner proof, never a write grant',async()=>{
 const previous=name+': '+arbitrary, proposed='enabled: true';
 const diff=['diff --git a/settings.yaml b/settings.yaml','--- a/settings.yaml','+++ b/settings.yaml','@@ -1 +1 @@','-'+previous,'+'+proposed].join('\n');
 const review=classifySecretReview(previous,proposed,diff,'settings.yaml');
 let binding='snapshot-a',now=1000,revision=1,calls=0;
 const load=async()=>({binding,review:{path:'settings.yaml',head_sha:'a'.repeat(40),read_only:true,source:'HEAD_TO_WORKTREE',review}});
 const queue=new HistoricalReviewQueue(load,()=>now);
 const selection={project_id:'project',repository_path:'.',path:'settings.yaml'};
 const auth=()=>{calls++;return new LocalOwnerVerifier(async()=>true).verify();};
 const records=[];
 const record=r=>records.push(r);
 let request=await queue.prepare(selection,revision);
 assert.equal(request.write_authorized,false);
 assert.equal(JSON.stringify(request).includes(arbitrary),false);
 binding='snapshot-b';
 await assert.rejects(queue.decide(request.review_id,'CONFIRMED_TEST_FIXTURE',()=>revision,auth,record),/CONTENT_CHANGED/);
 assert.equal(calls,0);
 request=await queue.prepare(selection,revision);
 await assert.rejects(queue.decide(request.review_id,'CONFIRMED_TEST_FIXTURE',()=>revision,async()=>{binding='snapshot-c';return auth();},record),/CONTENT_CHANGED/);
 assert.equal(records.length,0);
 request=await queue.prepare(selection,revision);
 revision++;
 await assert.rejects(queue.decide(request.review_id,'CONFIRMED_TEST_FIXTURE',()=>revision,auth,record),/AUTHORIZATION_CHANGED/);
 request=await queue.prepare(selection,revision);
 now+=300000;
 await assert.rejects(queue.decide(request.review_id,'CONFIRMED_TEST_FIXTURE',()=>revision,auth,record),/EXPIRED/);
 request=await queue.prepare(selection,revision);
 const receipt=await queue.decide(request.review_id,'CONFIRMED_TEST_FIXTURE',()=>revision,auth,record);
 assert.equal(receipt.owner_authenticated,true);assert.equal(receipt.write_authorized,false);
 assert.equal(records.length,1);
 await assert.rejects(queue.decide(request.review_id,'CONFIRMED_TEST_FIXTURE',()=>revision,auth,record),/NOT_PENDING/);
 request=await queue.prepare(selection,revision);
 const denied=await queue.decide(request.review_id,'REJECTED',()=>revision,()=>assert.fail('must not authenticate on rejection'),record);
 assert.equal(denied.owner_authenticated,false);assert.equal(denied.write_authorized,false);
});
test('historical local review refuses proposed credentials and high-confidence findings',async()=>{
 const selection={project_id:'project',repository_path:'.',path:'settings.yaml'};
 const fake=review=>async()=>({binding:'fixture',review:{head_sha:'a'.repeat(40),review}});
 const proposed=classifySecretReview('',name+': '+arbitrary,'','settings.yaml');
 const high=classifySecretReview(['gh','p_', 'Z'.repeat(36)].join(''),'','',selection.path);
 for(const r of [proposed,high])await assert.rejects(new HistoricalReviewQueue(fake(r)).prepare(selection,1),/NOT_ELIGIBLE/);
});


test('native Python stdin recognizes the ELP public SDK lookup, not the value',()=>{
 const sdkField=['ELP_FIREBASE_API','KEY'].join('_');
 const sourceField=['api','Key'].join('');
 const mapping=(expression,field=sdkField)=>'config = {'+lit(field)+': '+expression+'}';
 const lookup='sdk['+lit(sourceField)+']';
 const sample='sdk = get_public_config()\n'+mapping(lookup);
 // Preserve the original false-positive reproduction under the generic policy.
 assert.deepEqual(inspectSecretText(sample,'stdin.txt'),{blocked:true,rule:'CREDENTIAL_LITERAL'});
 for(const interpreter of ['python','python3','python3.12','python.exe','C:/Python312/python.exe']){
  assert.deepEqual(inspectNativeShellStdin(sample,interpreter,['-']),{blocked:false,rule:null});
 }
 // The same text does not acquire an exception in Git or a different execution context.
 assert.equal(hasSecretText(sample,'src/example.py'),true);
 for(const [command,args] of [['node',['-']],['python',['-c','print(0)']],['python',['script.py']],['not-python.exe',['-']],['python',[]]]){
  assert.equal(inspectNativeShellStdin(sample,command,args).blocked,true);
 }
 // Private fields, static values, concatenations, fallback expressions, and
 // credentials elsewhere in a script retain their original enforcement.
 const strong=['gh','p_', 'X'.repeat(36)].join('');
 const privateField=['refresh','Token'].join('');
 const blocked=[
  mapping(lit(arbitrary)),
  mapping(lookup+' + '+lit(arbitrary)),
  mapping(lookup+' or '+lit(arbitrary)),
  mapping('sdk['+lit(privateField)+']'),
  mapping(lookup,name),
  sample+'\n'+name+' = '+lit(arbitrary),
  sample+'\n'+auth+' = '+lit('Bearer '+arbitrary.repeat(2)),
  sample+'\nother = '+lit(strong),
  mapping(lookup+'[0]'),
 ];
 for(const [index,candidate] of blocked.entries()){
  const result=inspectNativeShellStdin(candidate,'python.exe',['-']);
  assert.equal(inspectSecretText(candidate,'stdin.txt').blocked,true,'baseline negative fixture '+index);
  assert.equal(result.blocked,true,'negative fixture '+index);
  assert.ok(!JSON.stringify(result).includes(arbitrary));
  assert.ok(!JSON.stringify(result).includes(strong));
 }
 // Unsupported spacing retains the generic scanner decision; this P0 is
 // not a rewrite of the existing heuristic detector.
 const alternate=sample.replace('sdk[','sdk [');
 assert.deepEqual(inspectNativeShellStdin(alternate,'python.exe',['-']),inspectSecretText(alternate,'stdin.txt'));
});

test('Node stdin distinguishes parsed runtime references from static values',()=>{
 const positive=[
   'const '+name+' = provider.current();',
   'const '+name+' = settings.header;',
   'const '+name+' = config.value ?? undefined;',
   'const headers = { '+auth+': config.header ?? undefined };'
 ];
 for(const sample of positive){
  assert.equal(inspectSecretText(sample,'stdin.txt').blocked,true);
  assert.deepEqual(inspectNativeShellStdin(sample,'node.exe',['-']),{blocked:false,rule:null});
  assert.equal(inspectNativeShellStdin(sample,'node.exe',['script.js']).blocked,true);
  assert.equal(inspectNativeShellStdin(sample,'python.exe',['-']).blocked,true);
 }
 const negative=[
   'const '+name+' = '+lit(arbitrary)+';',
   'const '+name+' = config.value ?? '+lit(arbitrary)+';',
   'const '+name+' = provider.current(); const '+auth+' = '+lit(arbitrary)+';',
   'const '+name+' = '+arbitrary+';',
   'const '+name+' = provider.current(); /*',
   'const '+name+' = provider.current(); const marker = '+lit(['gh','p_','Z'.repeat(36)].join(''))+';'
 ];
 for(const sample of negative)assert.equal(inspectNativeShellStdin(sample,'node.exe',['-']).blocked,true);
});

test('source-only callback type declarations preserve literal and stdin protection',()=>{
 const field=['access','Token'].join('');
 const examples=[
  'function create('+field+':()=>Promise<string>) {}',
  'type Options = { '+field+':()=>Promise<string> };',
  'type Options = { '+field+':(scope:string)=>Promise<string> };',
 ];
 for(const example of examples){
  assert.deepEqual(inspectSecretText(example,src),{blocked:false,rule:null});
  assert.equal(inspectNativeShellStdin(JSON.stringify({file:example}),'python.exe',['-c','writer']).blocked,true);
 }
 for(const example of [
  'type Options = { '+field+':()=>Promise<'+lit(arbitrary)+'> };',
  examples[0]+' const '+name+' = '+lit(arbitrary)+';',
  examples[0]+' const marker = '+lit(['gh','p_','Z'.repeat(36)].join(''))+';'
 ])assert.equal(inspectSecretText(example,src).blocked,true);
});
