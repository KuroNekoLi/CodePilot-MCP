import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {prepareContentCandidate,buildOccurrenceArtifact,digest,canonicalContentManifest} from "../dist/publisher/content-candidate.js";
const subtitle=Buffer.from("1\n00:00:01,000 --> 00:00:03,000\nInflation increases. Inflation.\n\u901a\u8ca8\u81a8\u8139\n\n2\n00:00:03,000 --> 00:00:05,000\nThe economy increased. Don't stop.\n\u7d93\u6fdf ABC\n");
const ref={scope:"platform",ownerId:null,materialId:"fixture-lesson",releaseId:"r1"};
const artifacts=[{slot:"summary-en",kind:"summary",sha256:"b".repeat(64),byteLength:17,mediaType:"application/json",schemaVersion:1}];
const input={ref,title:"Fixture \u6559\u6750",subtitle,subtitleSha256:digest(subtitle),artifacts,aliases:{increases:"increase",increased:"increase"}};
const bundle=prepareContentCandidate(input);
test("deterministic candidate and reviewed alias mapping",()=>{
 assert.deepEqual(prepareContentCandidate(input),bundle);
 const postings=JSON.parse(bundle.indexJson).postings;
 assert.equal(postings.filter(p=>p.lemma==="inflation").length,1);
 assert.equal(postings.filter(p=>p.lemma==="increase").length,2);
 assert.equal(postings.filter(p=>p.lemma==="abc").length,0);
 assert.ok(postings.some(p=>p.lemma==="don't"));
 assert.equal(digest(bundle.indexJson),bundle.indexSha256);
 assert.equal(digest(bundle.manifestJson),bundle.manifestSha256);
});
test("reject mismatched source digest and ambiguous projection",()=>{
 assert.throws(()=>buildOccurrenceArtifact({subtitle,expectedSha256:"0".repeat(64)}),/HASH_OR_SIZE/);
 const bad=Buffer.from("1\n00:00:01,000 --> 00:00:03,000\nInflation \u901a\u81a8");
 assert.throws(()=>buildOccurrenceArtifact({subtitle:bad,expectedSha256:digest(bad)}),/AMBIGUOUS/);
 assert.throws(()=>canonicalContentManifest({...ref,ownerId:"alice"},input.title,artifacts),/INVALID/);
});
test("manifest stable under artifact order and private scope distinct",()=>{
 const m=JSON.parse(bundle.manifestJson);
 assert.equal(canonicalContentManifest(ref,m.title,m.artifacts.reverse()),bundle.manifestJson);
 const privateManifest=canonicalContentManifest({...ref,scope:"private",ownerId:"alice"},m.title,m.artifacts);
 assert.notEqual(digest(privateManifest),bundle.manifestSha256);
});
const base=process.argv[2];
if(base)writeFileSync(join(base,"content-candidate-fixture.json"),JSON.stringify(bundle,null,2));
