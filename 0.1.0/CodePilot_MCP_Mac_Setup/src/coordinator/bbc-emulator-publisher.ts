import {createHash,randomUUID} from "node:crypto";
import {copyFileSync,mkdtempSync,createReadStream,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {Readable} from "node:stream";
import {digestFile,digestChunks,responseChunks,HARD_ARTIFACT_BYTES} from "./artifact-stream.js";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {encodeValue,decodeFields,syncBbcJobToFirebase,type BbcFirebaseClient,type FirestoreDoc} from "../workflows/bbc-firebase-sync.js";
import {GoogleAuth} from "google-auth-library";
import {hashCanonical,type BbcPublicationIntent,type BbcPublisherTarget} from "./store.js";

const digest=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
const fields=(x:Record<string,unknown>)=>Object.fromEntries(Object.entries(x).map(([k,v])=>[k,encodeValue(v)]));
function loopback(raw:string):string {
  const u=new URL(raw);
  if(u.protocol!=="http:"||u.hostname!=="127.0.0.1"||!u.port||u.username||u.password||u.pathname!=="/"||u.search||u.hash)
    throw new Error("COORDINATOR_EMULATOR_LOOPBACK_REQUIRED");
  return u.origin;
}
type Requester=(url:string,init?:RequestInit)=>Promise<Response>;
function authenticatedRequest(access:()=>string|Promise<string>):Requester {
  return async(url,init={})=>fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(120_000),headers:{...init.headers,authorization:"Bearer "+await access()}});
}
async function checked(response:Response):Promise<Response>{
  if(!response.ok)throw new Error("COORDINATOR_FIREBASE_HTTP_"+response.status);
  return response;
}
/** Shared remote CAS transport. All mutable pointer writes are fenced and
 * conditional; objects are create-only. One client per publication attempt. */
class VersionedClient implements BbcFirebaseClient {
  private pending=new Map<string,{fields:Record<string,unknown>;previous:FirestoreDoc|null}>();
  private observed=new Map<string,FirestoreDoc|null>();
  private readonly root:string;
  private readonly documents:string;
  private readonly objects:string;
  private readonly upload:string;
  private committed=false;
  private replay=false;
  private priorFence:FirestoreDoc|null=null;
  constructor(private readonly intent:BbcPublicationIntent,firestore:string,storage:string,private readonly owned:()=>void,private readonly request:Requester){
    this.root="projects/"+intent.target.project+"/databases/(default)/documents";
    this.documents=firestore+"/v1/"+this.root;
    this.objects=storage+"/storage/v1/b/"+encodeURIComponent(intent.target.bucket)+"/o/";
    this.upload=storage+"/upload/storage/v1/b/"+encodeURIComponent(intent.target.bucket)+"/o";
  }
  private docUrl(path:readonly string[]){return this.documents+"/"+path.map(encodeURIComponent).join("/");}
  private fencePath(){return ["coordinatorPublicationFences",this.intent.target.material_id];}
  private fence(){return {generation:this.intent.generation,manifestHash:this.intent.manifest_hash,ownerId:this.intent.target.uid,materialId:this.intent.target.material_id,publicationId:this.intent.publication_id};}
  private async remoteDoc(path:readonly string[]):Promise<FirestoreDoc|null>{
    const r=await this.request(this.docUrl(path));
    if(r.status===404)return null;
    const v=await (await checked(r)).json() as {fields:Record<string,Record<string,unknown>>;updateTime?:string};
    if(!v.updateTime)throw new Error("COORDINATOR_BBC_REMOTE_UPDATE_TIME_REQUIRED");
    return {fields:decodeFields(v.fields??{}),updateTime:v.updateTime};
  }
  async initialize(){
    this.owned();
    const fence=this.priorFence=await this.remoteDoc(this.fencePath());
    if(fence&&hashCanonical(fence.fields)===hashCanonical(this.fence())){this.replay=true;return;}
    const prior=this.intent.predecessor;
    if(!prior){
      if(fence||this.intent.generation!==1)throw new Error("COORDINATOR_BBC_REMOTE_FENCE_CONFLICT");
      return;
    }
    const expected={generation:prior.generation,manifestHash:prior.manifest_hash,ownerId:this.intent.target.uid,materialId:this.intent.target.material_id};
    if(!fence||this.intent.generation!==prior.generation+1||
      (prior.remote_fence_sha256 ? hashCanonical(fence.fields)!==prior.remote_fence_sha256||hashCanonical(fence.fields)!==hashCanonical({...expected,publicationId:prior.publication_id}) : hashCanonical(fence.fields)!==hashCanonical(expected)))
      throw new Error("COORDINATOR_BBC_REMOTE_FENCE_CONFLICT");
  }
  private targetLabel(key:string):string|undefined{
    const base=["users",this.intent.target.uid,"materials",this.intent.target.material_id].join("/");
    const changes=["users",this.intent.target.uid,"libraryChanges"].join("/");
    const id=this.intent.target.material_id;
    return ({[base]:"material_index",[base+"/subtitleTracks/en"]:"subtitle_en",[base+"/subtitleTracks/zh"]:"subtitle_zh",[base+"/learningDocuments/current"]:"learning_index",[changes+"/materialTitle_"+id]:"materialTitle",[changes+"/materialFolders_"+id]:"materialFolders"})[key];
  }
  async readDoc(path:readonly string[]):Promise<FirestoreDoc|null>{
    const key=path.join("/");
    const queued=this.pending.get(key);
    if(queued)return {fields:queued.fields};
    if(this.committed)return this.remoteDoc(path);
    if(this.observed.has(key))return this.observed.get(key)!;
    const result=await this.remoteDoc(path),label=this.targetLabel(key);
    if(!this.replay&&label){
      const expected=this.intent.predecessor?.readback[label];
      if(expected){
        if(!result||!(hashCanonical(result.fields)===expected||digest(Buffer.from(JSON.stringify(result.fields)))===expected))throw new Error("COORDINATOR_BBC_REMOTE_PREDECESSOR_CONFLICT_"+label);
        if(label==="learning_index"&&result.fields.storagePath!==this.intent.predecessor!.learning_storage_path)throw new Error("COORDINATOR_BBC_REMOTE_PREDECESSOR_CONFLICT");
      }else if(result)throw new Error("COORDINATOR_BBC_UNMANAGED_INDEX_CONFLICT_"+label);
    }
    this.observed.set(key,result);
    return result;
  }
  async listDocs(path:readonly string[]){
    let cursor="",result:Array<{id:string;document:FirestoreDoc}>=[];
    do{
      const u=new URL(this.docUrl(path));u.searchParams.set("pageSize","500");if(cursor)u.searchParams.set("pageToken",cursor);
      const r=await checked(await this.request(u.href)),v=await r.json() as {documents?:Array<{name:string;fields:Record<string,Record<string,unknown>>;updateTime?:string}>;nextPageToken?:string};
      result.push(...(v.documents??[]).map(x=>({id:x.name.split("/").at(-1)!,document:{fields:decodeFields(x.fields??{}),...(x.updateTime?{updateTime:x.updateTime}:{})}})));
      cursor=v.nextPageToken??"";
      if(result.length>10000)throw new Error("COORDINATOR_EMULATOR_INDEX_LIMIT");
    }while(cursor);
    return result;
  }
  async writeDoc(path:readonly string[],value:Record<string,unknown>,previous:FirestoreDoc|null){
    this.owned();
    if(this.replay)throw new Error("COORDINATOR_BBC_REMOTE_REPLAY_CONFLICT");
    const key=path.join("/");
    if(this.pending.has(key)||!this.observed.has(key)||this.observed.get(key)!==previous)throw new Error("COORDINATOR_BBC_DUPLICATE_INDEX");
    if(previous&&(!this.intent.predecessor||!previous.updateTime||!this.targetLabel(key)))throw new Error("COORDINATOR_BBC_EXISTING_INDEX_UPDATE_BLOCKED");
    this.pending.set(key,{fields:value,previous});
  }
  async verifyFence(){
    this.owned();
    const remote=await this.remoteDoc(this.fencePath());
    if(!remote||hashCanonical(remote.fields)!==hashCanonical(this.fence()))throw new Error("COORDINATOR_BBC_REMOTE_FENCE_READBACK_MISMATCH");
    return hashCanonical(remote.fields);
  }
  async commit(){
    this.owned();
    if(this.replay){
      if(this.pending.size)throw new Error("COORDINATOR_BBC_REMOTE_REPLAY_CONFLICT");
      await this.verifyFence();this.committed=true;return;
    }
    const precondition=(doc:FirestoreDoc|null)=>doc?{updateTime:doc.updateTime!}:{exists:false};
    const writes:Array<Record<string,unknown>>=[...this.pending.entries()].map(([key,value])=>({
      update:{name:this.root+"/"+key,fields:fields(value.fields)},currentDocument:precondition(value.previous),
    }));
    // Even unchanged indexes must remain at their observed version until commit.
    for(const [key,doc] of this.observed)if(!this.pending.has(key))writes.push({verify:this.root+"/"+key,currentDocument:precondition(doc)});
    writes.push({update:{name:this.root+"/"+this.fencePath().join("/"),fields:fields(this.fence())},currentDocument:precondition(this.priorFence)});
    this.owned();
    await checked(await this.request(this.documents+":commit",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({writes})}));
    this.pending.clear();this.committed=true;
    await this.verifyFence();
  }
  private async metadata(path:string):Promise<Record<string,any>|null>{
    const r=await this.request(this.objects+encodeURIComponent(path));
    return r.status===404?null:await (await checked(r)).json() as Record<string,any>;
  }
  async verifyObject(path:string,sha:string,size:number,metadata:Record<string,string>){
    const current=await this.metadata(path);
    if(!current||current.name!==path||Number(current.size)!==size||Object.entries(metadata).some(([k,v])=>current.metadata?.[k]!==v))
      throw new Error("COORDINATOR_BBC_STORAGE_METADATA_MISMATCH");
    const r=await checked(await this.request(this.objects+encodeURIComponent(path)+"?alt=media"));
    const result=await digestChunks(responseChunks(r),size);
    if(result.size_bytes!==size||result.sha256!==sha)throw new Error("COORDINATOR_BBC_STORAGE_READBACK_MISMATCH");
  }
  async ensureObject(path:string,filePath:string,mime:string,sha:string,size:number,metadata:Record<string,string>):Promise<"uploaded"|"skipped">{
    const expected=Object.fromEntries(Object.entries(metadata).filter(([k])=>!["opId","payloadHash"].includes(k)));
    const current=await this.metadata(path);
    if(current){await this.verifyObject(path,sha,size,expected);return "skipped";}
    const data=await digestFile(filePath,HARD_ARTIFACT_BYTES);
    if(data.size_bytes!==size||data.sha256!==sha)throw new Error("COORDINATOR_BBC_ARTIFACT_MISMATCH");
    const boundary="codepilot-"+randomUUID();
    const prefix=Buffer.from("--"+boundary+"\r\nContent-Type: application/json; charset=utf-8\r\n\r\n"+JSON.stringify({name:path,contentType:mime,metadata})+"\r\n--"+boundary+"\r\nContent-Type: "+mime+"\r\n\r\n");
    const suffix=Buffer.from("\r\n--"+boundary+"--\r\n");
    const body=Readable.toWeb(Readable.from((async function*(){yield prefix;yield* createReadStream(filePath);yield suffix;})())) as ReadableStream;
    const url=new URL(this.upload);url.searchParams.set("uploadType","multipart");url.searchParams.set("ifGenerationMatch","0");url.searchParams.set("name",path);
    this.owned();
    const r=await this.request(url.href,{method:"POST",headers:{"content-type":"multipart/related; boundary="+boundary,"content-length":String(prefix.length+size+suffix.length)},body,duplex:"half"} as RequestInit);
    if(r.status!==409&&r.status!==412)await checked(r);
    await this.verifyObject(path,sha,size,expected);
    return r.ok?"uploaded":"skipped";
  }
}
function createBbcPublisher(target:BbcPublisherTarget,firestore:string,storage:string,request:Requester){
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
      const client=new VersionedClient(intent,firestore,storage,owned,request);
      await client.initialize();
      owned();
      const result=await syncBbcJobToFirebase({video_id:intent.video_id,title:intent.title,category:intent.category,media_path:media,subtitle_path:subtitle,learning_content_path:learning,media_hash:intent.hashes.media,subtitle_hash:intent.hashes.subtitle,learning_content_hash:intent.hashes.learning_content,quality_review_status:"PASSED",checkpoint_json:JSON.stringify({quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true},non_english_cue_indexes:intent.non_english_cues})},{cfg:target,client,libraryRoot:root,immutableLearning:true,versionedPublication:true});
      owned();
      return {...result,publication_generation:intent.generation,manifest_hash:intent.manifest_hash,remote_fence_sha256:await client.verifyFence()};
    }finally{rmSync(root,{recursive:true,force:true});}
  }};
}

export function createEmulatorBbcPublisher(config:{target:BbcPublisherTarget;firestore:string;storage:string}){
  const {target}=config,firestore=loopback(config.firestore),storage=loopback(config.storage);
  if(!/^demo-[a-z0-9-]{3,40}$/.test(target.project)||target.bucket!==target.project+".appspot.com"||!/^test-[A-Za-z0-9_-]{1,100}$/.test(target.uid))
    throw new Error("COORDINATOR_BBC_EMULATOR_TARGET_REQUIRED");
  return createBbcPublisher(target,firestore,storage,authenticatedRequest(()=>"owner"));
}
/** Explicit production ADC only. No worker-supplied target, credentials, custom
 * hosts, emulator fallback or local publisher fallback. ADC token remains
 * in server memory and is refreshed by the official library. */
export function createProductionBbcPublisher(config:{target:BbcPublisherTarget;enabled:boolean}){
  const {target}=config;
  if(!config.enabled||target.project!=="english-learning-player-auth"||target.bucket!=="english-learning-player-auth.firebasestorage.app"||!/^[A-Za-z0-9:_-]{1,128}$/.test(target.uid)||process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_STORAGE_EMULATOR_HOST||process.env.STORAGE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST)
    throw new Error("COORDINATOR_BBC_PRODUCTION_TARGET_INVALID");
  const auth=new GoogleAuth({projectId:target.project,scopes:["https://www.googleapis.com/auth/cloud-platform"]});
  return createBbcPublisher(target,"https://firestore.googleapis.com","https://storage.googleapis.com",authenticatedRequest(async()=>{
    try {
      const token=await auth.getAccessToken();
      if(!token||/\s/.test(token))throw new Error("empty");
      return token;
    } catch {throw new Error("COORDINATOR_BBC_SERVER_ADC_UNAVAILABLE");}
  }));
}
