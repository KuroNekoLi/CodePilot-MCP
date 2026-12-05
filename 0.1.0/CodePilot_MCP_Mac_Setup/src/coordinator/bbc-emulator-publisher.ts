import {createHash,randomUUID} from "node:crypto";
import {copyFileSync,mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {encodeValue,decodeFields,syncBbcJobToFirebase,type BbcFirebaseClient,type FirestoreDoc} from "../workflows/bbc-firebase-sync.js";
import {hashCanonical,type BbcPublicationIntent,type BbcPublisherTarget} from "./store.js";

const digest=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
const fields=(x:Record<string,unknown>)=>Object.fromEntries(Object.entries(x).map(([k,v])=>[k,encodeValue(v)]));
function loopback(raw:string):string {
  const u=new URL(raw);
  if(u.protocol!=="http:"||u.hostname!=="127.0.0.1"||!u.port||u.username||u.password||u.pathname!=="/"||u.search||u.hash)
    throw new Error("COORDINATOR_EMULATOR_LOOPBACK_REQUIRED");
  return u.origin;
}
async function request(url:string,init:RequestInit={}):Promise<Response>{
  return fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(60_000),headers:{authorization:"Bearer owner",...(init.headers??{})}});
}
async function checked(response:Response):Promise<Response>{
  if(!response.ok)throw new Error("COORDINATOR_EMULATOR_HTTP_"+response.status);
  return response;
}
/** Emulator-only, create-only ELP transport. No ADC or production fallback.
 * Reuses the legacy ELP schema/quality/readback implementation, but batches
 * Firestore writes with create preconditions and a server-owned fence.
 */
class EmulatorClient implements BbcFirebaseClient {
  private pending=new Map<string,Record<string,unknown>>();
  private readonly root:string;
  private readonly documents:string;
  private readonly objects:string;
  constructor(private readonly intent:BbcPublicationIntent,firestore:string,storage:string,private readonly owned:()=>void){
    this.root="projects/"+intent.target.project+"/databases/(default)/documents";
    this.documents=firestore+"/v1/"+this.root;
    this.objects=storage+"/storage/v1/b/"+encodeURIComponent(intent.target.bucket)+"/o/";
    this.upload=storage+"/upload/storage/v1/b/"+encodeURIComponent(intent.target.bucket)+"/o";
  }
  private readonly upload:string;
  private docUrl(path:readonly string[]){return this.documents+"/"+path.map(encodeURIComponent).join("/");}
  async readDoc(path:readonly string[]):Promise<FirestoreDoc|null>{
    const queued=this.pending.get(path.join("/"));
    if(queued)return {fields:queued};
    const r=await request(this.docUrl(path));
    if(r.status===404)return null;
    const v=await (await checked(r)).json() as {fields:Record<string,Record<string,unknown>>;updateTime?:string};
    return {fields:decodeFields(v.fields??{}),...(v.updateTime?{updateTime:v.updateTime}:{})};
  }
  async listDocs(path:readonly string[]){
    let cursor="",result:Array<{id:string;document:FirestoreDoc}>=[];
    do{
      const u=new URL(this.docUrl(path));u.searchParams.set("pageSize","500");if(cursor)u.searchParams.set("pageToken",cursor);
      const r=await checked(await request(u.href)),v=await r.json() as {documents?:Array<{name:string;fields:Record<string,Record<string,unknown>>;updateTime?:string}>;nextPageToken?:string};
      result.push(...(v.documents??[]).map(x=>({id:x.name.split("/").at(-1)!,document:{fields:decodeFields(x.fields??{}),...(x.updateTime?{updateTime:x.updateTime}:{})}})));
      cursor=v.nextPageToken??"";
      if(result.length>10000)throw new Error("COORDINATOR_EMULATOR_INDEX_LIMIT");
    }while(cursor);
    return result;
  }
  async writeDoc(path:readonly string[],value:Record<string,unknown>,previous:FirestoreDoc|null){
    this.owned();
    if(previous)throw new Error("COORDINATOR_BBC_EXISTING_INDEX_UPDATE_BLOCKED");
    const key=path.join("/");
    if(this.pending.has(key))throw new Error("COORDINATOR_BBC_DUPLICATE_INDEX");
    this.pending.set(key,value);
  }
  async commit(){
    this.owned();
    const path=["coordinatorPublicationFences",this.intent.target.material_id];
    const fence={generation:this.intent.generation,manifestHash:this.intent.manifest_hash,ownerId:this.intent.target.uid,materialId:this.intent.target.material_id};
    const prior=await this.readDoc(path);
    if(prior){
      if(hashCanonical(prior.fields)!==hashCanonical(fence)||this.pending.size)throw new Error("COORDINATOR_BBC_REMOTE_FENCE_CONFLICT");
      return;
    }
    const writes=[...this.pending.entries(),[path.join("/"),fence] as const].map(([key,value])=>({
      update:{name:this.root+"/"+key,fields:fields(value)},currentDocument:{exists:false},
    }));
    this.owned();
    await checked(await request(this.documents+":commit",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({writes})}));
    this.pending.clear();
    const remote=await this.readDoc(path);
    if(!remote||hashCanonical(remote.fields)!==hashCanonical(fence))throw new Error("COORDINATOR_BBC_REMOTE_FENCE_READBACK_MISMATCH");
  }
  private async metadata(path:string):Promise<Record<string,any>|null>{
    const r=await request(this.objects+encodeURIComponent(path));
    return r.status===404?null:await (await checked(r)).json() as Record<string,any>;
  }
  async verifyObject(path:string,sha:string,size:number,metadata:Record<string,string>){
    const current=await this.metadata(path);
    if(!current||current.name!==path||Number(current.size)!==size||Object.entries(metadata).some(([k,v])=>current.metadata?.[k]!==v))
      throw new Error("COORDINATOR_BBC_STORAGE_METADATA_MISMATCH");
    const r=await checked(await request(this.objects+encodeURIComponent(path)+"?alt=media"));
    const b=Buffer.from(await r.arrayBuffer());
    if(b.length!==size||digest(b)!==sha)throw new Error("COORDINATOR_BBC_STORAGE_READBACK_MISMATCH");
  }
  async ensureObject(path:string,filePath:string,mime:string,sha:string,size:number,metadata:Record<string,string>):Promise<"uploaded"|"skipped">{
    const expected=Object.fromEntries(Object.entries(metadata).filter(([k])=>!["opId","payloadHash"].includes(k)));
    const current=await this.metadata(path);
    if(current){await this.verifyObject(path,sha,size,expected);return "skipped";}
    const data=readFileSync(filePath);
    if(data.length!==size||digest(data)!==sha)throw new Error("COORDINATOR_BBC_ARTIFACT_MISMATCH");
    const boundary="codepilot-"+randomUUID();
    const prefix=Buffer.from("--"+boundary+"\r\nContent-Type: application/json; charset=utf-8\r\n\r\n"+JSON.stringify({name:path,contentType:mime,metadata})+"\r\n--"+boundary+"\r\nContent-Type: "+mime+"\r\n\r\n");
    const body=Buffer.concat([prefix,data,Buffer.from("\r\n--"+boundary+"--\r\n")]);
    const url=new URL(this.upload);url.searchParams.set("uploadType","multipart");url.searchParams.set("ifGenerationMatch","0");url.searchParams.set("name",path);
    this.owned();
    const r=await request(url.href,{method:"POST",headers:{"content-type":"multipart/related; boundary="+boundary},body:new Uint8Array(body)});
    if(r.status!==409&&r.status!==412)await checked(r);
    await this.verifyObject(path,sha,size,expected);
    return r.ok?"uploaded":"skipped";
  }
}
export function createEmulatorBbcPublisher(config:{target:BbcPublisherTarget;firestore:string;storage:string}){
  const {target}=config,firestore=loopback(config.firestore),storage=loopback(config.storage);
  if(!/^demo-[a-z0-9-]{3,40}$/.test(target.project)||target.bucket!==target.project+".appspot.com"||!/^test-[A-Za-z0-9_-]{1,100}$/.test(target.uid))
    throw new Error("COORDINATOR_BBC_EMULATOR_TARGET_REQUIRED");
  return {target,publish:async(intent:BbcPublicationIntent,artifacts:ReadonlyMap<string,string>,owned:()=>void)=>{
    if(intent.target.project!==target.project||intent.target.bucket!==target.bucket||intent.target.uid!==target.uid)throw new Error("COORDINATOR_BBC_EMULATOR_TARGET_MISMATCH");
    const root=mkdtempSync(join(tmpdir(),"bbc-publisher-"));
    try{
      const source=artifacts.get(intent.hashes.media)!;
      const probe=JSON.parse(execFileSync(process.env.FFPROBE_PATH??"ffprobe",["-v","error","-show_entries","format=format_name","-of","json",source],{encoding:"utf8",timeout:60_000})) as {format:{format_name:string}};
      const ext=probe.format.format_name==="mp3"?"mp3":probe.format.format_name.includes("mp4")?"m4a":null;
      if(!ext)throw new Error("COORDINATOR_BBC_MEDIA_TYPE_UNSUPPORTED");
      const stem=join(root,"["+intent.video_id+"]"),media=stem+"."+ext,subtitle=stem+".srt",learning=stem+".learning.json";
      copyFileSync(source,media);copyFileSync(artifacts.get(intent.hashes.subtitle)!,subtitle);copyFileSync(artifacts.get(intent.hashes.learning_content)!,learning);
      const client=new EmulatorClient(intent,firestore,storage,owned);
      owned();
      const result=await syncBbcJobToFirebase({video_id:intent.video_id,title:intent.title,category:intent.category,media_path:media,subtitle_path:subtitle,learning_content_path:learning,media_hash:intent.hashes.media,subtitle_hash:intent.hashes.subtitle,learning_content_hash:intent.hashes.learning_content,quality_review_status:"PASSED",checkpoint_json:JSON.stringify({quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true},non_english_cue_indexes:intent.non_english_cues})},{cfg:target,client,libraryRoot:root,immutableLearning:true});
      owned();
      return {...result,publication_generation:intent.generation,manifest_hash:intent.manifest_hash};
    }finally{rmSync(root,{recursive:true,force:true});}
  }};
}
