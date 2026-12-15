import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const RULES = {
  'CodePilot-MCP': /\bcodepilot(?:[- ]mcp)?\b/i,
  ELP: /\b(?:english.learning.player|elp|firestore|drift)\b/i,
  'YouTube-Pipeline': /\b(?:yt_skill_manifest|yt_task_list|bbc.pipeline|firebase.publisher|workflow.coordinator|worker pool|publisher caption fast path)\b/i,
  Muse: /\bmuse\b.{0,60}\b(?:worker|coordinator|gateway|runtime)\b|\b(?:worker|coordinator|gateway|runtime)\b.{0,60}\bmuse\b/i,
  BlackCatNews: /\bblackcatnews\b|黑貓新聞/i,
  GBP: /\b(?:gbp|bff|bpmn)\b/i
};
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const SHARD = /^conversations-\d{3,}\.json$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const MAX_SHARD = 128 * 1024 * 1024;

function activeBranch(c) {
  const mapping = c.mapping ?? {};
  const seen = new Set();
  const active = [];
  let cursor = c.current_node;
  while (typeof cursor === 'string' && Object.hasOwn(mapping, cursor)) {
    if (seen.has(cursor)) throw Error('CONVERSATION_CYCLE');
    seen.add(cursor);
    const node = mapping[cursor];
    if (!node || typeof node !== 'object') throw Error('INVALID_NODE');
    const m = node.message;
    if (m && ['user', 'assistant'].includes(m.author?.role) && Array.isArray(m.content?.parts)) {
      const parts = m.content.parts.filter(x => typeof x === 'string');
      if (parts.length) active.push([m.author.role, m.id ?? cursor, parts]);
    }
    cursor = node.parent;
  }
  if (cursor != null) throw Error('MISSING_PARENT');
  return active.reverse();
}

export function scanHistory(source, previous = null) {
  if (previous && previous.schema !== 1) throw Error('INVALID_INDEX_SCHEMA');
  const old = new Map((previous?.candidates ?? []).map(row => [row.id, row]));
  const shards = [], candidates = [], ids = new Set();
  let total = 0;
  for (const name of readdirSync(source).filter(n => SHARD.test(n)).sort()) {
    const path = resolve(source, name), stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_SHARD) throw Error('UNSUPPORTED_SHARD:' + name);
    const bytes = readFileSync(path);
    const data = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(data)) throw Error('INVALID_SHARD:' + name);
    shards.push({ name, sha256: digest(bytes), conversations: data.length });
    for (const c of data) {
      total++;
      const id = c.id ?? c.conversation_id;
      if (typeof id !== 'string' || !ID.test(id) || ids.has(id)) throw Error('INVALID_OR_DUPLICATE_CONVERSATION_ID');
      ids.add(id);
      const active = activeBranch(c), title = typeof c.title === 'string' ? c.title : '';
      const labels = Object.entries(RULES).filter(([, re]) => re.test(title) ||
        active.filter(([role,,parts]) => role === 'user' && parts.some(part => re.test(part))).length >= 2
      ).map(([label]) => label).sort();
      if (!labels.length) continue;
      const fingerprint = digest(JSON.stringify([title, active, labels]));
      const prior = old.get(id);
      const unchanged = prior?.fingerprint === fingerprint;
      candidates.push({ id, shard: name, fingerprint, projects: labels,
        state: unchanged && prior.state === 'candidate_recorded' ? 'candidate_recorded' : 'pending',
        ...(unchanged && prior.state === 'candidate_recorded' ? { receipts: prior.receipts } : {}) });
    }
  }
  if (!shards.length) throw Error('NO_CONVERSATION_SHARDS');
  candidates.sort((a,b) => a.id.localeCompare(b.id));
  return { schema: 1, total, shards, candidates };
}

export function nextBatch(index, limit = 10) {
  if (index.schema !== 1 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw Error('INVALID_BATCH');
  return index.candidates.filter(c => c.state === 'pending').slice(0, limit);
}

export function recordCandidates(index, id, fingerprint, receipts) {
  const row = index.candidates.find(c => c.id === id);
  if (!row || !HASH.test(fingerprint) || row.fingerprint !== fingerprint) throw Error('STALE_CANDIDATE');
  if (!Array.isArray(receipts) || !receipts.length || receipts.length > 100 || receipts.some(r =>
    !r || !/^m_[a-f0-9]{32}$/.test(r.memory_id) || !/^p_[a-f0-9]{32}$/.test(r.project_id))) throw Error('INVALID_RECEIPTS');
  const clean = [...new Map(receipts.map(r => [r.project_id + ':' + r.memory_id, {project_id:r.project_id,memory_id:r.memory_id}])).values()];
  if (row.state === 'candidate_recorded' && JSON.stringify(row.receipts) !== JSON.stringify(clean)) throw Error('RECEIPT_CONFLICT');
  row.state = 'candidate_recorded';
  row.receipts = clean;
  return index;
}

function load(path) { return JSON.parse(readFileSync(path, 'utf8')); }
function save(path, value) {
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', {mode:0o600, flag:'wx'});
  renameSync(tmp, path);
}

function main() {
  const [action, indexArg, arg, extra, receiptFile] = process.argv.slice(2);
  if (!indexArg) throw Error('USAGE: scan INDEX SOURCE | next INDEX [LIMIT] | record INDEX ID FINGERPRINT RECEIPTS_JSON_FILE');
  const indexPath = resolve(indexArg);
  if (action === 'scan') {
    if (!arg) throw Error('SOURCE_REQUIRED');
    const source = resolve(arg);
    if (dirname(indexPath) === source && SHARD.test(basename(indexPath))) throw Error('INDEX_OVERLAPS_SOURCE');
    if (existsSync(indexPath) && !lstatSync(indexPath).isFile()) throw Error('INVALID_INDEX_PATH');
    const previous = existsSync(indexPath) ? load(indexPath) : null;
    const result = scanHistory(source, previous);
    save(indexPath, result);
    const projects = {};
    for (const c of result.candidates) for (const p of c.projects) projects[p] = (projects[p] ?? 0) + 1;
    console.log(JSON.stringify({total:result.total, shards:result.shards.length, candidates:result.candidates.length, pending:result.candidates.filter(c=>c.state==='pending').length, projects}));
  } else if (action === 'next') {
    console.log(JSON.stringify(nextBatch(load(indexPath), arg === undefined ? 10 : Number(arg))));
  } else if (action === 'record') {
    if (!arg || !extra || !receiptFile) throw Error('RECEIPT_ARGUMENTS_REQUIRED');
    save(indexPath, recordCandidates(load(indexPath), arg, extra, load(receiptFile)));
    console.log(JSON.stringify({state:'candidate_recorded', id:arg, approval:'not_attested'}));
  } else throw Error('UNKNOWN_ACTION');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) {
    // Never emit source text or JSON parse error excerpts.
    const code = error instanceof Error && /^[A-Z_]+(?::[a-zA-Z0-9_.-]+)?$/.test(error.message) ? error.message : 'HISTORY_INGESTION_FAILED';
    console.error(code);
    process.exitCode = 1;
  }
}
