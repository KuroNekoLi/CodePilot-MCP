import { z } from "zod";
import { projectIdSchema, auditOverride, expectedRevisionSchema } from "../security-policy/schema.js";

/** Additional, owner-requested development checks; never replace existing gates. */
export const developmentCheck = z.enum(["lint", "test", "hookReview"]);
export type DevelopmentCheck = z.infer<typeof developmentCheck>;
const overrides = z.strictObject({
  lint: auditOverride.exclude(["inherit"]).optional(),
  test: auditOverride.exclude(["inherit"]).optional(),
  hookReview: auditOverride.exclude(["inherit"]).optional(),
});
export const projectPolicyStateSchema = z.strictObject({
  version: z.literal(1),
  revision: expectedRevisionSchema,
  global: z.strictObject({lint:z.boolean(), test:z.boolean(), hookReview:z.boolean()}),
  projects: z.record(projectIdSchema, overrides),
});
export type ProjectPolicyState = z.infer<typeof projectPolicyStateSchema>;
export const projectPolicyChangeSchema = z.discriminatedUnion("scope", [
  z.strictObject({scope:z.literal("global"), check:developmentCheck, enabled:z.boolean()}),
  z.strictObject({scope:z.literal("project"), projectId:projectIdSchema, check:developmentCheck, mode:auditOverride}),
]);
export type ProjectPolicyChange = z.infer<typeof projectPolicyChangeSchema>;
export function initialProjectPolicy():ProjectPolicyState {
  return {version:1, revision:0, global:{lint:false,test:false,hookReview:false},projects:{}};
}
