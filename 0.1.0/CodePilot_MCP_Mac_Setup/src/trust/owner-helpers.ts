import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateNativeRequest } from "../coordinator/maintenance-native-admin.js";
import { validateScheduleAdminRequest } from "../coordinator/schedule-native-admin.js";

export type OwnerHelperId = "maintenance-v2" | "schedule-admin";
export type MaintenanceNativeRequest = ReturnType<typeof validateNativeRequest>;

export type OwnerHelperSpec<TReq = unknown> = {
  id: OwnerHelperId;
  remotePath: string;
  localScriptRelativePath: string;
  containerName: "migration-workflow-coordinator-production";
  containerEntryPath: string;
  validateRequest: (value: unknown) => TReq;
  probeRequest: Record<string, unknown>;
  validateProbeResponse: (value: unknown) => boolean;
};

export const OWNER_HELPER_IDS = ["maintenance-v2", "schedule-admin"] as const;

const DEFAULT_PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAX_HELPER_SCRIPT_BYTES = 16_384;

export const OWNER_HELPER_REGISTRY: Record<OwnerHelperId, OwnerHelperSpec> = {
  "maintenance-v2": {
    id: "maintenance-v2",
    remotePath: "/usr/local/sbin/codepilot-coordinator-maintenance-v2",
    localScriptRelativePath: "scripts/coordinator-maintenance-v2-admin.sh",
    containerName: "migration-workflow-coordinator-production",
    containerEntryPath: "/app/dist/coordinator/maintenance-native-admin.js",
    validateRequest: validateNativeRequest,
    probeRequest: { method: "GET", path: "/api/v2/maintenance/status" },
    validateProbeResponse: (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const v = value as { maintenance_protocol?: unknown; global?: unknown };
      return (
        v.maintenance_protocol === 2 &&
        Boolean(v.global && typeof v.global === "object" && !Array.isArray(v.global))
      );
    },
  },
  "schedule-admin": {
    id: "schedule-admin",
    remotePath: "/usr/local/sbin/codepilot-coordinator-schedule-admin",
    localScriptRelativePath: "scripts/coordinator-schedule-admin.sh",
    containerName: "migration-workflow-coordinator-production",
    containerEntryPath: "/app/dist/coordinator/schedule-native-admin.js",
    validateRequest: validateScheduleAdminRequest,
    probeRequest: { method: "GET", path: "/api/v1/admin/schedules" },
    validateProbeResponse: (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const v = value as {
        schedules?: unknown;
        timers?: unknown;
        recent_runs?: unknown;
      };
      return (
        Array.isArray(v.schedules) &&
        Array.isArray(v.timers) &&
        Array.isArray(v.recent_runs)
      );
    },
  },
};

export function getOwnerHelperSpec(id: string): OwnerHelperSpec {
  if (id === "maintenance-v2" || id === "schedule-admin") {
    return OWNER_HELPER_REGISTRY[id];
  }
  throw Error("OWNER_HELPER_UNKNOWN");
}

export function listOwnerHelperSpecs(): OwnerHelperSpec[] {
  return OWNER_HELPER_IDS.map((id) => OWNER_HELPER_REGISTRY[id]);
}

export function assertAllowedRemoteHelperPath(remotePath: string): void {
  const allowed = OWNER_HELPER_IDS.some(
    (id) => OWNER_HELPER_REGISTRY[id].remotePath === remotePath,
  );
  if (!allowed) throw Error("OWNER_OPERATION_OUT_OF_SCOPE");
}

/**
 * Load a canonical LF-normalized helper shell script from the local CodePilot
 * package and return its exact bytes alongside the SHA-256 hex digest.
 */
export function loadCanonicalHelperScript(
  spec: OwnerHelperSpec,
  packageRoot = DEFAULT_PACKAGE_ROOT,
): { content: string; sha256: string } {
  const scriptPath = resolve(packageRoot, spec.localScriptRelativePath);
  let st;
  try {
    st = lstatSync(scriptPath);
  } catch {
    throw Error("OWNER_HELPER_SOURCE_MISSING");
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw Error("OWNER_HELPER_SOURCE_MISSING");
  }
  const raw = readFileSync(scriptPath, "utf8");
  const normalized = raw.replace(/\r\n/g, "\n");
  const content = normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  if (
    !content.startsWith("#!/usr/bin/env bash\n") ||
    Buffer.byteLength(content, "utf8") > MAX_HELPER_SCRIPT_BYTES
  ) {
    throw Error("OWNER_HELPER_SOURCE_MISSING");
  }
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
  return { content, sha256 };
}
