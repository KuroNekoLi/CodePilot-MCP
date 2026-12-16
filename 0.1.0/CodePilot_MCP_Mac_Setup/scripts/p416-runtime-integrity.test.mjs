import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile,rename,writeFile,unlink } from "node:fs/promises";
import { join,resolve } from "node:path";
import { test } from "node:test";
import { verifyRuntimeManifest } from "./p416-runtime-integrity.mjs";

const manifestFile=process.env.CODEPILOT_TEST_RUNTIME_MANIFEST;
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
test("actual SQLite loader and complete sealed runtime reject substitutions", {skip:!manifestFile}, async t=>{
  const root=resolve("."), bytes=await readFile(manifestFile), value=JSON.parse(bytes);
  const verify=(body=bytes, pin=sha(bytes))=>verifyRuntimeManifest(root,body,pin,value.candidateCommit);
  const positive=await verify();
  assert.equal(positive.loader.addon,value.loader.addon);
  if(process.platform==="win32")assert.match(positive.loader.addon,/prebuilds\/win32-(x64|arm64)\.node$/);
  t.diagnostic(JSON.stringify(positive));
  const changed=join(root,value.loader.addon);
  const original=await readFile(changed);
  const replaced=Buffer.from(original);
  replaced[replaced.length-1]^=1;
  await writeFile(changed,replaced);
  try{await assert.rejects(verify(),/RUNTIME_INTEGRITY_REJECTED/);}
  finally{await writeFile(changed,original);}
  const entry=join(root,value.loader.entry);
  const entryOriginal=await readFile(entry);
  await writeFile(entry,Buffer.concat([entryOriginal,Buffer.from("\nthrow new Error('unsealed module executed');\n")]));
  try{await assert.rejects(verify(),/RUNTIME_INTEGRITY_REJECTED/);}
  finally{await writeFile(entry,entryOriginal);}
  const held=join(root,"temporarily-outside-closure.node");
  await rename(changed,held);
  try{await assert.rejects(verify(),/RUNTIME_INTEGRITY_REJECTED/);}
  finally{await rename(held,changed);}
  const extra=join(root,"node_modules","p416-unsealed-test.dll");
  await writeFile(extra,Buffer.from("unlisted dependency"),{flag:"wx"});
  try{await assert.rejects(verify(),/RUNTIME_INTEGRITY_REJECTED/);}
  finally{await unlink(extra);}
  const omitted=Buffer.from(JSON.stringify({...value,files:value.files.filter(file=>file.path!==value.loader.addon)}));
  await assert.rejects(verify(omitted),/RUNTIME_INTEGRITY_REJECTED/);
  await assert.rejects(verify(omitted,sha(omitted)),/RUNTIME_INTEGRITY_REJECTED/);
  const falseLoader=Buffer.from(JSON.stringify({...value,loader:{...value.loader,addon:"node_modules/better-sqlite3/build/Release/better_sqlite3.node"}}));
  await assert.rejects(verify(falseLoader,sha(falseLoader)),/RUNTIME_INTEGRITY_REJECTED/);
  assert.deepEqual(await verify(),positive);
});
