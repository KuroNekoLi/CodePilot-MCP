
/** Owner-side build seal. Output is unsigned and never an activation grant. */
import { createHash } from "node:crypto";
import { realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { buildRuntimeManifest } from "./p416-runtime-integrity.mjs";

const [root,candidateCommit,output]=process.argv.slice(2);
if(process.argv.length!==5||!root||!output||!isAbsolute(root)||!isAbsolute(output)||
  await realpath(root)!==resolve(root)||await realpath(dirname(output))!==resolve(dirname(output))||
  !/^[0-9a-f]{40}$/.test(candidateCommit??"")||basename(output)!=="Runtime-Manifest.json")
  throw Error("BBC_STAGING_RUNTIME_SEAL_ARGUMENTS");
const target=relative(root,output);
if(!isAbsolute(target)&&target!==".."&&!target.startsWith(".."+sep))
  throw Error("BBC_STAGING_RUNTIME_SEAL_OUTPUT_SCOPE");
const manifest=await buildRuntimeManifest(root,candidateCommit);
const bytes=JSON.stringify(manifest,null,2)+"\n";
await writeFile(output,bytes,{flag:"wx",mode:0o600});
console.log(JSON.stringify({candidateCommit,sha256:createHash("sha256").update(bytes).digest("hex"),files:manifest.files.length,loader:manifest.loader}));
