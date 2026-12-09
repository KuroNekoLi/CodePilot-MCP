import { z } from "zod";

const schema=z.object({
  image_revision:z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  image_build_fingerprint:z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  image_digest:z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable().optional(),
  deployment_lock:z.enum(["held","free","unknown"]),
  deployment_target_revision:z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  maintenance:z.object({enabled:z.boolean(),generation:z.string().max(128),running_count:z.number().int().nonnegative(),drained:z.boolean()}).nullable(),
  maintenance_control:z.object({maintenance_protocol:z.literal(2),authority:z.literal("vps-coordinator"),evaluated_at_ms:z.number().int(),global:z.object({admission:z.enum(["OPEN","BLOCKED"]),active_session:z.object({session_id:z.string(),generation:z.string(),state:z.string(),operation_kind:z.string(),last_error_code:z.string().nullable()}).passthrough().nullable()}),workers:z.array(z.object({device_id:z.string(),effective_admission:z.enum(["OPEN","BLOCKED"]),active_session:z.object({session_id:z.string(),generation:z.string(),state:z.string()}).passthrough().nullable(),leases:z.object({drained:z.boolean(),live_count:z.number().int().nonnegative()}).passthrough()})),central_leases:z.object({live_count:z.number().int().nonnegative(),drained:z.boolean(),unresolved_publisher:z.number().int().nonnegative()}).passthrough(),required_worker_protocol:z.literal(2)}).nullable().optional(),
  health:z.enum(["ok","unavailable"]),
  readiness:z.enum(["ready","unavailable"]),
});
export function parseCoordinatorStatus(stdout:string){
  try{return schema.parse(JSON.parse(stdout));}
  catch{throw Error("VPS_SSH_STATUS_INVALID");}
}
