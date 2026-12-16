import { spawnSync } from "node:child_process";
import type { ScheduleAdminRequest } from "../coordinator/schedule-native-admin.js";
import { isUnifiedOwnerAuthorized } from "../trust/owner-authority.js";
import { invokeOwnerHelper } from "../trust/owner-provisioning.js";

export function ownerScheduleEnabled(env = process.env): boolean {
  return isUnifiedOwnerAuthorized("schedule-admin", { env });
}

export async function ownerScheduleRequest(
  value: ScheduleAdminRequest,
  env = process.env,
  spawn = spawnSync,
): Promise<unknown> {
  return invokeOwnerHelper("schedule-admin", value, { env, spawn });
}
