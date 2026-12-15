import { randomUUID } from "node:crypto";
import { consumeOwnerProof, type OwnerProof } from "../../trust/owner.js";
import { assertBindingCurrent, bindWorkspace, type RepositoryBinding } from "./repository-identity.js";
import type { RepositoryVerifier } from "./github-provider.js";
import type { ApprovedWorkspace } from "./workspace-binding.js";

export type MemoryAccess = "read" | "write";
type Target = Readonly<{device_id:string;project_id:string;access:MemoryAccess}>;
type Snapshot = Readonly<{binding:RepositoryBinding;account_id:string;repository_owner_id:string;access:MemoryAccess}>;
export type EnrollmentPreview = Readonly<Snapshot & {preview_id:string;expires_at:number}>;
export type Enrollment = Readonly<Snapshot & {enrollment_id:string;generation:number}>;
const safeId=/^[A-Za-z0-9_-]{1,100}$/;
const maxEntries=128,previewTtl=5*60*1000;
// Local controller only; no token is issued, enrollment ID alone grants nothing.
export class OwnerEnrollmentAuthority{
  private revision=0;
  private readonly previews=new Map<string,{preview:EnrollmentPreview;revision:number}>();
  private readonly grants=new Map<string,Enrollment>();
  private readonly currentByWorkspace=new Map<string,string>();
  constructor(private readonly options:{
    tenant_id:string;
    verify:RepositoryVerifier;
    workspace:(deviceId:string,projectId:string)=>Promise<ApprovedWorkspace>;
    now?:()=>number;
  }){
    if(!safeId.test(options.tenant_id))throw Error("INVALID_MEMORY_TENANT");
  }
  private now(){return this.options.now?.()??Date.now();}
  private key(deviceId:string,projectId:string){return JSON.stringify([deviceId,projectId]);}
  private async snapshot(target:Target):Promise<Snapshot>{
    if(!safeId.test(target.device_id)||!safeId.test(target.project_id)||!["read","write"].includes(target.access))
      throw Error("MEMORY_ENROLLMENT_INVALID_TARGET");
    const workspace=await this.options.workspace(target.device_id,target.project_id);
    if(workspace.identity.device_id!==target.device_id||workspace.identity.project_id!==target.project_id||
       (target.access==="write"&&!workspace.can_write))throw Error("MEMORY_WORKSPACE_ACCESS_DENIED");
    const provider=await this.options.verify(this.options.tenant_id,workspace.identity.locator);
    if(provider.repository.tenant_id!==this.options.tenant_id)throw Error("MEMORY_ENROLLMENT_SCOPE_CHANGED");
    const current=await this.options.workspace(target.device_id,target.project_id);
    const binding=bindWorkspace(workspace.identity,provider.repository);
    assertBindingCurrent(binding,current.identity,provider.repository);
    if(target.access==="write"&&!current.can_write)throw Error("MEMORY_WORKSPACE_ACCESS_DENIED");
    return Object.freeze({binding,account_id:provider.account_id,
      repository_owner_id:provider.repository_owner_id,access:target.access});
  }
  private verifySnapshot(old:Snapshot,current:Snapshot){
    assertBindingCurrent(old.binding,current.binding.workspace,current.binding.repository);
    if(old.access!==current.access||old.account_id!==current.account_id||old.repository_owner_id!==current.repository_owner_id)
      throw Error("MEMORY_ENROLLMENT_SCOPE_CHANGED");
  }
  async preview(target:Target):Promise<EnrollmentPreview>{
    for(const [id,value] of this.previews)if(value.preview.expires_at<=this.now())this.previews.delete(id);
    if(this.previews.size>=maxEntries)throw Error("MEMORY_ENROLLMENT_CAPACITY");
    const revision=this.revision;
    const snapshot=await this.snapshot(target);
    if(revision!==this.revision)throw Error("MEMORY_ENROLLMENT_SCOPE_CHANGED");
    if(this.previews.size>=maxEntries)throw Error("MEMORY_ENROLLMENT_CAPACITY");
    const preview=Object.freeze({...snapshot,preview_id:randomUUID(),expires_at:this.now()+previewTtl});
    this.previews.set(preview.preview_id,{preview,revision});
    return preview;
  }
  async activate(previewId:string,proof:OwnerProof):Promise<Enrollment>{
    const entry=this.previews.get(previewId);
    if(!entry)throw Error("MEMORY_ENROLLMENT_PREVIEW_UNAVAILABLE");
    this.previews.delete(previewId);
    consumeOwnerProof(proof);
    const old=entry.preview;
    if(old.expires_at<=this.now()||entry.revision!==this.revision)throw Error("MEMORY_ENROLLMENT_PREVIEW_STALE");
    const w=old.binding.workspace;
    const fresh=await this.snapshot({device_id:w.device_id,project_id:w.project_id,access:old.access});
    this.verifySnapshot(old,fresh);
    if(old.expires_at<=this.now()||entry.revision!==this.revision)throw Error("MEMORY_ENROLLMENT_PREVIEW_STALE");
    const key=this.key(w.device_id,w.project_id),prior=this.currentByWorkspace.get(key);
    if(!prior&&this.grants.size>=maxEntries)throw Error("MEMORY_ENROLLMENT_CAPACITY");
    if(prior)this.grants.delete(prior);
    const grant=Object.freeze({...fresh,enrollment_id:randomUUID(),generation:++this.revision});
    this.grants.set(grant.enrollment_id,grant);this.currentByWorkspace.set(key,grant.enrollment_id);
    return grant;
  }
  // Trusted local composition must authenticate the device session separately.
  async authorize(enrollmentId:string,target:Target):Promise<Enrollment>{
    const grant=this.grants.get(enrollmentId);
    if(!grant||grant.binding.workspace.device_id!==target.device_id||
       grant.binding.workspace.project_id!==target.project_id||
       !["read","write"].includes(target.access)||
       (target.access==="write"&&grant.access!=="write"))throw Error("MEMORY_ENROLLMENT_ACCESS_DENIED");
    const fresh=await this.snapshot({...target,access:grant.access});
    this.verifySnapshot(grant,fresh);
    if(this.grants.get(enrollmentId)!==grant)throw Error("MEMORY_ENROLLMENT_ACCESS_DENIED");
    return grant;
  }
  revoke(enrollmentId:string,proof:OwnerProof):void{
    consumeOwnerProof(proof);
    const grant=this.grants.get(enrollmentId);
    if(!grant)throw Error("MEMORY_ENROLLMENT_ACCESS_DENIED");
    const w=grant.binding.workspace;
    this.grants.delete(enrollmentId);this.currentByWorkspace.delete(this.key(w.device_id,w.project_id));
    ++this.revision;
  }
}
