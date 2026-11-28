export function percentile(values,p){if(!values.length)return null;return [...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];}
export function summarize(cases,k=5){
 const answered=cases.filter(c=>Object.keys(c.relevant).length),negative=cases.filter(c=>!Object.keys(c.relevant).length),exact=answered.filter(c=>c.exact&&Object.keys(c.relevant).length===1);
 const mean=(rows,f)=>rows.length?rows.reduce((s,c)=>s+f(c),0)/rows.length:null;
 const ranks=c=>[...new Set(c.retrieved)].slice(0,k);
 const hits=c=>ranks(c).filter(id=>c.relevant[id]>0).length;
 const dcg=grades=>grades.reduce((s,g,i)=>s+(2**g-1)/Math.log2(i+2),0);
 const returned=cases.reduce((s,c)=>s+ranks(c).length,0),matched=cases.reduce((s,c)=>s+hits(c),0);
 return {queries:cases.length,answerable:answered.length,negative:negative.length,exact:exact.length,
 recall_at_5:mean(answered,c=>hits(c)/Object.keys(c.relevant).length),
 precision_at_5:mean(cases,c=>hits(c)/k),attainable_precision_at_5:mean(cases,c=>Math.min(Object.keys(c.relevant).length,k)/k),
 returned_precision:returned?matched/returned:null,
 mrr:mean(answered,c=>{const rank=ranks(c).findIndex(id=>c.relevant[id]>0);return rank<0?0:1/(rank+1);}),
 ndcg_at_5:mean(answered,c=>dcg(ranks(c).map(id=>c.relevant[id]??0))/dcg(Object.values(c.relevant).sort((a,b)=>b-a).slice(0,k))),
 exact_top1:mean(exact,c=>Number(c.relevant[c.retrieved[0]]>0)),
 false_negative_rate:mean(answered,c=>Number(hits(c)===0)),
 no_answer_fp:mean(negative,c=>Number(c.retrieved.length>0)),returned,matched};
}
export function grouped(cases){const group=key=>Object.fromEntries([...new Set(cases.map(c=>c[key]))].map(v=>[v,summarize(cases.filter(c=>c[key]===v))]));return {overall:summarize(cases),category:group("category"),split:group("split")};}
