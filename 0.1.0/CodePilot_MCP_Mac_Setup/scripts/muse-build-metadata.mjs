import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {loadRuntimeIdentity,runtimeRevision} from "../dist/muse/gateway.js";
const root=fileURLToPath(new URL("../",import.meta.url));
const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim();
let revision=null;
if(process.argv.length===4&&process.argv[2]==="--revision"){revision=runtimeRevision(process.argv[3]);}
else if(process.argv.length===2){try{if(!git("status","--porcelain","--untracked-files=normal"))revision=runtimeRevision(git("rev-parse","HEAD"));}catch{}}
else throw Error("MUSE_BUILD_METADATA_USAGE");
const identity=loadRuntimeIdentity(name=>readFileSync(new URL("../dist/"+name,import.meta.url)));
if(!identity.runtime_sha256)throw Error("MUSE_BUILD_METADATA_FILES_MISSING");
writeFileSync(new URL("../dist/muse-build-metadata.json",import.meta.url),JSON.stringify({schema_version:1,revision,runtime_sha256:identity.runtime_sha256})+"\n");
console.log(JSON.stringify({revision,runtime_sha256:identity.runtime_sha256}));
