import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanHistory } from './memory-history-ingestion.mjs';
import { buildPacket,prepareClaim } from './memory-history-extraction.mjs';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'history-extract-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const shard=join(dir,'conversations-000.json');
  const msg=(role,id,text,parent)=>({parent,message:{id,author:{role},create_time:1796000000,content:{content_type:"text",parts:[text]}}});
  const c={id:'c1',title:'CodePilot',current_node:'a2',mapping:{
    root:{parent:null},
    u1:msg('user','u1','CodePilot Worker 預設保留 3 天','root'),
    a1:msg('assistant','a1','Worker 支援分批執行','u1'),
    u2:msg('user','u2','CodePilot password is synthetic-placeholder','a1'),
    a2:msg('assistant','a2','Worker 應驗證資料','u2'),
    hidden:msg('user','hidden','Worker abandoned branch','root')
  }};
  const write=()=>writeFileSync(shard,JSON.stringify([c]));
  write();return {dir,c,write,index:scanHistory(dir)};
}
test('bounded packets preserve eligible anchors and omit sensitive/abandoned content',t=>{
  const f=fixture(t);const a=buildPacket(f.index,f.dir,'c1',0,2);
  assert.deepEqual(a.messages.map(m=>m.message_id),['u1','a1']);
  const b=buildPacket(f.index,f.dir,'c1',a.next_offset,2);
  assert.deepEqual(b.messages.map(m=>m.message_id),['a2']);
  assert.equal(b.omitted_in_page,1);assert.equal(b.next_offset,null);
  assert.ok(!JSON.stringify([a,b]).includes('synthetic-placeholder'));
  assert.throws(()=>buildPacket(f.index,f.dir,'c1',0,31),/INVALID_PACKET_BUDGET/);
});
test('prepare anchors exact evidence and explicit project mapping, never approves',t=>{
  const f=fixture(t),packet=buildPacket(f.index,f.dir,'c1');
  const route={label:'CodePilot-MCP',project_id:'p_'+'a'.repeat(32)};
  const claim={fingerprint:packet.fingerprint,project_label:route.label,project_id:route.project_id,kind:'architecture_decision',title:'Worker 保留期限',problem:'需要可調整期限',decision:'預設三天',changes:'歷史需求，未修改程式',verification:'原始使用者訊息',limitations:'尚未驗證現行實作',anchors:[packet.messages[0]]};
  const out=prepareClaim(f.index,f.dir,'c1',claim,[route]);
  assert.equal(out.source_ref,'ChatGPT export/conversations-000.json#conversation=c1&message=u1');
  assert.equal(out.source_kind,'file');
  assert.ok(!('approval' in out));assert.ok(!('anchors' in out));
  assert.throws(()=>prepareClaim(f.index,f.dir,'c1',claim,[]),/ROUTE_NOT_SELECTED/);
  assert.throws(()=>prepareClaim(f.index,f.dir,'c1',{...claim,anchors:[packet.messages[1]]},[route]),/USER_DECISION/);
  assert.throws(()=>prepareClaim(f.index,f.dir,'c1',{...claim,anchors:[{message_id:'u1',sha256:'0'.repeat(64)}]},[route]),/ANCHOR_NOT_ELIGIBLE/);
  f.c.mapping.u1.message.content.parts=['Worker changed'];f.write();
  assert.throws(()=>prepareClaim(f.index,f.dir,'c1',claim,[route]),/SOURCE_CHANGED_RESCAN/);
});
