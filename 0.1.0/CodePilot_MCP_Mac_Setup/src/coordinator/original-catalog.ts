import { z } from "zod";
import { canonicalHash, sha256, topicSchema, verifyScript } from "./original-content-contract.js";
type CatalogTurn = [text:string, translation:string, factIds:string[]];

const water = {
  title: "The water cycle",
  sources: [{
    url: "https://www.usgs.gov/water-science-school/science/atmosphere-and-water-cycle",
    publisher: "USGS Water Science School", publishedAt: "2019-06-08T00:00:00Z",
    evidence: "Surface water evaporates, water vapor can condense into clouds, and precipitation returns water to Earth."
  }],
  facts: [
    {id:"evaporation",text:"Liquid water can evaporate into water vapor.",source:0},
    {id:"clouds",text:"Water vapor can condense into small droplets that form clouds.",source:0},
    {id:"rain",text:"Water can return to the ground as precipitation, including rain.",source:0}
  ],
  A1: [
    ["The sun warms water in a lake.","太陽讓湖水變暖。",["evaporation"]],
    ["Some water turns into vapor and rises into the air.","有些水變成水蒸氣，升到空中。",["evaporation"]],
    ["High in the sky, vapor can turn into tiny drops.","在高空，水蒸氣可以變成小水滴。",["clouds"]],
    ["Many tiny drops make a cloud.","許多小水滴形成雲。",["clouds"]],
    ["When drops grow large enough, they can fall as rain.","水滴變得夠大時，就可能變成雨落下。",["rain"]],
    ["Rain brings water back to the ground.","雨水把水帶回地面。",["rain"]]
  ] as CatalogTurn[],
  A2: [
    ["When sunlight warms a lake, some liquid water becomes water vapor.","陽光讓湖水變暖時，部分液態水會變成水蒸氣。",["evaporation"]],
    ["Rising air can carry this vapor higher into the atmosphere.","上升的空氣可以把水蒸氣帶到大氣層較高處。",["evaporation"]],
    ["As the air cools, vapor can condense into tiny liquid droplets.","空氣冷卻時，水蒸氣可以凝結成微小的液態水滴。",["clouds"]],
    ["A cloud contains many of these droplets.","雲含有許多這樣的小水滴。",["clouds"]],
    ["Some droplets grow and fall to the ground as rain.","有些水滴變大，並以雨的形式落到地面。",["rain"]],
    ["Rain is one form of precipitation in the water cycle.","雨是水循環中降水的一種形式。",["rain"]]
  ] as CatalogTurn[]
};
export const catalogTitles = [water.title] as const;
export function originalCatalog(title:string,level:"A1"|"A2") {
  if(title.trim().replace(/\s+/g," ").toLowerCase()!==water.title.toLowerCase())
    throw Error("ORIGINAL_TOPIC_NOT_IN_CATALOG");
  const topicId="topic-"+canonicalHash(water.title.toLocaleLowerCase("en-US")).slice(0,32);
  const topic=topicSchema.parse({topicId,title:water.title,sources:water.sources,
    facts:water.facts.map(f=>({id:f.id,text:f.text,sourceUrls:[water.sources[f.source]!.url]}))});
  const turns=water[level].map(([text,,ids],i)=>({speaker:i%2===0?"Alex":"Maya",text,factIds:ids}));
  const factSha256=sha256(Buffer.from(JSON.stringify(topic)));
  const script=verifyScript(topic,{level,title:topic.title,factSha256,turns},factSha256,level);
  const translations=water[level].map(([,zh])=>zh);
  return {topic,script,translations,review:{approved:true as const,reviewer:"catalog-source-check-v1",
    notes:"Source and fact references checked against the USGS Water Science School article. Script and translations checked against the catalog facts."}};
}

// Grounded Gemini output; provider self-review is not independent editorial approval.
const line = z.string().trim().min(1).max(500).refine(s=>!/[\r\n]/.test(s));
const chinese = line.refine(s=>/\p{Script=Han}/u.test(s));
export const originalDraftSchema=z.strictObject({
  category:z.string().trim().min(1).max(80),
  sources:z.array(z.strictObject({url:z.url(),publisher:line,publishedAt:z.iso.datetime({offset:true}).optional(),retrievedAt:z.iso.datetime({offset:true}).optional(),evidence:z.string().trim().min(1).max(2000)})).min(1).max(8),
  facts:z.array(z.strictObject({id:line,text:line,sourceUrls:z.array(z.string()).min(1).max(8)})).min(1).max(20),
  turns:z.array(z.strictObject({speaker:z.enum(["Alex","Maya"]),text:line,factIds:z.array(line).max(20),zhTw:chinese})).min(2).max(40),
  vocabulary:z.array(z.strictObject({word:z.string().regex(/^[a-z]+(?:-[a-z]+)*$/).max(60),meaning:chinese,explanation:chinese,
    partOfSpeech:z.enum(["noun","verb","adjective","adverb","pronoun","preposition","conjunction","determiner","interjection"]),
    exampleEnglish:line,exampleZhTw:chinese})).min(1).max(40),
  reviewNotes:z.string().trim().min(12).max(2000)
});
export type OriginalDraft=z.infer<typeof originalDraftSchema>;
export function resolveOriginalDraft(title:string,level:"A1"|"A2",input?:unknown){
  if(input===undefined) throw Error("ORIGINAL_DRAFT_REQUIRED");
  const draft=originalDraftSchema.parse(input);
  const topicId="topic-"+canonicalHash(title.trim().replace(/\s+/g," ").toLocaleLowerCase("en-US")).slice(0,32);
  const topic=topicSchema.parse({topicId,title,sources:draft.sources,facts:draft.facts});
  const turns=draft.turns.map(({speaker,text,factIds})=>({speaker,text,factIds}));
  const factSha256=sha256(Buffer.from(JSON.stringify(topic)));
  const script=verifyScript(topic,{level,title,factSha256,turns},factSha256,level);
  const words=new Set(turns.flatMap(t=>t.text.toLowerCase().match(/[a-z]+(?:-[a-z]+)*/g)??[]));
  if(new Set(draft.vocabulary.map(v=>v.word)).size!==draft.vocabulary.length||draft.vocabulary.some(v=>!words.has(v.word)))
    throw Error("ORIGINAL_VOCABULARY_SOURCE_MISMATCH");
  return {topic,script,translations:draft.turns.map(t=>t.zhTw),vocabulary:draft.vocabulary,category:draft.category,
    review:{approved:true as const,reviewer:"gemini-grounded-self-review-v1",notes:draft.reviewNotes}};
}
