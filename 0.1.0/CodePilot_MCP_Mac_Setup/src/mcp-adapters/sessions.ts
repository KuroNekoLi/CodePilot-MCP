import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {requireProjectTrustedMode} from '../workspace/registry.js';
export const scopeSchema=z.strictObject({origins:z.array(z.string().url()).max(12).default([]),desktop:z.array(z.strictObject({app:z.string().min(1).max(150),window_title:z.string().max(300).optional(),window_id:z.number().int().positive().optional()})).max(8).default([]),full_screen:z.boolean().default(false),allow_existing_browser:z.boolean().default(false)});
export type Scope=z.infer<typeof scopeSchema>;
export type Session={id:string;project:string;approval:string;root:string;mode:'observe'|'interactive';scope:Scope;expires:number;abort:AbortController;revoked:boolean;timer?:NodeJS.Timeout};
const forbiddenApp=/terminal|iterm|keychain|password|system settings|system preferences|security|mail|messages|密碼|鑰匙圈|系統設定|終端機|郵件|訊息/i;
export class Sessions{
 private entries=new Map<string,Session>();
 async start(project:string,mode:Session['mode'],input:Scope,ttl=600){
  const owner=await requireProjectTrustedMode(project),scope=scopeSchema.parse(input);
  if(!Number.isInteger(ttl)||ttl<30||ttl>1800)throw new Error('MCP_SESSION_TTL_INVALID');
  scope.origins=scope.origins.map(value=>{const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.origin!==value.replace(/\/$/,''))throw new Error('MCP_SCOPE_INVALID');return u.origin;});
  if(scope.desktop.some(d=>forbiddenApp.test(d.app)))throw new Error('MCP_HIGH_RISK_APP_DENIED');
  this.expire();if(this.entries.size>=100)throw new Error('MCP_SESSION_LIMIT');
  const s:Session={id:randomUUID(),project,approval:owner.approval_id,root:owner.canonical_root,mode,scope,expires:Date.now()+ttl*1000,abort:new AbortController(),revoked:false};s.timer=setTimeout(()=>{s.revoked=true;s.abort.abort();this.entries.delete(s.id);},ttl*1000);s.timer.unref();this.entries.set(s.id,s);return this.summary(s);
 }
 private expire(){for(const [id,s]of this.entries)if(s.revoked||s.expires<=Date.now()){s.abort.abort();clearTimeout(s.timer);this.entries.delete(id);}}
 summary(s:Session){return {session_id:s.id,project_id:s.project,mode:s.mode,scope:s.scope,expires_at:new Date(s.expires).toISOString(),authorization:'trusted_workspace_shared_browser_desktop_shell',revoked:s.revoked};}
 async require(project:string,id:string,effect:'observe'|'interactive'='observe'){
  this.expire();const s=this.entries.get(id);if(!s||s.project!==project)throw new Error('MCP_SESSION_REVOKED_OR_EXPIRED');
  const owner=await requireProjectTrustedMode(project);if(owner.approval_id!==s.approval||owner.canonical_root!==s.root){this.revoke(project,id);throw new Error('MCP_SESSION_AUTHORIZATION_CHANGED');}
  if(effect==='interactive'&&s.mode!=='interactive')throw new Error('MCP_OBSERVE_MODE');return s;
 }
 revoke(project:string,id?:string){let count=0;for(const [key,s]of this.entries)if(s.project===project&&(!id||id===key)){s.revoked=true;s.abort.abort();clearTimeout(s.timer);this.entries.delete(key);count++;}return {revoked:count};}
 close(){for(const project of new Set([...this.entries.values()].map(s=>s.project)))this.revoke(project);}
 async status(project:string,id:string){return this.summary(await this.require(project,id));}
}
