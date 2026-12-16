import { z } from "zod";
export const trustDomain = z.enum([
  "workspace",
  "postman",
  "git",
  "terminal",
  "computer_use",
  "adapter",
  "ide",
  "memory",
  "oracle",
  "owner_ops",
]);
export type TrustDomain = z.infer<typeof trustDomain>;
const project = z.strictObject({
  project_id: z.string().regex(/^[\w-]{1,100}$/),
  canonical_root: z.string().min(1).max(4096),
  approval_id: z.string().min(1).max(100),
});
export const oracleIdentitySchema = z.strictObject({
  user: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  database: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  service: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[^\x00-\x1f\x7f]+$/),
});
export const oracleConnectionScope = z.strictObject({
  profile_digest: z.string().regex(/^[a-f0-9]{64}$/),
  connection_name: z.string().min(1).max(100),
  identity: oracleIdentitySchema.nullable(),
});
export const fullTrustScope = z.strictObject({
  global: z.boolean().optional(),
  projects: z.array(project).max(100),
  postman_accounts: z.array(z.string().regex(/^\d+$/)).max(20).default([]),
  adapters: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[\w.-]{1,100}$/),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(32)
    .default([]),
  oracle_connections: z.array(oracleConnectionScope).max(10).default([]),
  terminal: z
    .enum(["registered_commands", "native_commands"])
    .default("registered_commands"),
  browser_origins: z
    .union([z.literal("*"), z.array(z.string().url()).max(100)])
    .default("*"),
  desktop_apps: z
    .union([z.literal("*"), z.array(z.string().min(1).max(150)).max(100)])
    .default("*"),
}).refine(s=>s.global===true?s.terminal==="native_commands"&&s.browser_origins==="*"&&s.desktop_apps==="*":s.projects.length>0);
export type FullTrustScope = z.infer<typeof fullTrustScope>;
export type FullTrustScopeInput = z.input<typeof fullTrustScope>;
export type WorkspacePermission = {
  project_id: string;
  canonical_root: string;
  approval_id: string;
  access_mode: "read_only" | "read_write";
  trusted_mode?: boolean;
  full_only?: boolean;
};
export type TrustRequest = {
  project: WorkspacePermission;
  domain: TrustDomain;
  operation: string;
  effect: "observe" | "write";
  account_id?: string;
  adapter?: { id: string; digest: string };
  oracle?: { profile_digest: string; requires_database: boolean };
};
