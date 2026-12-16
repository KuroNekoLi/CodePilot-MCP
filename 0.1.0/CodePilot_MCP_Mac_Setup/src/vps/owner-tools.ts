import type { McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validateNativeRequest } from "../coordinator/maintenance-native-admin.js";
import { classifyErrorSource } from "../error-attribution.js";
import { centralTrust } from "../trust/manager.js";
import {
  assertRegularIdentityFile,
  ownerConfigDir,
  readOwnerHelperPolicy,
  readPersistedOwnerSshProfile,
  resolveOwnerAuthority,
} from "../trust/owner-authority.js";
import {
  OWNER_HELPER_IDS,
  type OwnerHelperId,
} from "../trust/owner-helpers.js";
import {
  bindOwnerSshProfile,
  ensureOwnerHelper,
  inspectOwnerHelper,
  invokeOwnerHelper,
  setOwnerHelperRevoked,
  verifyOwnerHelper,
} from "../trust/owner-provisioning.js";

function ownerErrorCode(
  error: unknown,
  fallback = "OWNER_AUTHORIZATION_FAILED",
): string {
  const raw = error instanceof Error ? error.message : fallback;
  return /^(OWNER|TRUST|NATIVE_ADMIN|MAINTENANCE|AUTONOMOUS|COORDINATOR|SCHEDULER)_[A-Z0-9_]{1,120}$/.test(
    raw,
  )
    ? raw
    : fallback;
}

function ownerOk(payload: Record<string, unknown>) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload, null, 2) },
    ],
    structuredContent: payload,
  };
}

function ownerFail(error: unknown, fallback = "OWNER_AUTHORIZATION_FAILED") {
  const code = ownerErrorCode(error, fallback);
  const payload = {
    ok: false,
    error: { code, ...classifyErrorSource(code, { domain: "owner_ops" }) },
  };
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload, null, 2) },
    ],
    structuredContent: payload,
    isError: true,
  };
}

function targetHelpers(helper: OwnerHelperId | "all"): OwnerHelperId[] {
  return helper === "all" ? [...OWNER_HELPER_IDS] : [helper];
}

export function registerOwnerTools(server: McpServer): void {
  server.registerTool(
    "owner_authority_status",
    {
      title: "Inspect Unified Single-Owner Authority and VPS Helpers",
      description:
        "Inspect the unified Single-Owner Global Full Trust grant, persisted SSH profile metadata (without exposing secrets), per-helper authorization state for maintenance-v2 and schedule-admin, and optional live VPS helper inspection/verification.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: z.strictObject({
        check_remote: z
          .boolean()
          .default(false)
          .describe(
            "When true, inspect and probe authorized VPS helpers over the existing verified Owner SSH connection.",
          ),
      }),
    },
    async ({ check_remote }) => {
      try {
        const trust = centralTrust.query();
        const globalFullTrust =
          trust.active &&
          trust.mode === "full" &&
          trust.grant?.scope.global === true;

        let configDir: string | null = null;
        let profile: ReturnType<typeof readPersistedOwnerSshProfile> = null;
        let policy: ReturnType<typeof readOwnerHelperPolicy> = {
          schema: 1,
          revoked_helpers: [],
        };
        let configError: string | null = null;
        let identityPresent = false;

        try {
          configDir = ownerConfigDir();
          policy = readOwnerHelperPolicy(configDir);
          profile = readPersistedOwnerSshProfile(configDir);
          if (profile) {
            try {
              assertRegularIdentityFile(profile.ssh_identity);
              identityPresent = true;
            } catch {
              identityPresent = false;
            }
          }
        } catch (error) {
          configError = ownerErrorCode(
            error,
            "OWNER_AUTHORIZATION_CONFIG_INVALID",
          );
        }

        const helpers: Record<string, unknown> = {};
        for (const id of OWNER_HELPER_IDS) {
          const revoked = policy.revoked_helpers.includes(id);
          const locallyAuthorized =
            globalFullTrust &&
            profile !== null &&
            identityPresent &&
            !revoked &&
            configError === null;
          helpers[id] = {
            locally_authorized: locallyAuthorized,
            revoked,
          };
        }

        if (check_remote) {
          const authority = resolveOwnerAuthority();
          for (const id of OWNER_HELPER_IDS) {
            if (authority.revoked_helpers.includes(id)) {
              helpers[id] = {
                ...(helpers[id] as Record<string, unknown>),
                remote_status: "REVOKED",
              };
              continue;
            }
            const inspection = await inspectOwnerHelper(id);
            let verified = false;
            let verifyError: string | null = null;
            let observed: Record<string, unknown> | null = null;
            if (inspection.installed) {
              try {
                const probe = await verifyOwnerHelper(id);
                verified = probe.verified;
                observed = probe.observed;
              } catch (err) {
                verifyError = ownerErrorCode(err, "OWNER_HELPER_UNAVAILABLE");
              }
            }
            helpers[id] = {
              ...(helpers[id] as Record<string, unknown>),
              ...inspection,
              verified,
              ...(observed ? { observed } : {}),
              ...(verifyError ? { verify_error: verifyError } : {}),
            };
          }
        }

        return ownerOk({
          ok: true,
          trust: {
            mode: trust.mode,
            active: trust.active,
            emergency_stopped: trust.emergency_stopped,
            revision: trust.revision,
            global_full_trust: globalFullTrust,
            grant_id: trust.grant?.id ?? null,
          },
          ssh_profile: {
            configured: profile !== null,
            source: profile?.source ?? null,
            ssh_target: profile?.ssh_target ?? null,
            identity_present: identityPresent,
            binding_prefix: profile ? profile.binding.slice(0, 12) : null,
            ...(configError ? { error_code: configError } : {}),
          },
          helpers,
        });
      } catch (error) {
        return ownerFail(error, "OWNER_AUTHORIZATION_FAILED");
      }
    },
  );

  server.registerTool(
    "owner_helper_manage",
    {
      title: "Autonomously Provision, Upgrade, Verify, or Scope Owner Helpers",
      description:
        "Manage allowlisted VPS helpers (maintenance-v2, schedule-admin) and persisted Owner SSH binding strictly within the Single-Owner Global Full Trust authority. Supports autonomous install/upgrade/verify over existing SSH without manual terminal commands, as well as per-helper revocation/restoration.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: z.strictObject({
        action: z.enum([
          "ensure",
          "verify",
          "revoke_helper",
          "restore_helper",
          "bind_ssh_profile",
        ]),
        helper: z
          .enum(["maintenance-v2", "schedule-admin", "all"])
          .default("all"),
        ssh_target: z.string().max(320).optional(),
        ssh_identity: z.string().max(4096).optional(),
      }),
    },
    async ({ action, helper, ssh_target, ssh_identity }) => {
      try {
        if (action === "bind_ssh_profile") {
          if (!ssh_target || !ssh_identity) {
            throw Error("OWNER_SSH_CONFIG_REQUIRED");
          }
          const bound = await bindOwnerSshProfile({ ssh_target, ssh_identity });
          return ownerOk({ ok: true, action, ...bound });
        }

        const ids = targetHelpers(helper);
        if (action === "revoke_helper" || action === "restore_helper") {
          const revoked = action === "revoke_helper";
          const results = ids.map((id) => setOwnerHelperRevoked(id, revoked));
          return ownerOk({ ok: true, action, results });
        }

        const results: Array<Record<string, unknown>> = [];
        for (const id of ids) {
          if (helper === "all") {
            const policy = readOwnerHelperPolicy(ownerConfigDir());
            if (policy.revoked_helpers.includes(id)) {
              results.push({ helper: id, status: "REVOKED" });
              continue;
            }
          }
          if (action === "ensure") {
            results.push(await ensureOwnerHelper(id));
          } else {
            const inspection = await inspectOwnerHelper(id);
            const verification = await verifyOwnerHelper(id);
            results.push({ ...inspection, ...verification });
          }
        }
        return ownerOk({ ok: true, action, results });
      } catch (error) {
        return ownerFail(error, "OWNER_HELPER_UNAVAILABLE");
      }
    },
  );

  server.registerTool(
    "vps_maintenance_admin",
    {
      title: "Operate Coordinator Maintenance V2 via Unified Owner Authority",
      description:
        "Query or mutate Coordinator Maintenance V2 (/api/v2/maintenance/*) using the unified Single-Owner Global Full Trust + persisted SSH authority and the fixed maintenance-v2 VPS helper. Automatically installs/upgrades/verifies the helper if missing or outdated.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: z.strictObject({
        action: z.enum([
          "status",
          "get_session",
          "get_operation",
          "begin_session",
          "heartbeat",
          "transition",
          "takeover",
          "emergency_revoke",
        ]),
        session_id: z.string().uuid().optional(),
        operation_id: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/)
          .optional(),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/)
          .optional(),
        body: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async ({ action, session_id, operation_id, idempotency_key, body }) => {
      try {
        let req: Record<string, unknown>;
        switch (action) {
          case "status":
            req = { method: "GET", path: "/api/v2/maintenance/status" };
            break;
          case "get_session":
            if (!session_id) throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "GET",
              path: `/api/v2/maintenance/sessions/${session_id}`,
            };
            break;
          case "get_operation":
            if (!operation_id) throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "GET",
              path: `/api/v2/maintenance/operations/${operation_id}`,
            };
            break;
          case "begin_session":
            if (!body) throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "POST",
              path: "/api/v2/maintenance/sessions",
              key: idempotency_key ?? randomUUID(),
              body,
            };
            break;
          case "heartbeat":
            if (!session_id || !body)
              throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "POST",
              path: `/api/v2/maintenance/sessions/${session_id}/heartbeat`,
              key: idempotency_key ?? randomUUID(),
              body,
            };
            break;
          case "transition":
            if (!session_id || !body)
              throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "POST",
              path: `/api/v2/maintenance/sessions/${session_id}/transition`,
              key: idempotency_key ?? randomUUID(),
              body,
            };
            break;
          case "takeover":
            if (!session_id || !body)
              throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "POST",
              path: `/api/v2/maintenance/sessions/${session_id}/takeover`,
              key: idempotency_key ?? randomUUID(),
              body,
            };
            break;
          case "emergency_revoke":
            if (!body) throw Error("NATIVE_ADMIN_INVALID_REQUEST");
            req = {
              method: "POST",
              path: "/api/v2/maintenance/emergency/revoke",
              key: idempotency_key ?? randomUUID(),
              body,
            };
            break;
        }
        const validated = validateNativeRequest(req);
        const data = await invokeOwnerHelper<Record<string, unknown>>(
          "maintenance-v2",
          validated,
        );
        return ownerOk({ ok: true, action, data });
      } catch (error) {
        return ownerFail(error, "NATIVE_ADMIN_HELPER_UNAVAILABLE");
      }
    },
  );
}
