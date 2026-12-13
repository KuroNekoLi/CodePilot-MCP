import type Database from "better-sqlite3";
import { z } from "zod";
import { beginMaintenance, maintenanceHeartbeat, maintenanceStatus, transitionMaintenance, takeoverMaintenance, visibleSession, type Principal } from "./maintenance.js";
import { hashCanonical,idempotent,emergencyMaintenanceRevoke } from "./store.js";
const ID=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const prefix="/api/v2/maintenance";
const begin=z.object({scope:z.object({type:z.enum(["GLOBAL","WORKER","PUBLISHER"]),id:ID}).strict(),operation_kind:z.enum(["MANUAL","DEPLOY","CUTOVER"]),reason_code:ID,reason:z.string().max(500).optional(),deployment_id:ID.optional(),target_revision:z.string().regex(/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/).optional(),previous_revision:z.string().regex(/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/).optional()}).strict();
const version={generation:z.string().uuid(),expected_state_version:z.number().int().positive()};
const heartbeat=z.object(version).strict();
const rev=z.string().regex(/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/);
const projectionProof=z.object({config_sha256:z.string().regex(/^[a-f0-9]{64}$/),mode:z.enum(["OFF","CANARY","ON"]),material_id:z.string().max(128),publisher_image_id:z.string().regex(/^sha256:[a-f0-9]{64}$/)}).strict();
const projectionInterrupted=z.object({config_sha256:z.string().regex(/^[a-f0-9]{64}$/),material_id:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),publisher_image_id:z.string().regex(/^sha256:[a-f0-9]{64}$/),coordinator_mode:z.enum(["OFF","CANARY","ON"]),publisher_mode:z.enum(["OFF","ENABLED","MISSING"])}).strict();
const recovery=z.object({kind:z.literal("RECOVERY_PROOF"),session_id:z.string().uuid(),generation:z.string().uuid(),receipt_id:ID,observed_at_ms:z.number().int().positive(),lock_held:z.literal(true),prior_process_stopped:z.literal(true),disposition:z.enum(["RESUME_DRAIN","CANCEL_UNSTARTED","RESUME_DEPLOY","VERIFY_TARGET","ROLLBACK"]),observed_revision:rev.optional(),no_side_effects:z.literal(true).optional(),compatible_previous:z.literal(true).optional(),backup_verified:z.literal(true).optional(),projection_config:projectionProof.optional(),projection_interrupted:projectionInterrupted.optional()}).strict();
const cutover=z.object({kind:z.literal("CUTOVER_PROOF"),session_id:z.string().uuid(),generation:z.string().uuid(),receipt_id:ID,observed_at_ms:z.number().int().positive(),lock_held:z.literal(true),prior_process_stopped:z.literal(true),legacy_generation:ID,deployment_id:ID,target_revision:rev,previous_revision:rev,backup_verified:z.literal(true),schema:z.literal(4),protocol:z.literal(2),health_ready:z.literal(true),round_trip:z.literal(true),mounts_verified:z.literal(true),unrelated_services_verified:z.literal(true),devices:z.array(z.object({device_id:ID,status:z.enum(["VERIFIED","DEFERRED"]),target_revision:rev.optional(),observed_revision:rev.optional(),protocol:z.literal(2).optional(),round_trip:z.literal(true).optional(),old_process_stopped:z.literal(true),reason:z.string().max(500).optional()}).strict()).max(500)}).strict();
const takeover=z.object({...version,reason:z.string().trim().min(1).max(500),evidence:recovery}).strict();
const emergency=z.object({session_id:z.string().uuid(),...version,reason:z.string().trim().min(1).max(500),resource:z.discriminatedUnion("kind",[
 z.object({kind:z.literal("JOB"),job_id:ID,worker_id:ID,fencing_token:z.number().int().nonnegative()}).strict(),
 z.object({kind:z.literal("DISCOVERY"),sweep_id:ID,worker_id:ID,agent_slot:z.number().int().min(1).max(5)}).strict(),
 z.object({kind:z.literal("PUBLISHER"),publication_id:ID,owner:ID,publication_generation:z.number().int().nonnegative(),execution_attempt:z.number().int().nonnegative(),prior_process_stopped:z.literal(true),external_write_quiescent:z.literal(true),readback_sha256:z.string().regex(/^[a-f0-9]{64}$/),observed_at_ms:z.number().int().positive()}).strict()
 ])}).strict();
const transition=z.object({...version,action:z.enum(["observe-drain","cancel","complete","request-recovery","begin-deploy","verify-deploy","begin-rollback","recover"]),evidence:z.discriminatedUnion("kind",[
 z.object({kind:z.literal("NO_SIDE_EFFECTS")}).strict(),
 z.object({kind:z.literal("NATIVE_RECEIPT"),phase:z.enum(["INTENT","VERIFIED","ROLLBACK_VERIFIED"]),receipt_id:ID,session_id:z.string().uuid(),generation:z.string().uuid(),deployment_id:ID,scope_type:z.enum(["GLOBAL","WORKER","PUBLISHER"]),scope_id:ID,target_revision:z.string().regex(/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/),observed_revision:z.string().regex(/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/),observed_at_ms:z.number().int().positive(),lock_held:z.literal(true),health_ready:z.literal(true).optional(),protocol:z.literal(2).optional(),round_trip:z.literal(true).optional(),mounts_verified:z.literal(true).optional(),unrelated_services_verified:z.literal(true).optional(),projection_config:projectionProof.optional()}).strict(),recovery,cutover
 ]).optional()}).strict();
function parse<T>(schema:z.ZodType<T>,raw:unknown):T{const result=schema.safeParse(raw);if(!result.success)throw Error("MAINTENANCE_INVALID_REQUEST");return result.data;}
export function maintenanceRoute(db:Database.Database,actor:Principal,method:string,path:string,raw:unknown,key:unknown,now=Date.now()):{status:number;body:unknown}{
 const lookup=path.match(/^\/api\/v2\/maintenance\/operations\/([A-Za-z0-9][A-Za-z0-9._:-]{0,159})$/);
 if(method==="GET"&&lookup){
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  // Lookup original admin mutation by its key. Never replay an ambiguous write.
  const paths=db.prepare("SELECT scope,request_hash,response_json FROM coordinator_idempotency WHERE scope LIKE 'maintenance-%' AND idempotency_key=?").all(lookup[1]!) as Array<{scope:string;request_hash:string;response_json:string}>;
  const matches=paths.filter(row=>{
   const response=JSON.parse(row.response_json) as {session_id?:string};
   if(!response.session_id)return false;
   const candidates=[prefix+"/sessions",prefix+"/emergency/revoke",...["heartbeat","transition","takeover"].map(action=>prefix+"/sessions/"+response.session_id+"/"+action)];
   return candidates.some(candidate=>row.scope==="maintenance-"+hashCanonical([actor.type,actor.id,candidate]).slice(0,48));
  });
  if(matches.length>1)throw Error("MAINTENANCE_IDEMPOTENCY_AMBIGUOUS");
  return {status:200,body:{found:matches.length===1,request_hash:matches[0]?.request_hash??null,response:matches.length===1?JSON.parse(matches[0]!.response_json):null}};
 }
 if(method==="GET"&&path===prefix+"/status")return {status:200,body:maintenanceStatus(db,actor,now)};
 const match=path.match(/^\/api\/v2\/maintenance\/sessions\/([0-9a-f-]{36})(?:\/(heartbeat|transition|takeover))?$/);
 if(method==="GET"&&match&&!match[2])return {status:200,body:visibleSession(db,actor,match[1]!)};
 if(method!=="POST")throw Error("MAINTENANCE_ROUTE_NOT_FOUND");
 if(typeof key!=="string"||!ID.safeParse(key).success)throw Error("MAINTENANCE_INVALID_REQUEST");
 const scope="maintenance-"+hashCanonical([actor.type,actor.id,path]).slice(0,48);
 if(path===prefix+"/sessions"){
  const input=parse(begin,raw);
  const session=idempotent(db,scope,key,input,now,()=>beginMaintenance(db,actor,input as Parameters<typeof beginMaintenance>[2],now));
  return {status:201,body:session};
 }
 if(match?.[2]==="takeover"){
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  const input=parse(takeover,raw);
  return {status:200,body:idempotent(db,scope,key,input,now,()=>takeoverMaintenance(db,actor,match[1]!,input as Parameters<typeof takeoverMaintenance>[3],now))};
 }
 if(path===prefix+"/emergency/revoke"){
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  const input=parse(emergency,raw);
  return {status:200,body:idempotent(db,scope,key,input,now,()=>emergencyMaintenanceRevoke(db,actor,input,now))};
 }
 if(match?.[2]==="heartbeat"){
  const input=parse(heartbeat,raw);
  return {status:200,body:idempotent(db,scope,key,input,now,()=>maintenanceHeartbeat(db,actor,match[1]!,input.generation,input.expected_state_version,now))};
 }
 if(match?.[2]==="transition"){
  const input=parse(transition,raw);
  return {status:200,body:idempotent(db,scope,key,input,now,()=>transitionMaintenance(db,actor,match[1]!,input as Parameters<typeof transitionMaintenance>[3],now))};
 }
 throw Error("MAINTENANCE_ROUTE_NOT_FOUND");
}
export function maintenanceHttpStatus(code:string):number|undefined{
 if(code==="UPDATE_REQUIRED")return 426;
 if(code==="COORDINATOR_MAINTENANCE_DRAINING")return 409;
 if(code==="MAINTENANCE_EVIDENCE_UNAVAILABLE")return 503;
 if(code==="MAINTENANCE_INVALID_REQUEST")return 400;
 if(code.endsWith("_FORBIDDEN")&&code.startsWith("MAINTENANCE_"))return 403;
 if(code.startsWith("MAINTENANCE_")&&code.endsWith("_NOT_FOUND"))return 404;
 if(code.startsWith("MAINTENANCE_"))return 409;
 return undefined;
}
