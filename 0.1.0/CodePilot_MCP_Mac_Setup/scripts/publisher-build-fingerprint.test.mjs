import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fingerprint, inputs } from "./publisher-build-fingerprint.mjs";

test("Publisher fingerprint follows its build dependency closure and ignores Coordinator-only source", () => {
  const repo=mkdtempSync(join(tmpdir(),"publisher-fingerprint-"));
  const git=(...args)=>execFileSync("git",args,{cwd:repo,stdio:["ignore","pipe","pipe"]});
  const put=(path,value="x")=>{const target=join(repo,path);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,value);};
  const snapshot=()=>{git("add","-A");return git("write-tree").toString().trim();};
  try{
    git("init","-q");git("config","core.autocrlf","false");
    for(const path of inputs){
      if(path==="src/publisher"||path==="skills/learning-content/chatgpt-learning-kit"||path==="runtime/elp-projection")put(`${path}/input.txt`);
      else put(path);
    }
    put("src/coordinator/server.ts","coordinator-v1");
    const original=snapshot(),base=fingerprint({repo,ref:original,prefix:""});
    put("docs/deployment.md","unrelated");put("src/coordinator/server.ts","coordinator-v2");
    assert.equal(fingerprint({repo,ref:snapshot(),prefix:""}),base);
    put("runtime/elp-projection/input.txt","projection-v2");
    assert.notEqual(fingerprint({repo,ref:snapshot(),prefix:""}),base);
    put("runtime/elp-projection/input.txt","x");
    put("src/publisher/main.ts","publisher-v2");
    assert.notEqual(fingerprint({repo,ref:snapshot(),prefix:""}),base);
  }finally{rmSync(repo,{recursive:true,force:true});}
});
