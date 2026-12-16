
/** Runtime inventory and the actual Node SQLite load. Invoked before application imports. */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SELF=fileURLToPath(import.meta.url);
const HEX=/^[a-f0-9]{64}$/;
const CLOSURE=[
  "package.json","package-lock.json","dist","node_modules","scripts","native/elp",
  "skills/bbc-news-pipeline","skills/youtube-download","skills/learning-content",
];
const fail=()=>{throw Error("BBC_STAGING_RUNTIME_INTEGRITY_REJECTED");};

function safeName(name) {
  return typeof name==="string"&&!name.includes("\\")&&name.split("/").every(part=>
    part!==""&&part!=="."&&part!==".."&&!/[\x00-\x1f:*?"<>|]/.test(part)&&!/[. ]$/.test(part));
}
function inside(root,path) {
  const rel=relative(root,path);
  if(!rel||isAbsolute(rel)||rel===".."||rel.startsWith(".."+sep))fail();
  return rel.split(sep).join("/");
}

export async function inventoryRuntime(root) {
  if(!isAbsolute(root)||await realpath(root)!==resolve(root))fail();
  const files=[];
  const visited=new Set();
  async function include(name) {
    if(!safeName(name)||visited.has(name.toLowerCase()))fail();
    visited.add(name.toLowerCase());
    const path=join(root,name),stat=await lstat(path);
    if(await realpath(path)!==resolve(path))fail();
    if(stat.isDirectory()){
      for(const item of (await readdir(path)).sort())await include(name+"/"+item);
    }else{
      if(!stat.isFile()||stat.nlink!==1)fail();
      const sha=createHash("sha256");
      for await(const bytes of createReadStream(path))sha.update(bytes);
      const end=await lstat(path);
      if(end.ino!==stat.ino||end.dev!==stat.dev||end.size!==stat.size||end.mtimeMs!==stat.mtimeMs)fail();
      files.push({path:name,sha256:sha.digest("hex")});
    }
  }
  for(const name of CLOSURE)await lstat(join(root,name));
  for(const name of (await readdir(root)).sort())await include(name);
  return files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}

export function probeSqliteLoader(root) {
  const env={};
  for(const key of ["SystemRoot","WINDIR","COMSPEC","TEMP","TMP"]){
    if(process.env[key])env[key]=process.env[key];
  }
  const child=spawnSync(process.execPath,[SELF,"--internal-loader-probe",root],{
    cwd:root,env,encoding:"utf8",timeout:15_000,maxBuffer:128*1024,windowsHide:true,
  });
  if(child.status!==0)fail();
  const load=JSON.parse(child.stdout);
  if(!safeName(load.entry)||!safeName(load.addon)||!load.addon.endsWith(".node")||
    !load.entry.startsWith("node_modules/better-sqlite3/")||!load.addon.startsWith("node_modules/better-sqlite3/")||
    load.platform!==process.platform||load.arch!==process.arch||load.abi!==process.versions.modules)fail();
  return load;
}

export async function buildRuntimeManifest(root,candidateCommit) {
  if(!/^[a-f0-9]{40}$/.test(candidateCommit))fail();
  const files=await inventoryRuntime(root),loader=probeSqliteLoader(root);
  if(!files.some(f=>f.path===loader.entry)||!files.some(f=>f.path===loader.addon))fail();
  return {version:2,candidateCommit,loader,files};
}

export async function verifyRuntimeManifest(root,bytes,expectedSha,candidateCommit) {
  if(!HEX.test(expectedSha)||createHash("sha256").update(bytes).digest("hex")!==expectedSha)fail();
  const value=JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/,""));
  if(value.version!==2||value.candidateCommit!==candidateCommit||!Array.isArray(value.files))fail();
  const found=await inventoryRuntime(root);
  if(JSON.stringify(value.files)!==JSON.stringify(found))fail();
  // Execute the already verified dependency in a clean child only after comparing
  // the complete executable tree, including omissions and additional files.
  const loader=probeSqliteLoader(root);
  if(JSON.stringify(loader)!==JSON.stringify(value.loader))fail();
  return {loader,files:found.length,sha256:expectedSha};
}

if(process.argv[1]&&resolve(process.argv[1])===SELF&&process.argv[2]==="--internal-loader-probe"){
  const root=process.argv[3];
  if(process.argv.length!==4||!isAbsolute(root)||realpathSync(root)!==resolve(root))fail();
  const requireScoped=createRequire(join(root,"package.json"));
  const entry=inside(root,realpathSync(requireScoped.resolve("better-sqlite3")));
  const loads=[],original=process.dlopen;
  process.dlopen=function(module,filename,...rest){
    const resolved=realpathSync.native(filename);
    const local=process.platform==="win32"&&resolved.startsWith("\\\\?\\")?resolved.slice(4):resolved;
    loads.push(inside(root,local));
    return original.call(this,module,filename,...rest);
  };
  let sqlite;
  try{
    const Database=requireScoped("better-sqlite3");
    const db=new Database(":memory:");
    try{sqlite=db.prepare("select sqlite_version() AS version").get().version;}
    finally{db.close();}
  }finally{process.dlopen=original;}
  if(loads.length!==1)fail();
  process.stdout.write(JSON.stringify({platform:process.platform,arch:process.arch,abi:process.versions.modules,entry,addon:loads[0],sqlite}));
}
