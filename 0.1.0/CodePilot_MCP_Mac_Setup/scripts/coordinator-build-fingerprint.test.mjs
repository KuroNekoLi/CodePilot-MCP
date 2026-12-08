import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,join } from "node:path";
import { fingerprint,contextInputs } from "./coordinator-build-fingerprint.mjs";

test("explicit COPY contract rejects broad or unsupported inputs",()=>{
  assert.throws(()=>contextInputs("COPY . ."),/Unbounded/);
  assert.throws(()=>contextInputs("COPY [\"a\", \"b\"]"),/Unsupported/);
  assert.throws(()=>contextInputs("ADD a b"),/ADD/);
  assert.deepEqual(contextInputs("COPY a.ts b.ts ./src/\nCOPY --from=build /app/dist ./dist"),[".dockerignore","Dockerfile.coordinator","a.ts","b.ts","scripts/coordinator-build-fingerprint.mjs","scripts/coordinator-image-release.sh"]);
});
test("fingerprint includes actual source and kit bytes, not unrelated commits",()=>{
  const repo=mkdtempSync(join(tmpdir(),"coordinator-fingerprint-"));
  const git=(...args)=>execFileSync("git",args,{cwd:repo,stdio:["ignore","pipe","pipe"]});
  const put=(p,s)=>{const dest=join(repo,p);mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,s);};
  const snapshot=()=>{git("add","-A");return git("write-tree").toString().trim();};
  const fp=ref=>fingerprint({repo,ref,prefix:""});
  try{
    git("init","-q");git("config","core.autocrlf","false");
    put("Dockerfile.coordinator","COPY server.ts ./src/\nCOPY kit ./kit\n");
    put(".dockerignore","node_modules\n");put("scripts/coordinator-build-fingerprint.mjs","algorithm");put("scripts/coordinator-image-release.sh","policy");put("server.ts","a");put("kit/engine.py","v1");
    const initial=snapshot(),a=fp(initial);
    put("docs/readme.md","new");put("gateway.ts","different");assert.equal(fp(snapshot()),a);
    put("server.ts","b");assert.notEqual(fp(snapshot()),a);
    put("server.ts","a");put(".gitattributes","*.ts text eol=lf");assert.notEqual(fp(snapshot()),a);rmSync(join(repo,".gitattributes"));
    put("server.ts","a");put("kit/new.py","v2");assert.notEqual(fp(snapshot()),a);
    rmSync(join(repo,"kit/new.py"));assert.equal(fp(snapshot()),a);
    assert.notEqual(fingerprint({repo,ref:initial,prefix:"",epoch:"refresh-1"}),a);
    rmSync(join(repo,"server.ts"));assert.throws(()=>fp(snapshot()),/Missing tracked/);
  }finally{rmSync(repo,{recursive:true,force:true});}
});

test("Coordinator image includes every explicit TypeScript production dependency",()=>{
  const root=new URL("../",import.meta.url);
  const inputs=new Set(contextInputs(readFileSync(new URL("Dockerfile.coordinator",root),"utf8")));
  const visited=new Set();
  const visit=path=>{
    if(visited.has(path))return;
    visited.add(path);
    assert.ok(inputs.has(path), "Missing Docker COPY source: "+path);
    const source=readFileSync(new URL(path,root),"utf8");
    for(const match of source.matchAll(/(?:from\s*|import\s*)["'](\.{1,2}\/[^"']+\.js)["']/g)){
      const resolved=new URL(match[1].replace(/\.js$/,".ts"),new URL(path,root));
      assert.ok(resolved.href.startsWith(root.href),"Unexpected production source outside package");
      visit(resolved.href.slice(root.href.length));
    }
  };
  for(const entry of JSON.parse(readFileSync(new URL("tsconfig.coordinator.json",root),"utf8")).files)visit(entry);
});
