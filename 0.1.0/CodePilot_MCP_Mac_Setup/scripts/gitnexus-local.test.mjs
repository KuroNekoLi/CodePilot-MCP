import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

const script=fileURLToPath(new URL("./gitnexus-local.mjs",import.meta.url));
const fakeSource=`
import {mkdirSync,writeFileSync,readFileSync,appendFileSync,realpathSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
const root=realpathSync.native(process.cwd()),meta=join(root,".gitnexus","meta.json");
const git=(args)=>execFileSync("git",args,{encoding:"utf8"}).trim();
if(process.argv[2]==="analyze"){
 if(!process.argv.includes("--index-only")||process.argv.includes("--force"))process.exit(3);
 if(root.endsWith("too-noisy")){await new Promise(resolve=>process.stdout.write("X".repeat(5*1024*1024),resolve));process.exit(1);}
 if(root.endsWith("noisy"))await new Promise(resolve=>process.stdout.write("X".repeat(256*1024),resolve));
 mkdirSync(join(root,".gitnexus"),{recursive:true});
 appendFileSync(join(root,".gitnexus","calls"),"analyze\\n");
 writeFileSync(meta,JSON.stringify({repository:root,status:"up-to-date",branch:git(["rev-parse","--abbrev-ref","HEAD"]),index:{commit:git(["rev-parse","HEAD"]),runnerIdentityStatus:"current"}}));
}else if(process.argv[2]==="status"){
 const d=JSON.parse(readFileSync(meta,"utf8"));
 if(d.error==="not-indexed"){console.log(JSON.stringify(d));process.exit(0);}
 if(d.index.commit!==git(["rev-parse","HEAD"]))d.status="stale";
 console.log(JSON.stringify(d));
}else if(process.argv[2]==="context")console.log(JSON.stringify({status:"found",symbol:{name:process.argv[3],filePath:process.argv[5]}}));
else process.exit(4);
`;
function fixture(t){
 const base=realpathSync.native(mkdtempSync(join(tmpdir(),"codepilot-gitnexus-")));t.after(()=>rmSync(base,{recursive:true,force:true}));
 const cli=join(base,"fake.mjs");writeFileSync(cli,fakeSource);
 const git=(root,args)=>{const r=spawnSync("git",["-C",root,...args],{encoding:"utf8"});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
 const repo=(name,ignored=true)=>{const root=join(base,name);mkdirSync(root);git(root,["init","-b","main"]);writeFileSync(join(root,".gitignore"),ignored?".gitnexus/\n":"");writeFileSync(join(root,"file.ts"),"export const value=1;\n");git(root,["add","."]);git(root,["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","test: fixture"]);return realpathSync.native(root);};
 const run=(mode,roots,extra=[])=>spawnSync(process.execPath,[script,mode,...extra,...roots.flatMap(root=>["--repo",root])],{encoding:"utf8",timeout:30000,env:{...process.env,CODEPILOT_GITNEXUS_NODE:process.execPath,CODEPILOT_GITNEXUS_CLI:cli}});
 return {repo,run,git};
}
test("missing index can be bootstrapped and current index is not rebuilt",t=>{
 const {repo,run}=fixture(t),root=repo("first");
 const missing=run("status",[root]);assert.equal(missing.status,0,missing.stderr);assert.equal(JSON.parse(missing.stdout).provider_status,"missing");
 const first=run("refresh",[root]);assert.equal(first.status,0,first.stderr);
 assert.equal(JSON.parse(first.stdout).eligible_for_graph_probe,true);
 const second=run("refresh",[root]);assert.equal(second.status,0,second.stderr);
 assert.equal(readFileSync(join(root,".gitnexus","calls"),"utf8"),"analyze\n");
 const probe=run("probe",[root],["value","file.ts"]);assert.equal(probe.status,0,probe.stderr);assert.match(probe.stdout,/"read_probe": "pass"/);
});
test("refreshes stale commits and never reuses another worktree's index",t=>{
 const {repo,run,git}=fixture(t),a=repo("a"),b=repo("b");
 assert.equal(run("refresh",[a]).status,0);
 git(a,["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-m","test: advance"]);
 const r=run("refresh",[a,b]);assert.equal(r.status,0,r.stderr);
 assert.equal(readFileSync(join(a,".gitnexus","calls"),"utf8"),"analyze\nanalyze\n");
 assert.equal(readFileSync(join(b,".gitnexus","calls"),"utf8"),"analyze\n");
});
test("dirty, unignored and locked targets fail closed without blocking a healthy peer",t=>{
 const {repo,run,git}=fixture(t),a=repo("dirty"),b=repo("unignored",false),c=repo("locked"),d=repo("healthy");
 writeFileSync(join(a,"file.ts"),"dirty");
 const lock=join(git(c,["rev-parse","--absolute-git-dir"]),"codepilot-gitnexus-refresh.lock");mkdirSync(lock);
 const r=run("refresh",[a,b,c,d]);assert.equal(r.status,1);assert.match(r.stderr,/dirty index/);assert.match(r.stderr,/index not ignored/);assert.match(r.stderr,/already locked/);
 for(const root of [a,b,c])assert.equal(existsSync(join(root,".gitnexus","meta.json")),false);
 assert.equal(existsSync(join(d,".gitnexus","meta.json")),true);assert.equal(existsSync(lock),true);
});
test("linked Git worktrees retain independent index metadata and locks",t=>{
 const {repo,run,git}=fixture(t),a=repo("main");
 const linked=join(a,"..","linked");
 git(a,["worktree","add","-b","linked",linked]);
 const b=realpathSync.native(linked);
 assert.equal(run("refresh",[a]).status,0);
 assert.equal(JSON.parse(run("status",[b]).stdout).provider_status,"missing");
 const r=run("refresh",[b]);assert.equal(r.status,0,r.stderr);
 assert.equal(JSON.parse(r.stdout).branch,"linked");
 assert.notEqual(git(a,["rev-parse","--absolute-git-dir"]),git(b,["rev-parse","--absolute-git-dir"]));
 assert.equal(JSON.parse(run("status",[a]).stdout).branch,"main");
});


test("owner index job reports bounded status instead of forwarding noisy progress",t=>{
 const {repo,run}=fixture(t),root=repo("noisy");
 const r=run("refresh",[root]);assert.equal(r.status,0,r.stderr);assert.ok(r.stdout.length<4096);assert.equal(JSON.parse(r.stdout).eligible_for_graph_probe,true);
 const excessive=repo("too-noisy");const bad=run("refresh",[excessive]);assert.equal(bad.status,1);assert.match(bad.stderr,/GITNEXUS_ANALYZE_OUTPUT_LIMIT/);assert.ok(bad.stderr.length<4096);assert.equal(existsSync(join(excessive,".gitnexus","meta.json")),false);
});
test("partial not-indexed metadata can be recovered without force",t=>{
 const {repo,run}=fixture(t),root=repo("partial");
 mkdirSync(join(root,".gitnexus"));writeFileSync(join(root,".gitnexus","meta.json"),JSON.stringify({repository:root,error:"not-indexed"}));
 const before=run("status",[root]);assert.equal(before.status,0,before.stderr);assert.equal(JSON.parse(before.stdout).provider_status,"missing");
 const r=run("refresh",[root]);assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).eligible_for_graph_probe,true);
});
