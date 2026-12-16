import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { digest } from "../coordinator/schedule-policy.js";

export interface PublicationIdentity {
  readonly publicationId:string;
  readonly generation:number;
  readonly targetKey:string;
  readonly intentDigest:string;
  readonly artifactSha256:string;
  readonly expectedVersion:0;
}
const sha=(data:Buffer)=>createHash("sha256").update(data).digest("hex");

type NtfsRequest = {action:"initialize"|"check"|"read"|"stage";root:string;rootId?:string;key?:string;limit?:number;bytes?:string};

function windowsVault(request:NtfsRequest,python?:string):{rootId:string;bytes?:string} {
  if(!python||!isAbsolute(python)||realpathSync(python)!==resolve(python)||!lstatSync(python).isFile())
    throw Error("PUBLISHER_FIXTURE_ACL_UNVERIFIED");
  const script=fileURLToPath(new URL("../../scripts/private-vault-ntfs.py",import.meta.url));
  const result=spawnSync(python,["-I","-B",script],{
    input:JSON.stringify(request),encoding:"utf8",timeout:25_000,maxBuffer:12*1024*1024,windowsHide:true,
  });
  let reply;
  try {reply=JSON.parse(result.stdout);} catch {throw Error("PUBLISHER_FIXTURE_ACL_UNVERIFIED");}
  if(result.status!==0||reply.ok!==true||typeof reply.rootId!=="string")
    throw Error(/^PUBLISHER_FIXTURE_(PATH|ACL|EVIDENCE)_INVALID$/.test(reply.reason)?reply.reason:"PUBLISHER_FIXTURE_ACL_UNVERIFIED");
  return reply;
}

/** Prepare an explicitly designated vault. Existing roots must already meet the contract. */
export function initializePrivatePublicationStaging(directory:string,windowsPython?:string) {
  if(!isAbsolute(directory))throw Error("PUBLISHER_FIXTURE_PATH_INVALID");
  if(process.platform==="win32")windowsVault({action:"initialize",root:resolve(directory)},windowsPython);
  else {
    try {mkdirSync(directory,{mode:0o700});}
    catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
    openPrivatePublicationStaging(directory);
  }
}

/** Immutable bytes in a private root. Only the Coordinator can expose a committed pointer. */
export function openPrivatePublicationStaging(directory:string,limit=512*1024,windowsPython?:string) {
  if(!Number.isSafeInteger(limit)||limit<1||limit>8*1024*1024) throw Error("PUBLISHER_FIXTURE_LIMIT_INVALID");
  if(!isAbsolute(directory)) throw Error("PUBLISHER_FIXTURE_PATH_INVALID");
  const root=resolve(directory);
  if(process.platform==="win32"){
    const {rootId}=windowsVault({action:"check",root},windowsPython);
    function checkedKey(key:string){
      if(!digest(key))throw Error("PUBLISHER_FIXTURE_TARGET_INVALID");
      return key;
    }
    return {
      read(key:string){
        const {bytes}=windowsVault({action:"read",root,rootId,key:checkedKey(key),limit},windowsPython);
        if(typeof bytes!=="string")throw Error("PUBLISHER_FIXTURE_EVIDENCE_INVALID");
        const data=Buffer.from(bytes,"base64");
        if(data.length>limit||sha(data)!==key)throw Error("PUBLISHER_FIXTURE_EVIDENCE_INVALID");
        return data;
      },
      stage(key:string,data:Buffer){
        if(data.length>limit||sha(data)!==key)throw Error("PUBLISHER_FIXTURE_EVIDENCE_INVALID");
        windowsVault({action:"stage",root,rootId,key:checkedKey(key),limit,bytes:data.toString("base64")},windowsPython);
      },
    };
  }
  function checkRoot() {
    const stat=lstatSync(root);
    if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(root)!==root||(stat.mode&0o077)!==0)
      throw Error("PUBLISHER_FIXTURE_PATH_INVALID");
  }
  checkRoot();
  function path(key:string) {
    checkRoot();
    if(!digest(key)) throw Error("PUBLISHER_FIXTURE_TARGET_INVALID");
    return join(root,key+".stage");
  }
  function read(key:string) {
    const file=path(key), stat=lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>limit||(stat.mode&0o077)!==0)
      throw Error("PUBLISHER_FIXTURE_EVIDENCE_INVALID");
    const data=readFileSync(file);
    if(sha(data)!==key) throw Error("PUBLISHER_FIXTURE_EVIDENCE_INVALID");
    return data;
  }
  function stage(key:string,data:Buffer) {
    if(data.length>limit||sha(data)!==key) throw Error("PUBLISHER_FIXTURE_EVIDENCE_INVALID");
    const final=path(key), temp=join(root,".incoming-"+randomUUID());
    const fd=openSync(temp,"wx",0o400);
    try {
      try {writeFileSync(fd,data);fsyncSync(fd);} finally {closeSync(fd);}
      try {linkSync(temp,final);} catch(error) {
        if((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;
        read(key);
      }
      const dir=openSync(root,"r");
      try {fsyncSync(dir);} finally {closeSync(dir);}
    } finally {unlinkSync(temp);}
  }
  return {stage,read};
}
