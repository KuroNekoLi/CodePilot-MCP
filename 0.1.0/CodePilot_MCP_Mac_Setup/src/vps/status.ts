import { z } from "zod";

const schema=z.object({
  image_revision:z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  image_build_fingerprint:z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  image_digest:z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable().optional(),
  deployment_lock:z.enum(["held","free","unknown"]),
  deployment_target_revision:z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  maintenance:z.object({enabled:z.boolean(),generation:z.string().max(128),running_count:z.number().int().nonnegative(),drained:z.boolean()}).nullable(),
  health:z.enum(["ok","unavailable"]),
  readiness:z.enum(["ready","unavailable"]),
});
export function parseCoordinatorStatus(stdout:string){
  try{return schema.parse(JSON.parse(stdout));}
  catch{throw Error("VPS_SSH_STATUS_INVALID");}
}
