import { z } from "zod";

/** These policies schedule additional repository audits only.
 * Existing tool execution validation does not consume these settings.
 */
export const auditOverride = z.enum(["inherit", "enabled", "disabled"]);
export const projectIdSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);
const revisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const policyStateSchema = z.strictObject({
  version: z.literal(1),
  revision: revisionSchema,
  global: z.strictObject({ optionalRepositoryAudit: z.boolean() }),
  projects: z.record(projectIdSchema, auditOverride.exclude(["inherit"])),
});
export type PolicyState = z.infer<typeof policyStateSchema>;
export const policyChangeSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("global"), enabled: z.boolean() }),
  z.strictObject({ scope: z.literal("project"), projectId: projectIdSchema, mode: auditOverride }),
]);
export type PolicyChange = z.infer<typeof policyChangeSchema>;
export const expectedRevisionSchema = revisionSchema;
export function initialPolicy(): PolicyState {
  return { version: 1, revision: 0, global: { optionalRepositoryAudit: false }, projects: {} };
}
