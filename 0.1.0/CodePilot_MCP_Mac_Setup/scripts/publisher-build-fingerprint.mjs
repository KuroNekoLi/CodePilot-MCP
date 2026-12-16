import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

const PACKAGE="0.1.0/CodePilot_MCP_Mac_Setup";
const root=fileURLToPath(new URL("../../..",import.meta.url));
const git=(repo,...args)=>execFileSync("git",args,{cwd:repo,maxBuffer:64*1024*1024});
export const inputs=["Dockerfile.publisher",".dockerignore","scripts/publisher-build-fingerprint.mjs","scripts/publisher-image-release.sh","scripts/verify-elp-projection-bundle.mjs","scripts/scheduled-publication-view.cjs","runtime/elp-projection","package.json","package-lock.json","tsconfig.json","tsconfig.publisher.json","src/publisher","src/coordinator/firebase-service-account.ts","src/coordinator/schedule-policy.ts","src/coordinator/staging-scope.ts","src/workflows/bbc-firebase-sync.ts","src/workflows/bbc-quality.ts","src/workflows/bbc-publication-limits.ts","src/storage.ts","skills/learning-content/chatgpt-learning-kit"];
export function fingerprint({repo=root,ref="HEAD",prefix=PACKAGE,epoch="",platform="linux/amd64"}={}){
 if(!/^[A-Za-z0-9._-]{0,80}$/.test(epoch))throw Error("Invalid Publisher build epoch");
 const tree=git(repo,"rev-parse","--verify",ref+"^{tree}").toString().trim(),pathFor=p=>prefix?`${prefix}/${p}`:p;
 const entries=git(repo,"ls-tree","-rz","-r","--full-tree",tree,"--",...inputs.map(pathFor)).toString("utf8").split("\0").filter(Boolean);
 const rows=entries.map(value=>{const tab=value.indexOf("\t"),[mode,type,oid]=value.slice(0,tab).split(" ");return {mode,type,oid,path:value.slice(tab+1)};});
 for(const input of inputs)if(!rows.some(row=>row.path===pathFor(input)||row.path.startsWith(pathFor(input)+"/")))throw Error("Missing Publisher build input: "+input);
 const treeEntries=git(repo,"ls-tree","-rz","--full-tree",tree).toString("utf8").split("\0").filter(Boolean);
 for(const row of treeEntries){const file=row.slice(row.indexOf("\t")+1);if(file!==".gitattributes"&&!file.endsWith("/.gitattributes"))continue;const parent=file===".gitattributes"?"":file.slice(0,-"/.gitattributes".length);if(!parent||inputs.some(input=>{const source=pathFor(input);return source===parent||source.startsWith(parent+"/")||parent.startsWith(source+"/");})){const [mode,type,oid]=row.slice(0,row.indexOf("\t")).split(" ");rows.push({mode,type,oid,path:file});}}
 const h=createHash("sha256");h.update(JSON.stringify(["publisher-build-v1",platform,epoch])+"\n");
 for(const row of rows.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)))){if(row.type!=="blob"||!["100644","100755"].includes(row.mode))throw Error("Unsupported Publisher build input: "+row.path);const content=git(repo,"cat-file","blob",row.oid);h.update(JSON.stringify([row.path,row.mode,content.length])+"\n");h.update(content);h.update("\n");}
 return h.digest("hex");
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(fingerprint({ref:process.argv[2]??"HEAD",epoch:process.env.PUBLISHER_BUILD_EPOCH??""}));
