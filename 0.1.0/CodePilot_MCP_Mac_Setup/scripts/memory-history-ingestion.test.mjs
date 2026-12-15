import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanHistory, nextBatch, recordCandidates } from './memory-history-ingestion.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'history-ingestion-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const shard=join(dir,'conversations-000.json');
  const make=(id,title,text)=>({id,title,current_node:'u',mapping:{
    root:{parent:null},u:{parent:'root',message:{id:'u',author:{role:'user'},content:{parts:[text]}}},
    abandoned:{parent:'u',message:{id:'a',author:{role:'user'},content:{parts:['GBP BPMN']}}}
  }});
  return {dir,shard,make,put: data=>writeFileSync(shard,JSON.stringify(data))};
}
test('scan stores metadata only, ignores abandoned branches and unrelated chats',t=>{
  const f=fixture(t);
  f.put([f.make('c1','CodePilot','private fixture text'),f.make('c2','Other','ordinary conversation')]);
  const index=scanHistory(f.dir);
  assert.equal(index.total,2);
  assert.equal(index.candidates.length,1);
  assert.deepEqual(index.candidates[0].projects,['CodePilot-MCP']);
  assert.ok(!JSON.stringify(index).includes('private fixture text'));
  assert.equal(index.shards[0].sha256.length,64);
});
test('checkpoint resumes unchanged and resets changed conversation',t=>{
  const f=fixture(t);f.put([f.make('c1','ELP','original')]);
  const index=scanHistory(f.dir), row=nextBatch(index)[0];
  const receipt={project_id:'p_'+'a'.repeat(32),memory_id:'m_'+'b'.repeat(32)};
  assert.throws(()=>recordCandidates(index,'c1','0'.repeat(64),[receipt]),/STALE/);
  recordCandidates(index,'c1',row.fingerprint,[receipt,receipt]);
  assert.equal(nextBatch(scanHistory(f.dir,index)).length,0);
  f.put([f.make('c1','ELP','updated')]);
  assert.equal(nextBatch(scanHistory(f.dir,index)).length,1);
});
test('reject malformed, duplicate and cyclic records',t=>{
  const f=fixture(t);const c=f.make('c1','ELP','message');
  f.put([c,c]);assert.throws(()=>scanHistory(f.dir),/DUPLICATE/);
  c.mapping.root.parent='u';f.put([c]);assert.throws(()=>scanHistory(f.dir),/CYCLE/);
  f.put({bad:true});assert.throws(()=>scanHistory(f.dir),/INVALID_SHARD/);
});
test('recording is not approval and rejects unstructured receipts',t=>{
  const f=fixture(t);f.put([f.make('c1','ELP','text')]);
  const index=scanHistory(f.dir),row=nextBatch(index)[0];
  assert.throws(()=>recordCandidates(index,row.id,row.fingerprint,[{memory_id:'approved'}]),/INVALID_RECEIPTS/);
  assert.throws(()=>nextBatch(index,51),/INVALID_BATCH/);
});
