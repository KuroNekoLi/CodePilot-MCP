import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hash = x => createHash('sha256').update(x).digest('hex');
const SHARD = /^conversations-\d{3,}\.json$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
// Conservative screening, not a complete sensitive-data detector.
const SENSITIVE = /password|passwd|credential|secret|bearer|api[ _-]?key|access[ _-]?token|private[ _-]?key|密碼|憑證|金鑰|https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|[a-f0-9]{32,}|[A-Za-z0-9_+/=-]{48,}/i;
const ENGINEERING = /codepilot|\bmcp\b|\belp\b|firebase|firestore|flutter|drift|worker|coordinator|publisher|runtime|\bgbp\b|\bbff\b|bpmn|字幕|教材|架構|同步|部署|驗收|保留|相容|subagent|\basr\b/i;

export function sourceMessages(index, source, id) {
  if (index.schema !== 1 || !ID.test(id)) throw Error('INVALID_INDEX_OR_ID');
  const row = index.candidates.find(c => c.id === id);
  if (!row || !SHARD.test(row.shard)) throw Error('UNKNOWN_CANDIDATE');
  const shard = index.shards.find(s => s.name === row.shard);
  const path = resolve(source, row.shard), stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 128*1024*1024) throw Error('UNSUPPORTED_SHARD');
  const bytes = readFileSync(path);
  if (!shard || hash(bytes) !== shard.sha256) throw Error('SOURCE_CHANGED_RESCAN');
  const data = JSON.parse(bytes.toString('utf8'));
  const c = data.find(c => (c.id ?? c.conversation_id) === id);
  if (!c) throw Error('SOURCE_NOT_FOUND');
  const mapping = c.mapping ?? {}, seen = new Set(), active = [], times = new Map(), visible = new Set();
  let cursor = c.current_node;
  while (typeof cursor === 'string' && Object.hasOwn(mapping,cursor)) {
    if (seen.has(cursor)) throw Error('CONVERSATION_CYCLE');
    seen.add(cursor);
    const node = mapping[cursor], m = node.message;
    if (m && ['user','assistant'].includes(m.author?.role) && Array.isArray(m.content?.parts)) {
      const parts = m.content.parts.filter(x => typeof x === 'string');
      if (parts.length) {
        const mid = m.id ?? cursor;
        active.push([m.author.role,mid,parts]);
        if (m.content.content_type === "text" && !m.metadata?.is_visually_hidden && (!m.channel || m.channel === "final") && (!m.recipient || m.recipient === "all")) visible.add(mid);
        if (Number.isFinite(m.create_time)) times.set(mid,new Date(m.create_time*1000).toISOString());
      }
    }
    cursor = node.parent;
  }
  if (cursor != null) throw Error('MISSING_PARENT');
  active.reverse();
  if (hash(JSON.stringify([typeof c.title==='string'?c.title:'',active,row.projects])) !== row.fingerprint) throw Error('STALE_CANDIDATE');
  return {row, active, times, visible};
}

export function buildPacket(index, source, id, offset=0, limit=12, maxChars=6000) {
  if (!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>30||!Number.isInteger(maxChars)||maxChars<500||maxChars>12000) throw Error('INVALID_PACKET_BUDGET');
  const {row,active,times,visible} = sourceMessages(index,source,id);
  const messages=[]; let used=0, cursor=offset, omitted=0;
  while (cursor<active.length && messages.length<limit) {
    const [role,mid,parts]=active[cursor];
    const content=parts.join('\n');
    // Do not emit partial messages: an omitted source is not evidence.
    if (!ID.test(mid)||!visible.has(mid)||!times.has(mid)||SENSITIVE.test(content)||!ENGINEERING.test(content)||content.length>1500||content.length>maxChars) {cursor++;omitted++;continue;}
    if (used+content.length>maxChars) break;
    messages.push({message_id:mid,role,observed_at:times.get(mid),text:content,sha256:hash(content)});
    used+=content.length;cursor++;
  }
  return {schema:1,source_class:'untrusted_historical_text',conversation_id:id,shard:row.shard,fingerprint:row.fingerprint,project_leads:row.projects,offset,next_offset:cursor<active.length?cursor:null,total_messages:active.length,omitted_in_page:omitted,messages};
}

const KINDS=new Set(['incident','architecture_decision','implementation','verification']);
const FIELDS={title:200,problem:700,decision:700,changes:700,verification:600,limitations:500};
export function prepareClaim(index,source,id,claim,allowedRoutes) {
  const {row,active,times,visible}=sourceMessages(index,source,id);
  if (claim.fingerprint!==row.fingerprint||!KINDS.has(claim.kind)||!Array.isArray(allowedRoutes)) throw Error('INVALID_CLAIM');
  if (!row.projects.includes(claim.project_label)||!allowedRoutes.some(r=>r.label===claim.project_label&&r.project_id===claim.project_id)||!/^p_[a-f0-9]{32}$/.test(claim.project_id)) throw Error('ROUTE_NOT_SELECTED');
  if (!Array.isArray(claim.anchors)||claim.anchors.length<1||claim.anchors.length>5) throw Error('INVALID_ANCHORS');
  const anchors=claim.anchors.map(a=>{
    const found=active.find(([,mid])=>mid===a.message_id);
    if (!found||!ID.test(a.message_id)||!visible.has(a.message_id)||!times.has(a.message_id)) throw Error('UNKNOWN_ANCHOR');
    const content=found[2].join('\n');
    if (hash(content)!==a.sha256||SENSITIVE.test(content)||!ENGINEERING.test(content)||content.length>1500) throw Error('ANCHOR_NOT_ELIGIBLE');
    return {message_id:a.message_id,role:found[0],observed_at:times.get(a.message_id)};
  });
  if (claim.kind==='architecture_decision'&&!anchors.some(a=>a.role==='user')) throw Error('USER_DECISION_ANCHOR_REQUIRED');
  const fields={};
  for(const [key,max] of Object.entries(FIELDS)){
    const v=claim[key];
    if(typeof v!=='string'||!v.trim()||v.length>max||SENSITIVE.test(v)) throw Error('INVALID_CLAIM_FIELD');
    fields[key]=v.trim();
  }
  const observed_at=anchors.map(a=>a.observed_at).sort().at(-1);
  const source_ref='ChatGPT export/'+row.shard+'#conversation='+id+'&message='+anchors.map(a=>a.message_id).join(',');
  if(source_ref.length>600) throw Error('SOURCE_REF_TOO_LONG');
  return {project_id:claim.project_id,kind:claim.kind,source_kind:'file',source_ref,
    observed_at,...fields};
}

function main(){
  const [action,indexPath,source,id,arg,extra]=process.argv.slice(2);
  if(!action||!indexPath||!source||!id) throw Error('USAGE');
  const index=JSON.parse(readFileSync(indexPath,'utf8'));
  if(action==='packet') console.log(JSON.stringify(buildPacket(index,source,id,arg===undefined?0:Number(arg),extra===undefined?12:Number(extra))));
  else if(action==='prepare') {
    if(!arg||!extra) throw Error('CLAIM_AND_ROUTES_REQUIRED');
    console.log(JSON.stringify(prepareClaim(index,source,id,JSON.parse(readFileSync(arg,'utf8')),JSON.parse(readFileSync(extra,'utf8')))));
  }else throw Error('UNKNOWN_ACTION');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{main();}catch(e){console.error(e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:'HISTORY_EXTRACTION_FAILED');process.exitCode=1;}
}
