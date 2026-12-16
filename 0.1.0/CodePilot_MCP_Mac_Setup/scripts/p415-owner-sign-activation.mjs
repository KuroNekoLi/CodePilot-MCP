/**
 * Offline owner-side signing preparation; not called by the Worker.
 * Inputs and output must remain in an owner-controlled review directory
 * outside the Staging root. Never writes the live activation filename.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, basename } from "node:path";
import { verifyP41LiveGrant, P415_GRANT_DOMAIN } from "../dist/coordinator/p41-live-worker.js";
import { localStagingManifest } from "../dist/coordinator/local-staging.js";
import { commandDigest } from "../dist/coordinator/schedule-policy.js";
const [root,bodyFile,trustFile,keyFile,output]=process.argv.slice(2);
if(process.argv.length!==7||![root,bodyFile,trustFile,keyFile,output].every(p=>typeof p==="string"&&isAbsolute(p))||
  await realpath(root)!==resolve(root)||basename(output)!=="p415-grant-review.json")
  throw Error("BBC_STAGING_OWNER_SIGNING_ARGUMENTS");
const outside=path=>{
  const rel=relative(root,path);
  return isAbsolute(rel)||rel===".."||rel.startsWith(".."+sep);
};
for(const path of [bodyFile,trustFile,keyFile]){
  const st=await lstat(path);
  if(!outside(path)||!st.isFile()||st.nlink!==1||await realpath(path)!==resolve(path))
    throw Error("BBC_STAGING_OWNER_SIGNING_FILE_UNSAFE");
}
if(!outside(output))throw Error("BBC_STAGING_OWNER_SIGNING_FILE_UNSAFE");
const body=JSON.parse(await readFile(bodyFile,"utf8"));
if(!/^[a-f0-9]{64}$/.test(body.workerBindingSha256??""))throw Error("BBC_STAGING_WINDOWS_PRINCIPAL_REQUIRED");
const trust=JSON.parse(await readFile(trustFile,"utf8"));
const key=createPrivateKey(await readFile(keyFile));
if(key.asymmetricKeyType!=="ed25519")throw Error("BBC_STAGING_OWNER_SIGNING_KEY_TYPE");
const pem=createPublicKey(key).export({format:"pem",type:"spki"}).toString();
if(pem!==trust.publicKeyPem||createHash("sha256").update(pem).digest("hex")!==trust.publicKeySha256)
  throw Error("BBC_STAGING_OWNER_SIGNING_KEY_MISMATCH");
const signed={body,signature:sign(null,Buffer.from(P415_GRANT_DOMAIN+commandDigest(body)),key).toString("hex")};
verifyP41LiveGrant(localStagingManifest(basename(root)),trust,signed,Date.now());
await writeFile(output,JSON.stringify(signed,null,2)+"\n",{flag:"wx",mode:0o600});
console.log(JSON.stringify({status:"OWNER_REVIEW_ARTIFACT_ONLY",sha256:createHash("sha256").update(await readFile(output)).digest("hex")}));
