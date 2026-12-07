import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "0.1.0/CodePilot_MCP_Mac_Setup";
const root = fileURLToPath(new URL("../../..", import.meta.url));
const git = (repo, ...args) => execFileSync("git", args, {cwd:repo, maxBuffer:64*1024*1024});

// Dockerfile is the single source of truth. Unsupported context-copy syntax fails closed.
export function contextInputs(dockerfile) {
  const paths = new Set(["Dockerfile.coordinator", ".dockerignore", "scripts/coordinator-build-fingerprint.mjs", "scripts/coordinator-image-release.sh"]);
  const logical = dockerfile.replace(/\\\r?\n/g," ");
  for (const line of logical.split(/\r?\n/)) {
    const instruction = line.trim();
    if (/^RUN\s+--mount=/i.test(instruction)) throw Error("RUN context mounts are not supported by the Coordinator fingerprint");
    if (/^ADD\b/i.test(instruction)) throw Error("ADD is not supported by the Coordinator fingerprint");
    if (!/^COPY\b/i.test(instruction)) continue;
    if (/^COPY\s+--from=[\w.-]+\s/i.test(instruction)) continue;
    const words = instruction.split(/\s+/).slice(1);
    if(words.length<2 || words.some(w=>!/^([A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\/?$/.test(w) && w!=="./"))throw Error("Unsupported Coordinator COPY: "+instruction);
    for(const path of words.slice(0,-1)){
      if(path.split("/").some(part=>part==="."||part===".."||!part))throw Error("Unbounded Coordinator COPY: "+instruction);
      paths.add(path);
    }
  }
  return [...paths].sort();
}

export function fingerprint({repo=root,ref="HEAD",prefix=PACKAGE,platform="linux/amd64",epoch=""}={}) {
  if(!/^[A-Za-z0-9._-]{0,80}$/.test(epoch))throw Error("Invalid Coordinator build epoch");
  const tree=git(repo,"rev-parse","--verify",ref+"^{tree}").toString().trim();
  const pathFor=p=>prefix?prefix+"/"+p:p;
  const dockerfile=git(repo,"show",tree+":"+pathFor("Dockerfile.coordinator")).toString("utf8");
  const inputs=contextInputs(dockerfile);
  const optional=pathFor("Dockerfile.coordinator.dockerignore");
  const treeEntries=git(repo,"ls-tree","-rz","--full-tree",tree).toString("utf8").split("\0").filter(Boolean);
  const attrPaths=treeEntries.map(row=>row.slice(row.indexOf("\t")+1)).filter(p=>p===".gitattributes"||p.endsWith("/.gitattributes"))
    .filter(p=>p===".gitattributes"||inputs.some(input=>{const parent=p.slice(0,-"/.gitattributes".length), source=pathFor(input);return source.startsWith(parent+"/")||parent===source||parent.startsWith(source+"/");}));
  const raw=git(repo,"ls-tree","-rz","--full-tree",tree,"--",...inputs.map(pathFor),optional,...attrPaths);
  const rows=raw.toString("utf8").split("\0").filter(Boolean).map(row=>{
    const tab=row.indexOf("\t"), [mode,type,oid]=row.slice(0,tab).split(" ");
    return {mode,type,oid,path:row.slice(tab+1)};
  });
  for(const input of inputs)if(!rows.some(row=>row.path===pathFor(input)||row.path.startsWith(pathFor(input)+"/")))throw Error("Missing tracked build input: "+input);
  const h=createHash("sha256");
  h.update(JSON.stringify(["coordinator-build-v1",platform,epoch])+"\n");
  for(const row of rows.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)))){
    if(row.type!=="blob"||!["100644","100755"].includes(row.mode))throw Error("Unsupported build input type: "+row.path);
    const content=git(repo,"cat-file","blob",row.oid);
    h.update(JSON.stringify([row.path,row.mode,content.length])+"\n");h.update(content);h.update("\n");
  }
  return h.digest("hex");
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  console.log(fingerprint({ref:process.argv[2]??"HEAD",epoch:process.env.COORDINATOR_BUILD_EPOCH??""}));
}
