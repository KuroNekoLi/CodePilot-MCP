import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CentralTrustManager, centralTrust } from "./manager.js";
import {
  OWNER_HELPER_IDS,
  getOwnerHelperSpec,
  type OwnerHelperId,
} from "./owner-helpers.js";
import { appendTrustAudit } from "./store.js";

export const OWNER_SSH_TARGET_PATTERN =
  /^[a-z_][a-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/;

export type OwnerSshProfile = {
  ssh_target: string;
  ssh_identity: string;
  binding: string;
  source: "owner-authorization" | "automatic-runtime-update";
};

export type OwnerHelperPolicy = {
  schema: 1;
  ssh_target?: string;
  ssh_identity?: string;
  revoked_helpers: OwnerHelperId[];
  updated_at?: string;
};

export type ResolvedOwnerAuthority = {
  trust_revision: number;
  grant_id: string;
  ssh_target: string;
  ssh_identity: string;
  binding: string;
  source: "owner-authorization" | "automatic-runtime-update";
  config_dir: string;
  revoked_helpers: OwnerHelperId[];
};

export type ResolveOwnerAuthorityOptions = {
  helperId?: OwnerHelperId;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  configDir?: string;
  trustManager?: CentralTrustManager;
  requireIdentityFile?: boolean;
};

export function ownerConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return join(
      env.APPDATA || join(homedir(), "AppData", "Roaming"),
      "CodePilotMCP",
    );
  }
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "CodePilotMCP");
  }
  throw Error("OWNER_PLATFORM_UNSUPPORTED");
}

function readPrivateJsonFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): unknown | null {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw Error("OWNER_SSH_CONFIG_NOT_PRIVATE");
  }
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    (platform !== "win32" &&
      ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))
  ) {
    throw Error("OWNER_SSH_CONFIG_NOT_PRIVATE");
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
}

export function validateSshTargetAndIdentity(
  sshTarget: unknown,
  sshIdentity: unknown,
): { ssh_target: string; ssh_identity: string; binding: string } {
  if (
    typeof sshTarget !== "string" ||
    !OWNER_SSH_TARGET_PATTERN.test(sshTarget) ||
    typeof sshIdentity !== "string" ||
    !isAbsolute(sshIdentity) ||
    /[\r\n\0]/.test(sshIdentity)
  ) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  const binding = createHash("sha256")
    .update(JSON.stringify([sshTarget, sshIdentity]))
    .digest("hex");
  return { ssh_target: sshTarget, ssh_identity: sshIdentity, binding };
}

function parseAutoRuntimeUpdateSsh(raw: unknown): {
  ssh_target: string;
  ssh_identity: string;
  binding: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  const c = raw as Record<string, unknown>;
  if (
    Object.keys(c).some(
      (k) => !["schema", "enabled", "ssh_target", "ssh_identity"].includes(k),
    ) ||
    c.schema !== 1 ||
    c.enabled !== true
  ) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  return validateSshTargetAndIdentity(c.ssh_target, c.ssh_identity);
}

function parseOwnerAuthorizationFile(raw: unknown): OwnerHelperPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  const c = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    "schema",
    "ssh_target",
    "ssh_identity",
    "revoked_helpers",
    "updated_at",
  ]);
  if (Object.keys(c).some((k) => !allowedKeys.has(k)) || c.schema !== 1) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  const hasTarget = c.ssh_target !== undefined;
  const hasIdentity = c.ssh_identity !== undefined;
  if (hasTarget !== hasIdentity) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  if (hasTarget && hasIdentity) {
    validateSshTargetAndIdentity(c.ssh_target, c.ssh_identity);
  }
  let revoked: OwnerHelperId[] = [];
  if (c.revoked_helpers !== undefined) {
    if (!Array.isArray(c.revoked_helpers)) {
      throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
    }
    const seen = new Set<OwnerHelperId>();
    for (const item of c.revoked_helpers) {
      if (
        typeof item !== "string" ||
        !(OWNER_HELPER_IDS as readonly string[]).includes(item)
      ) {
        throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
      }
      seen.add(item as OwnerHelperId);
    }
    revoked = [...seen];
  }
  if (c.updated_at !== undefined && typeof c.updated_at !== "string") {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  return {
    schema: 1,
    ...(hasTarget
      ? {
          ssh_target: c.ssh_target as string,
          ssh_identity: c.ssh_identity as string,
        }
      : {}),
    revoked_helpers: revoked,
    ...(c.updated_at !== undefined ? { updated_at: c.updated_at } : {}),
  };
}

export function readOwnerHelperPolicy(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
): OwnerHelperPolicy {
  const raw = readPrivateJsonFile(
    join(configDir, "owner-authorization.json"),
    platform,
  );
  if (raw === null) {
    return { schema: 1, revoked_helpers: [] };
  }
  return parseOwnerAuthorizationFile(raw);
}

export function writeOwnerHelperPolicy(
  configDir: string,
  updater: (current: OwnerHelperPolicy) => OwnerHelperPolicy,
  platform: NodeJS.Platform = process.platform,
): OwnerHelperPolicy {
  const current = readOwnerHelperPolicy(configDir, platform);
  const next = parseOwnerAuthorizationFile({
    ...updater(current),
    schema: 1,
    updated_at: new Date().toISOString(),
  });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const targetPath = join(configDir, "owner-authorization.json");
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(tmpPath, targetPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
  return next;
}

export function readPersistedOwnerSshProfile(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
): OwnerSshProfile | null {
  const policy = readOwnerHelperPolicy(configDir, platform);
  if (policy.ssh_target && policy.ssh_identity) {
    const validated = validateSshTargetAndIdentity(
      policy.ssh_target,
      policy.ssh_identity,
    );
    return { ...validated, source: "owner-authorization" };
  }
  const rawAuto = readPrivateJsonFile(
    join(configDir, "automatic-runtime-update.json"),
    platform,
  );
  if (rawAuto === null) return null;
  const validated = parseAutoRuntimeUpdateSsh(rawAuto);
  return { ...validated, source: "automatic-runtime-update" };
}

export function assertRegularIdentityFile(identityPath: string): void {
  let st;
  try {
    st = lstatSync(identityPath);
  } catch {
    throw Error("OWNER_SSH_IDENTITY_MISSING");
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw Error("OWNER_SSH_IDENTITY_MISSING");
  }
}

export function resolveOwnerAuthority(
  options: ResolveOwnerAuthorityOptions = {},
): ResolvedOwnerAuthority {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") {
    throw Error("OWNER_PLATFORM_UNSUPPORTED");
  }
  const manager = options.trustManager ?? centralTrust;
  const trust = manager.requireGlobalFullTrust();
  const dir = options.configDir ?? ownerConfigDir(options.env, platform);
  const profile = readPersistedOwnerSshProfile(dir, platform);
  if (!profile) {
    throw Error("OWNER_SSH_CONFIG_REQUIRED");
  }
  if (options.requireIdentityFile !== false) {
    assertRegularIdentityFile(profile.ssh_identity);
  }
  const policy = readOwnerHelperPolicy(dir, platform);
  if (options.helperId) {
    getOwnerHelperSpec(options.helperId);
    if (policy.revoked_helpers.includes(options.helperId)) {
      throw Error("OWNER_HELPER_REVOKED");
    }
  }
  return {
    trust_revision: trust.revision,
    grant_id: trust.grant_id,
    ssh_target: profile.ssh_target,
    ssh_identity: profile.ssh_identity,
    binding: profile.binding,
    source: profile.source,
    config_dir: dir,
    revoked_helpers: policy.revoked_helpers,
  };
}

/**
 * Non-throwing authorization predicate used by MCP tools that support a legacy
 * or synthetic fallback (such as autonomous_schedule_* in Restricted mode).
 * Checks Global Full Trust first so restricted/synthetic test environments
 * never read host-user configuration files unless Global Full Trust is active.
 */
export function isUnifiedOwnerAuthorized(
  helperId: OwnerHelperId,
  options: ResolveOwnerAuthorityOptions = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") return false;
  const manager = options.trustManager ?? centralTrust;
  let trustState;
  try {
    trustState = manager.query();
  } catch {
    return false;
  }
  if (
    !trustState.active ||
    trustState.mode !== "full" ||
    trustState.grant?.scope.global !== true
  ) {
    return false;
  }
  try {
    resolveOwnerAuthority({
      ...options,
      helperId,
      platform,
      trustManager: manager,
    });
    return true;
  } catch {
    return false;
  }
}

export function parseSshTarget(sshTarget: string): {
  user: string;
  host: string;
} {
  if (!OWNER_SSH_TARGET_PATTERN.test(sshTarget)) {
    throw Error("OWNER_AUTHORIZATION_CONFIG_INVALID");
  }
  const at = sshTarget.indexOf("@");
  return {
    user: sshTarget.slice(0, at),
    host: sshTarget.slice(at + 1),
  };
}

export function ownerSshBinary(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") return "/usr/bin/ssh";
  if (platform === "win32") return "ssh";
  throw Error("OWNER_PLATFORM_UNSUPPORTED");
}

export function buildOwnerSshArgs(
  authority: { ssh_target: string; ssh_identity: string },
  platform: NodeJS.Platform = process.platform,
): string[] {
  return [
    "-T",
    ...(platform === "darwin" ? ["-o", "UseKeychain=yes"] : []),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "IdentitiesOnly=yes",
    "-i",
    authority.ssh_identity,
    "--",
    authority.ssh_target,
  ];
}

export function auditOwnerOperation(input: {
  operation: string;
  decision: "allow" | "deny" | "error";
  revision: number;
  detail?: Record<string, unknown>;
}): void {
  try {
    appendTrustAudit({
      event: "owner_operation",
      domain: "owner_ops",
      operation: input.operation,
      decision: input.decision,
      revision: input.revision,
      ...(input.detail ? { detail: input.detail } : {}),
    });
  } catch {
    // Audit logging is best-effort for diagnostic calls when trust DB is unavailable.
  }
}
