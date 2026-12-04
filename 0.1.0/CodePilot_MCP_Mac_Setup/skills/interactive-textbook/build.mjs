import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';
import {here,sha,readJson,makeModel,checkSnapshots,complete,safeFile,walk} from './model.mjs';
import {verifyRelease} from './verify.mjs';
const args=process.argv.slice(2),get=k=>args[args.indexOf(k)+1];
if(!args.includes('--source')||!args.includes('--output'))throw Error('Usage: node build.mjs --source <NIA-Learning> --output <new book root> [--prototype] [--require-complete]');
const root=fs.realpathSync(get('--source')),out=path.resolve(get('--output')),mode=args.includes('--prototype')?'prototype':'full';
if(out===root||out.startsWith(root+path.sep)||root.startsWith(out+path.sep))throw Error('OUTPUT_MUST_BE_SEPARATE');
if(fs.existsSync(out)&&fs.realpathSync(out)!==out)throw Error('OUTPUT_SYMLINK');
if(fs.existsSync(out)&&!fs.existsSync(path.join(out,'.codepilot-book'))&&fs.readdirSync(out).length)throw Error('OUTPUT_NOT_OWNED');
fs.mkdirSync(out,{recursive:true,mode:0o700});fs.writeFileSync(path.join(out,'.codepilot-book'),'nia-interactive-textbook-v1\n',{mode:0o600});
const {model,snapshots,editorial,file}=makeModel(root,mode);
if(args.includes('--require-complete')&&(model.metrics.pending||mode!=='full'))throw Error('INCOMPLETE_RESEARCH '+model.metrics.pending);
const pinned=path.join(root,'sources/nowinandroid');
if(execFileSync('git',['-C',pinned,'rev-parse','HEAD'],{encoding:'utf8'}).trim()!==model.baseline)throw Error('PINNED_SHA_MISMATCH');
const beforeGit=execFileSync('git',['-C',pinned,'status','--porcelain'],{encoding:'utf8'});
if(beforeGit.trim())throw Error('PINNED_SOURCE_DIRTY');
const releaseRoot=path.join(out,'releases');fs.mkdirSync(releaseRoot,{recursive:true});
const stage=fs.mkdtempSync(path.join(releaseRoot,'.build-'));
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const jsonScript=o=>JSON.stringify(o).replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/&/g,'\\u0026');
const relative=(a,b)=>path.posix.relative(path.posix.dirname(a),b)||path.posix.basename(b);
const put=(rel,data)=>{const f=path.join(stage,rel);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,data)};
const chapterPath=u=>'chapters/'+u+'.html';
const allowedTop=new Set(['01_Architecture','02_Data_Engineering','03_Modularization','04_Compose_Engineering','05_Testing','06_Performance_Engineering','evidence','diagrams','exercises','interactive']);
const allowedExt=new Set(['.md','.txt','.json','.mmd','.kt','.java','.py','.xml','.diff','.log','.kts','.gradle','.properties','.cjs','.js','.png','.jpg','.jpeg','.webp','.html']);
const sourceMap=new Map(model.units.map(u=>[u.source.path,chapterPath(u.id)]));
const published=new Map(),queued=new Set(),missing=new Set(),external=new Set();
const completed=model.units.filter(u=>complete(u.researchStatus)).map(u=>u.id);
function allowed(rel){return !rel.startsWith('../')&&!rel.startsWith('/')&&(allowedTop.has(rel.split('/')[0])||/^NIA_00_[A-Z_]+\.md$/.test(rel)||rel==='README.md'||rel==='progress.json'||rel==='curriculum.json')&&(!path.extname(rel)||allowedExt.has(path.extname(rel).toLowerCase()))}
function resolveRef(raw,source,dest,kind='link'){
 if(!raw)return '#';
 if(raw.startsWith('#'))return raw;
 if(/^https?:\/\//i.test(raw)){external.add(raw);return kind==='image'?null:raw}
 if(/^[a-z][a-z0-9+.-]*:/i.test(raw)||raw.startsWith('//')){missing.add(source+' -> '+raw);return null}
 let url=raw.split('#')[0].split('?')[0],frag=raw.includes('#')?'#'+raw.split('#').slice(1).join('#'):'';
 try{url=decodeURIComponent(url)}catch{missing.add(source+' -> '+raw);return null}
 const rel=path.posix.normalize(path.posix.join(path.posix.dirname(source),url)).replace(/\/$/,'');
 if(rel.startsWith('sources/nowinandroid/')){
  const sub=rel.slice('sources/nowinandroid/'.length);
  if(!sub.includes('..')&&kind==='link')return 'https://github.com/android/nowinandroid/blob/'+model.baseline+'/'+sub+frag;
 }
 if(sourceMap.has(rel))return relative(dest,sourceMap.get(rel))+frag;
 const ex=model.units.find(u=>u.explorer?.path===rel);if(ex&&kind==='link'&&!dest.startsWith('library/interactive/'))return relative(dest,'explorers/'+ex.id+'.html')+frag;
 if(!allowed(rel)||!fs.existsSync(path.join(root,rel))){missing.add(source+' -> '+raw);return null}
 try{return relative(dest,publish(rel))+frag}catch(e){missing.add(source+' -> '+raw+' ('+e.message+')');return null}
}
const md=new MarkdownIt({html:false,linkify:true,breaks:false,highlight:(s,l)=>{if(l&&hljs.getLanguage(l))try{return hljs.highlight(s,{language:l,ignoreIllegals:true}).value}catch{}return esc(s)}});
const defaultLink=md.renderer.rules.link_open||((t,i,o,e,r)=>r.renderToken(t,i,o));
md.renderer.rules.link_open=(t,i,o,e,r)=>{const raw=t[i].attrGet('href');const ref=resolveRef(raw,e.source,e.dest);t[i].attrSet('href',ref||'#unavailable-reference');if(!ref)t[i].attrJoin('class','missing');if(ref&&/^https?:/.test(ref)){t[i].attrSet('rel','noopener noreferrer');t[i].attrSet('target','_blank')}return defaultLink(t,i,o,e,r)};
const defaultImage=md.renderer.rules.image;
md.renderer.rules.image=(t,i,o,e,r)=>{const ref=resolveRef(t[i].attrGet('src'),e.source,e.dest,'image');if(!ref)return '<span class="missing">[圖片未內嵌：'+esc(t[i].content)+']</span>';t[i].attrSet('src',ref);t[i].attrSet('loading','lazy');return defaultImage(t,i,o,e,r)};
md.renderer.rules.heading_open=(tokens,i,o,e,r)=>{const t=tokens[i],title=tokens[i+1]?.content||'';const m=title.match(/^(\d+)\.\s/);let id=t.tag==='h2'&&m?'section-'+m[1]:title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu,'').trim().replace(/\s+/g,'-')||'heading';let base=id,j=2;while(e.ids.has(id))id=base+'-'+j++;e.ids.add(id);t.attrSet('id',id);return r.renderToken(tokens,i,o)};
md.renderer.rules.table_open=()=>'<div class="scroll"><table>';
md.renderer.rules.table_close=()=>'</table></div>';
function markdown(raw,source,dest){return md.render(raw,{source,dest,ids:new Set()})}
function link(file,dest,label){return '<a href="'+esc(relative(dest,publish(file.path)))+'">'+esc(label||file.path)+'</a>'}
function publish(rel){
 if(published.has(rel))return published.get(rel);
 if(!allowed(rel))throw Error('NOT_ALLOWED '+rel);
 const abs=path.join(root,rel),real=fs.realpathSync(abs);if(abs!==real||!abs.startsWith(root+path.sep))throw Error('UNSAFE_PATH '+rel);
 const stat=fs.statSync(abs);let dest='library/'+rel;
 if(stat.isDirectory()){dest+='/index.html';published.set(rel,dest);queued.add(rel);return dest}
 if(!stat.isFile()||stat.size>10*1024*1024)throw Error('FILE_LIMIT '+rel);
 file(rel);
 if(!/\.(png|jpe?g|webp|html)$/i.test(rel))dest+='.html';
 published.set(rel,dest);queued.add(rel);return dest;
}
function sidebar(dest,unit){
 const groups=new Map();for(const u of model.units){if(!groups.has(u.batch))groups.set(u.batch,[]);groups.get(u.batch).push(u)}
 return [...groups].map(([batch,items])=>'<h3>'+esc(batch)+'</h3>'+items.map(u=>'<a '+(u.id===unit?'aria-current="page" ':'')+'href="'+relative(dest,chapterPath(u.id))+'"><small>'+u.id+' <span data-unit-read="'+u.id+'"></span></small><br>'+esc(u.subtitle||u.title)+(complete(u.researchStatus)?'':' · 待研究')+'</a>').join('')).join('')
}
const csp="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; frame-src 'self'; connect-src 'none'; media-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
function shell(dest,title,body,data={},toc=''){
 const base=relative(dest,'assets/theme.css'),script=relative(dest,'assets/reader.js'),nav=[['index.html','首頁'],['search.html','搜尋'],['graph.html','知識圖譜'],['glossary.html','術語'],['progress.html','學習進度']].map(([f,t])=>'<a href="'+relative(dest,f)+'">'+t+'</a>').join('');
 return '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="'+esc(csp)+'"><title>'+esc(title)+' | NIA 電子教科書</title><link rel="stylesheet" href="'+base+'"></head><body><a class="skip" href="#main">跳至正文</a><header><a class="brand" href="'+relative(dest,'index.html')+'">NIA · 互動技術電子書</a><nav>'+nav+'</nav></header><div class="layout"><aside class="sidebar" aria-label="章節目錄"><div class="compact">閱讀進度 <span data-read-count></span></div><div class="bar"><span data-read-bar></span></div>'+sidebar(dest,data.unit)+'</aside><main id="main"><div class="mobile-nav"><label for="jump">跳至章節</label><select id="jump"><option value="">選擇章節</option>'+model.units.map(u=>'<option value="'+relative(dest,chapterPath(u.id))+'" '+(u.id===data.unit?'selected':'')+'>'+esc(u.id+' '+u.subtitle)+'</option>').join('')+'</select></div>'+body+'<div id="unavailable-reference" class="compact">本地出版未收錄的連結：<a href="'+relative(dest,'build-report.json')+'">建構報告</a>。</div><footer>私有本地版本 · 固定原始碼 '+model.baseline+' · 研究完成與個人閱讀進度分開</footer></main><aside class="toc" aria-label="本頁內容">'+toc+'</aside></div><script type="application/json" id="page-data">'+jsonScript({bookId:model.bookId,completed,...data})+'</script>'+(data.mermaid?'<script defer src="'+relative(dest,'assets/mermaid.min.js')+'"></script>':'')+'<script defer src="'+script+'"></script></body></html>'
}
function status(u){return '<span class="status '+(!complete(u.researchStatus)?'pending':'')+'">'+esc(({VERIFIED:'範圍內已驗證',STATIC_RESEARCHED:'靜態研究完成',NOT_STARTED:'待研究',IN_RESEARCH:'研究中'})[u.researchStatus])+'</span>'}
function simBlock(u){const s=u.study;if(!s)return '';const controls={architecture:[['next','下一步：收藏資料流']],flow:[['cold','Cold Flow'],['hot','Shared 模型'],['collect','新增 Collector'],['stop','停止 Collector']],effect:[['enter','Enter'],['recompose','Recompose'],['change','Change Key'],['leave','Leave']],undo:[['remove1','Remove 1'],['remove2','Remove 2'],['undo','Undo']]};
 return '<section class="panel" id="study"><p class="eyebrow">GUIDED LEARNING · 編輯導讀</p><h2>學習路徑</h2><p>'+esc(s.summary)+'</p><ol>'+s.steps.map(t=>'<li>'+esc(t)+'</li>').join('')+'</ol><h3>操作實驗</h3><div class="notice">教學模型：重播已知概念，非 Android / Kotlin runtime。真實驗證請讀原始報告。</div><div id="sim"><div class="controls">'+[...controls[s.sim],['reset','Reset']].map(([a,b])=>'<button type="button" data-sim-action="'+a+'">'+esc(b)+'</button>').join('')+'</div><div class="grid"><div><strong>狀態</strong><pre id="sim-state"></pre></div><div><strong>執行軌跡</strong><pre class="simlog" id="sim-log"></pre></div></div></div></section>'
}
function quizBlock(u){if(!u.study)return '';return '<section class="panel quiz" id="quiz"><h2>章節自測</h2><p>原始研究節次為解答依據。閱讀測驗不代表 MASTERED。</p><form id="quiz-form">'+u.study.quiz.map((q,i)=>'<fieldset><legend>'+String(i+1)+'. '+esc(q.q)+'</legend>'+q.options.map((o,j)=>'<label><input type="radio" name="q'+i+'" value="'+j+'"> '+esc(o)+'</label>').join('')+'<output hidden id="answer-'+i+'"></output><a href="#section-'+q.sourceSection+'">解答依據：原始研究第 '+q.sourceSection+' 節</a></fieldset>').join('')+'<div class="controls"><button type="submit" class="primary">提交</button><button type="button" id="quiz-reset">重置</button><strong id="quiz-score" aria-live="polite"></strong></div></form></section>'}
function chapter(u,i){
 const dest=chapterPath(u.id),originalBytes=fs.readFileSync(safeFile(root,u.source.path)),raw=originalBytes.toString('utf8');
 const rawPath='originals/'+u.id+'.md';put(rawPath,originalBytes);
 const links=u.prerequisites.map(k=>model.units.find(v=>v.id===k)?'<a href="'+relative(dest,chapterPath(k))+'">'+k+'</a>':esc(k)+'（完整版本）').join(' · ');
 const topic='<section class="panel" id="topics"><h2>正式課綱</h2><p>'+esc(u.outcome)+'</p><ol>'+u.topics.map(t=>'<li id="topic-'+t.id.replace('.','-')+'"><code>'+t.id+'</code> '+esc(t.title)+'</li>').join('')+'</ol><p class="compact">建議先備章節（編輯建議）：'+(links||'基礎入口')+'</p></section>';
 const study=simBlock(u)|| (complete(u.researchStatus)?'<section class="panel" id="study"><p class="eyebrow">READING ROUTE · 閱讀導航</p><h2>本章閱讀路徑</h2><p>先確認學習目標，再閱讀概念及原始碼，最後檢查測試範圍並完成實作。原始知識評量保留於第12節。</p><div class="grid">'+[[1,'學習目標'],[2,'概念基礎'],[3,'原始碼追查'],[5,'端到端執行'],[10,'實作練習'],[11,'測試驗收'],[12,'知識評量']].map(([n,l])=>'<a class="tile" href="#section-'+n+'"><strong>'+n+'. '+l+'</strong></a>').join('')+'</div></section>':''),quiz=quizBlock(u);
 const sourceHeader='<p class="meta">原始檔 '+esc(u.source.path)+'<br>SHA-256 '+u.source.sha256+'<br><a href="'+relative(dest,rawPath)+'" download>保存原始 Markdown</a></p>';
 const original='<article id="original"><p class="eyebrow">'+(u.source.kind==='research'?'ORIGINAL RESEARCH · 完整保留':'ORIGINAL PLAN · 尚未完成研究')+'</p>'+sourceHeader+markdown(raw,u.source.path,dest)+'</article>';
 const diagrams=u.diagrams.length?'<section class="panel" id="diagrams"><h2>原始架構圖</h2>'+u.diagrams.map(d=>{let text=fs.readFileSync(safeFile(root,d.path),'utf8');return '<details><summary>'+esc(path.basename(d.path))+'</summary><div class="mermaid">'+esc(text.replace(/%%\{[\s\S]*?\}%%/g,'').replace(/^.*:.*$/gm,line=>/^\s*sequenceDiagram\b/.test(text)?line.replace(/;/g,'；'):line))+'</div><details><summary>原始 Mermaid</summary><pre>'+esc(text)+'</pre></details></details>'}).join('')+'</section>':'';
 const explorer=u.explorer?'<section class="panel" id="explorer"><h2>原始 Interactive Explorer</h2><p>原互動教材於獨立 sandbox 執行；已限制外部網路。<a href="'+relative(dest,'explorers/'+u.id+'.html')+'">全頁閱讀模式</a></p><iframe loading="lazy" sandbox="allow-scripts" title="'+esc(u.title)+' 原始互動實驗" src="'+relative(dest,publish(u.explorer.path))+'"></iframe></section>':'';
 if(u.explorer){const ex='explorers/'+u.id+'.html';put(ex,shell(ex,u.title+' Explorer','<div class="panel"><a href="'+relative(ex,dest)+'">← 返回章節</a><h1>'+esc(u.title)+'</h1><iframe style="height:85vh" sandbox="allow-scripts" title="互動實驗" src="'+relative(ex,publish(u.explorer.path))+'"></iframe></div>'))}
 const evidence=u.evidence.length?'<section class="panel" id="evidence"><h2>驗證與來源</h2><p class="compact">既有研究紀錄，未重新執行 Android 實驗。私有本地證據，禁止直接公開部署。</p>'+Object.entries(u.verification).map(([k,v])=>'<details><summary>'+esc(k)+'</summary><p>'+esc(v)+'</p></details>').join('')+u.evidence.map(f=>'<p class="evidence-label">'+link(f,dest)+'<br><code>'+f.sha256+'</code></p>').join('')+'</section>':'';
 const notes=complete(u.researchStatus)?'<section class="panel" id="notes"><h2>個人閱讀紀錄</h2><div class="controls"><button id="read-toggle" type="button">標記已讀</button></div><label for="note">我的筆記（本機瀏覽器）</label><textarea class="note" id="note"></textarea><p class="compact" id="storage-status">只影響閱讀進度，不修改研究知識庫。</p></section>':'';
 const pager='<div class="pager">'+(i?'<a href="'+relative(dest,chapterPath(model.units[i-1].id))+'">← '+model.units[i-1].id+'</a>':'<a href="../index.html">← 首頁</a>')+(i+1<model.units.length?'<a href="'+relative(dest,chapterPath(model.units[i+1].id))+'">'+model.units[i+1].id+' →</a>':'')+'</div>';
 const head='<section class="panel"><p class="eyebrow">'+esc(u.batch)+' / '+u.id+'</p><h1>'+esc(u.title)+'</h1><p>'+esc(u.subtitle)+'</p>'+status(u)+'<p class="meta">來源型態：'+(u.source.kind==='research'?'研究正文':'僅課綱')+' · 學習者：'+esc(u.mastery)+'</p>'+(!complete(u.researchStatus)?'<p class="notice warn">尚未完成正式研究。本章僅出版現有課綱與先備關係，無虛構實驗、正文或驗收。</p>':'')+'</section>';
 const toc='<strong>本頁</strong>'+[['topics','課綱'],...(study?[['study','導讀與模擬']]:[]),...(explorer?[['explorer','原始互動']]:[]),['original','完整原文'],...u.sections.map(s=>['section-'+s.number,s.number+'. '+s.title]),...(diagrams?[['diagrams','架構圖']]:[]),...(evidence?[['evidence','驗證證據']]:[]),...(quiz?[['quiz','測驗']]:[]),...(notes?[['notes','閱讀紀錄']]:[])].map(([id,t])=>'<a href="#'+id+'">'+esc(t)+'</a>').join('');
 put(dest,shell(dest,u.id+' '+u.title,head+topic+study+explorer+original+diagrams+evidence+quiz+notes+pager,{unit:u.id,study:u.study,mermaid:!!diagrams},toc));
}
try{
 put('assets/theme.css',fs.readFileSync(path.join(here,'theme.css')));
 put('assets/reader.js',fs.readFileSync(path.join(here,'reader.js')));
 put('assets/mermaid.min.js',fs.readFileSync(path.join(here,'node_modules/mermaid/dist/mermaid.min.js')));
 put('content.json',JSON.stringify(model,null,2)+'\n');put('content.schema.json',fs.readFileSync(path.join(here,'content.schema.json')));put('learning-graph.json',JSON.stringify(model.graph,null,2)+'\n');
 model.units.forEach(chapter);
 const stats=model.metrics;
 const batches=[...new Set(model.units.map(u=>u.batch))];
 const cards=batches.map(b=>'<section class="panel"><h2>'+esc(b)+'</h2><div class="grid">'+model.units.filter(u=>u.batch===b).map(u=>'<a class="tile" href="'+chapterPath(u.id)+'"><span class="eyebrow">'+u.id+'</span><strong>'+esc(u.subtitle)+'</strong><p>'+esc(u.title)+'</p>'+status(u)+'</a>').join('')+'</div></section>').join('');
 put('index.html',shell('index.html','首頁','<section class="panel"><p class="eyebrow">NOW IN ANDROID · INTERACTIVE TECHNICAL TEXTBOOK</p><h1>從原始碼到工程實作</h1><p>保留 NIA-Learning 的完整研究、可追溯的實驗證據、互動模擬與個人學習路徑。</p><div class="grid">'+[['課程章節',stats.units],['正式研究',stats.researched],['範圍驗證',stats.verified],['待研究',stats.pending],['課綱知識點',stats.topics],['既有互動頁',stats.explorers]].map(([k,v])=>'<div class="tile"><span class="compact">'+k+'</span><div class="metric">'+v+'</div></div>').join('')+'</div><div class="notice">'+(mode==='prototype'?'四章原型 · 不包含其餘正式課程。':'完整 36 章出版結構 · 未研究章節只顯示既有課綱。')+' 這是私人本機電子書，不是已公開發布或重新驗證的 App。</div><div class="controls"><a href="'+chapterPath(model.units[0].id)+'">開始閱讀 →</a><a href="graph.html">探索知識圖譜 →</a></div></section>'+cards));
 const search=model.units.map(u=>({id:u.id,title:u.title,subtitle:u.subtitle,status:u.researchStatus,href:chapterPath(u.id),text:[u.id,u.title,u.subtitle,...u.topics.map(t=>t.title),fs.readFileSync(safeFile(root,u.source.path),'utf8')].join(' ')}));
 put('search.html',shell('search.html','全文搜尋','<section class="panel"><h1>全文搜尋</h1><label for="search">關鍵字（空格代表 AND）</label><input type="search" id="search" placeholder="例如 StateFlow、Undo、WindowInsets"><p id="search-count" aria-live="polite"></p><div class="grid" id="results"></div></section>',{search}));
 put('graph.html',shell('graph.html','Learning Graph','<section class="panel"><h1>Learning Graph</h1><p>章節及知識點：'+stats.nodes+' 個節點；'+stats.edges+' 條關係。前置依賴為編輯建議，包含關係來自正式課綱；不等同原始程式依賴。</p><label for="graph-select">探索章節</label><select id="graph-select">'+model.units.map(u=>'<option value="'+u.id+'">'+esc(u.id+' '+u.subtitle)+'</option>').join('')+'</select><div id="graph-visual" class="graph-visual" aria-label="章節先備與後續關係"></div><div class="graph-box"><h3>建議先備</h3><div class="graph-row" id="graph-before"></div><div class="graph-current" id="graph-current"></div><h3>後續知識</h3><div class="graph-row" id="graph-after"></div><h3>細分主題</h3><div class="graph-row" id="graph-topics"></div></div><p><a href="learning-graph.json">圖譜 JSON</a></p></section>',{graph:model.graph}));
 put('glossary.html',shell('glossary.html','Glossary','<section class="panel"><h1>術語索引</h1><p>初版選編術語，未涵蓋所有概念。</p><dl>'+editorial.glossary.filter(x=>model.units.some(u=>u.id===x[2])).map(([k,v,u])=>'<dt><strong>'+esc(k)+'</strong></dt><dd>'+esc(v)+' · <a href="'+chapterPath(u)+'">'+u+'</a></dd>').join('')+'</dl></section>'));
 put('progress.html',shell('progress.html','閱讀進度','<section class="panel"><h1>個人學習進度</h1><p>已讀 <strong data-read-count></strong> 完成研究章節</p><div class="bar"><span data-read-bar></span></div><p>使用瀏覽器 localStorage。學習進度不修改 NIA-Learning；待研究章節不計入分母。</p><button id="export">匯出閱讀紀錄 JSON</button><p id="storage-status"></p></section><section class="panel"><h2>章節狀態</h2>'+model.units.map(u=>'<p><span data-unit-read="'+u.id+'"></span> <a href="'+chapterPath(u.id)+'">'+u.id+' '+esc(u.subtitle)+'</a> · '+status(u)+'</p>').join('')+'</section>'));
 // Preserve local PNG assets used by existing explorers even if URLs assembled dynamically.
 for(const u of model.units.filter(u=>u.explorer))for(const rel of walk(root,'evidence').filter(x=>x.includes(u.id)&&/\.(png|jpe?g|webp)$/i.test(x)))publish(rel);
 const frameCsp="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
 for(const rel of queued){
  const dest=published.get(rel),abs=path.join(root,rel);
  if(fs.statSync(abs).isDirectory()){
   const entries=fs.readdirSync(abs,{withFileTypes:true}).filter(d=>!d.isSymbolicLink()&&allowed(rel+'/'+d.name)).flatMap(d=>{try{return ['<li><a href="'+esc(relative(dest,publish(rel+'/'+d.name)))+'">'+esc(d.name)+'</a></li>']}catch{return []}});
   put(dest,shell(dest,rel,'<article><h1>'+esc(rel)+'</h1><ul>'+entries.join('')+'</ul></article>'));continue
  }
  if(/\.(png|jpe?g|webp)$/i.test(rel)){put(dest,fs.readFileSync(abs));continue}
  let raw=fs.readFileSync(abs,'utf8');
  if(rel.endsWith('.html')){
   // Only known explorer files, self-contained script in an opaque-origin iframe.
   if(!model.units.some(u=>u.explorer?.path===rel)){put(dest,shell(dest,rel,'<article><h1>'+esc(rel)+'</h1><pre class="file-viewer">'+esc(raw)+'</pre></article>'));continue}
   raw=raw.replace(/<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/gi,'');
   raw=raw.replace(/<head(?:\s[^>]*)?>/i,m=>m+'<meta http-equiv="Content-Security-Policy" content="'+esc(frameCsp)+'">');
   raw=raw.replace(/\b(href|src)=(["'])([^"']+)\2/gi,(m,k,q,url)=>{if(url.startsWith('#')||url.startsWith('data:'))return m;let ref=resolveRef(url,rel,dest,k.toLowerCase()==='src'?'image':'link');return k+'='+q+esc(ref||'#unavailable-reference')+q});
   put(dest,raw);continue
  }
  const content=rel.endsWith('.md')?markdown(raw,rel,dest):'<pre class="file-viewer">'+esc(raw)+'</pre>';
  put(dest,shell(dest,rel,'<article><p class="eyebrow">LOCAL SOURCE / EVIDENCE · READ ONLY</p><h1>'+esc(rel)+'</h1><p class="meta">SHA-256 '+snapshots.get(rel)+'</p>'+content+'</article>'));
 }
 checkSnapshots(root,snapshots);
 if(execFileSync('git',['-C',pinned,'status','--porcelain'],{encoding:'utf8'})!==beforeGit)throw Error('PINNED_CHANGED');
 const skillHashes=Object.fromEntries(['build.mjs','model.mjs','content.schema.json','editorial.json','theme.css','reader.js','package-lock.json','verify.mjs'].map(f=>[f,sha(fs.readFileSync(path.join(here,f)))]));
 const inputHashes=Object.fromEntries([...snapshots].sort(([a],[b])=>a.localeCompare(b)));
 const id=mode+'-'+sha(JSON.stringify({inputHashes,skillHashes,mode})).slice(0,18);
 const report={releaseId:id,mode,metrics:stats,sourceHashes:inputHashes,skillHashes,missingReferences:[...missing].sort(),externalReferences:external.size,privateLocalOnly:true,pinnedClean:true};
 put('build-report.json',JSON.stringify(report,null,2)+'\n');
 const outputFiles=walk(stage,'').filter(f=>f!=='manifest.json');
 put('manifest.json',JSON.stringify({releaseId:id,files:Object.fromEntries(outputFiles.map(f=>[f,sha(fs.readFileSync(path.join(stage,f)))]))},null,2)+'\n');
 verifyRelease(stage);
 checkSnapshots(root,snapshots);
 const final=path.join(releaseRoot,id);
 if(fs.existsSync(final)){verifyRelease(final);fs.rmSync(stage,{recursive:true,force:true})}else fs.renameSync(stage,final);
 const pointer=path.join(out,mode==='prototype'?'prototype.json':'latest.json');const tmp=pointer+'.'+process.pid+'.tmp';
 fs.writeFileSync(tmp,JSON.stringify({releaseId:id,path:'releases/'+id+'/index.html',metrics:stats},null,2)+'\n');fs.renameSync(tmp,pointer);
 const entry=mode==='prototype'?'prototype.html':'index.html';const home=path.join(out,entry+'.'+process.pid+'.tmp');fs.writeFileSync(home,'<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=releases/'+id+'/index.html"><a href="releases/'+id+'/index.html">開啟電子書</a>');fs.renameSync(home,path.join(out,entry));
 fs.copyFileSync(path.join(here,'serve.mjs'),path.join(out,'serve.mjs'));
 fs.writeFileSync(path.join(out,'Open-NIA-Book.command'),'#!/bin/zsh\nset -e\ncd "$(dirname "$0")"\nif ! command -v node >/dev/null; then echo "請先安裝 Node.js 或直接開啟 index.html"; exit 1; fi\nnode ./serve.mjs "$PWD" 8765 --open\n',{mode:0o700});
 fs.chmodSync(path.join(out,'Open-NIA-Book.command'),0o700);
 console.log(JSON.stringify({ok:true,releaseId:id,output:final,metrics:stats,missingReferences:report.missingReferences.length},null,2));
}catch(e){fs.rmSync(stage,{recursive:true,force:true});throw e}
