import { spawnSync } from "node:child_process";
import {
  assertRegularIdentityFile,
  auditOwnerOperation,
  buildOwnerSshArgs,
  ownerConfigDir,
  ownerSshBinary,
  resolveOwnerAuthority,
  validateSshTargetAndIdentity,
  writeOwnerHelperPolicy,
  type ResolveOwnerAuthorityOptions,
  type ResolvedOwnerAuthority,
} from "./owner-authority.js";
import {
  assertAllowedRemoteHelperPath,
  getOwnerHelperSpec,
  loadCanonicalHelperScript,
  type OwnerHelperId,
  type OwnerHelperSpec,
} from "./owner-helpers.js";
import { CentralTrustManager, centralTrust } from "./manager.js";

export type SshSpawnFn = typeof spawnSync;

export type OwnerProvisioningOptions = ResolveOwnerAuthorityOptions & {
  spawn?: SshSpawnFn;
  packageRoot?: string;
  autoProvision?: boolean;
};

export type HelperInspectionResult = {
  helper: OwnerHelperId;
  remote_path: string;
  expected_sha256: string;
  installed: boolean;
  up_to_date: boolean;
  container_ready: boolean;
  remote_sha256: string | null;
  owner_mode: string | null;
};

export type HelperEnsureResult = {
  helper: OwnerHelperId;
  status: "READY";
  action: "already_current" | "installed" | "upgraded";
  sha256: string;
  verified: true;
};

export type HelperVerifyResult = {
  helper: OwnerHelperId;
  verified: true;
  observed: Record<string, unknown>;
};

const BUSINESS_ERROR_PATTERN =
  /^(AUTONOMOUS|COORDINATOR|SCHEDULER|MAINTENANCE|NATIVE_ADMIN)_[A-Z0-9_]{1,100}$/;

const REMOTE_INSPECT_SCRIPT = [
  "set -Eeuo pipefail",
  'target="$1"',
  'container="$2"',
  'entry="$3"',
  'case "$target" in',
  "  /usr/local/sbin/codepilot-coordinator-maintenance-v2|/usr/local/sbin/codepilot-coordinator-schedule-admin) ;;",
  "  *) exit 42 ;;",
  "esac",
  "installed=0",
  "regular=0",
  'owner_mode=""',
  'remote_sha=""',
  'if [[ -e "$target" ]]; then',
  "  installed=1",
  '  if [[ -f "$target" && ! -L "$target" ]]; then',
  "    regular=1",
  '    owner_mode=$(stat -c "%U:%G:%a" "$target" 2>/dev/null || true)',
  '    remote_sha=$(sha256sum "$target" 2>/dev/null | cut -d" " -f1 || true)',
  "  fi",
  "fi",
  "container_ready=0",
  'if docker exec "$container" test -f "$entry" >/dev/null 2>&1; then',
  "  container_ready=1",
  "fi",
  'printf "installed=%s\\nregular=%s\\nowner_mode=%s\\nsha256=%s\\ncontainer_ready=%s\\n" "$installed" "$regular" "$owner_mode" "$remote_sha" "$container_ready"',
].join("\n");

const REMOTE_INSTALL_COMMAND =
  'set -Eeuo pipefail; umask 077; expected="$1"; target="$2"; container="$3"; entry="$4"; case "$target" in /usr/local/sbin/codepilot-coordinator-maintenance-v2|/usr/local/sbin/codepilot-coordinator-schedule-admin) ;; *) exit 42 ;; esac; docker exec "$container" test -f "$entry"; tmp=""; cleanup() { [[ -z "$tmp" ]] || rm -f -- "$tmp"; }; trap cleanup EXIT; tmp=$(mktemp /usr/local/sbin/.codepilot-helper.XXXXXX); cat > "$tmp"; [[ "$(sha256sum "$tmp" | cut -d" " -f1)" == "$expected" ]]; bash -n "$tmp"; install -o root -g root -m 0755 "$tmp" "$target"; [[ "$(stat -c "%U:%G:%a" "$target")" == "root:root:755" && "$(sha256sum "$target" | cut -d" " -f1)" == "$expected" ]]';

const ensureInFlight = new Map<string, Promise<HelperEnsureResult>>();

function classifySshStderr(stderr: string): string | null {
  if (
    /REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|Host key verification failed/i.test(
      stderr,
    )
  ) {
    return "OWNER_SSH_HOST_UNVERIFIED";
  }
  if (/Permission denied/i.test(stderr)) {
    return "OWNER_SSH_PERMISSION_DENIED";
  }
  if (
    /sudo:.*(?:password is required|not allowed|no tty present|a password is required)/i.test(
      stderr,
    )
  ) {
    return "OWNER_SSH_SUDO_REQUIRED";
  }
  return null;
}

function runRemoteSsh(
  authority: Pick<ResolvedOwnerAuthority, "ssh_target" | "ssh_identity">,
  remoteArgs: string[],
  input: string | undefined,
  options: {
    spawn?: SshSpawnFn;
    platform?: NodeJS.Platform;
    timeout?: number;
  } = {},
) {
  const spawn = options.spawn ?? spawnSync;
  const platform = options.platform ?? process.platform;
  const bin = ownerSshBinary(platform);
  const sshArgs = [...buildOwnerSshArgs(authority, platform), ...remoteArgs];
  return spawn(bin, sshArgs, {
    ...(input !== undefined ? { input } : {}),
    encoding: "utf8",
    timeout: options.timeout ?? 25_000,
    maxBuffer: 512 * 1024,
    windowsHide: true,
  });
}

function parseInspectOutput(stdout: string): {
  installed: boolean;
  regular: boolean;
  owner_mode: string | null;
  remote_sha256: string | null;
  container_ready: boolean;
} {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
    }
  }
  if (!map.has("installed") || !map.has("container_ready")) {
    throw Error("OWNER_HELPER_RESPONSE_INVALID");
  }
  const sha = map.get("sha256") ?? "";
  const ownerMode = map.get("owner_mode") ?? "";
  return {
    installed: map.get("installed") === "1",
    regular: map.get("regular") === "1",
    owner_mode: ownerMode || null,
    remote_sha256: /^[a-f0-9]{64}$/.test(sha) ? sha : null,
    container_ready: map.get("container_ready") === "1",
  };
}

function summarizeProbe(
  spec: OwnerHelperSpec,
  parsed: unknown,
): Record<string, unknown> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  if (spec.id === "maintenance-v2") {
    const global = obj.global as Record<string, unknown> | undefined;
    return {
      maintenance_protocol: obj.maintenance_protocol ?? null,
      global_admission: global?.admission ?? null,
    };
  }
  return {
    schedule_count: Array.isArray(obj.schedules) ? obj.schedules.length : 0,
    autonomous_publish_enabled: obj.autonomous_publish_enabled ?? false,
  };
}

export async function inspectOwnerHelper(
  helperId: OwnerHelperId,
  options: OwnerProvisioningOptions = {},
): Promise<HelperInspectionResult> {
  const authority = resolveOwnerAuthority({ ...options, helperId });
  const spec = getOwnerHelperSpec(helperId);
  assertAllowedRemoteHelperPath(spec.remotePath);
  const { sha256 } = loadCanonicalHelperScript(spec, options.packageRoot);

  const result = runRemoteSsh(
    authority,
    [
      "sudo",
      "-n",
      "/bin/bash",
      "-s",
      "--",
      spec.remotePath,
      spec.containerName,
      spec.containerEntryPath,
    ],
    REMOTE_INSPECT_SCRIPT + "\n",
    options,
  );
  if (result.error || result.status !== 0) {
    const sshErr = classifySshStderr(String(result.stderr ?? ""));
    throw Error(sshErr ?? "OWNER_HELPER_INSPECT_FAILED");
  }
  const parsed = parseInspectOutput(String(result.stdout ?? ""));
  const upToDate =
    parsed.installed &&
    parsed.regular &&
    parsed.owner_mode === "root:root:755" &&
    parsed.remote_sha256 === sha256;
  return {
    helper: helperId,
    remote_path: spec.remotePath,
    expected_sha256: sha256,
    installed: parsed.installed,
    up_to_date: upToDate,
    container_ready: parsed.container_ready,
    remote_sha256: parsed.remote_sha256,
    owner_mode: parsed.owner_mode,
  };
}

export async function verifyOwnerHelper(
  helperId: OwnerHelperId,
  options: OwnerProvisioningOptions = {},
): Promise<HelperVerifyResult> {
  const authority = resolveOwnerAuthority({ ...options, helperId });
  const spec = getOwnerHelperSpec(helperId);
  assertAllowedRemoteHelperPath(spec.remotePath);
  const validatedProbe = spec.validateRequest(spec.probeRequest);

  const result = runRemoteSsh(
    authority,
    ["sudo", "-n", spec.remotePath],
    JSON.stringify(validatedProbe),
    options,
  );
  if (result.error || result.status !== 0) {
    const sshErr = classifySshStderr(String(result.stderr ?? ""));
    const rawStderr = String(result.stderr ?? "").trim();
    const code =
      sshErr ??
      (BUSINESS_ERROR_PATTERN.test(rawStderr)
        ? rawStderr
        : "OWNER_HELPER_UNAVAILABLE");
    auditOwnerOperation({
      operation: `owner_helper_verify:${helperId}`,
      decision: "error",
      revision: authority.trust_revision,
      detail: { helper: helperId, code },
    });
    throw Error(code);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout ?? ""));
  } catch {
    auditOwnerOperation({
      operation: `owner_helper_verify:${helperId}`,
      decision: "error",
      revision: authority.trust_revision,
      detail: { helper: helperId, code: "OWNER_HELPER_RESPONSE_INVALID" },
    });
    throw Error("OWNER_HELPER_RESPONSE_INVALID");
  }
  if (!spec.validateProbeResponse(parsed)) {
    auditOwnerOperation({
      operation: `owner_helper_verify:${helperId}`,
      decision: "error",
      revision: authority.trust_revision,
      detail: { helper: helperId, code: "OWNER_HELPER_RESPONSE_INVALID" },
    });
    throw Error("OWNER_HELPER_RESPONSE_INVALID");
  }
  const observed = summarizeProbe(spec, parsed);
  auditOwnerOperation({
    operation: `owner_helper_verify:${helperId}`,
    decision: "allow",
    revision: authority.trust_revision,
    detail: { helper: helperId, ...observed },
  });
  return {
    helper: helperId,
    verified: true,
    observed,
  };
}

async function ensureOwnerHelperUnlocked(
  helperId: OwnerHelperId,
  options: OwnerProvisioningOptions = {},
): Promise<HelperEnsureResult> {
  const authority = resolveOwnerAuthority({ ...options, helperId });
  const spec = getOwnerHelperSpec(helperId);
  assertAllowedRemoteHelperPath(spec.remotePath);
  const { content, sha256 } = loadCanonicalHelperScript(
    spec,
    options.packageRoot,
  );
  const inspection = await inspectOwnerHelper(helperId, options);
  if (!inspection.container_ready) {
    auditOwnerOperation({
      operation: `owner_helper_ensure:${helperId}`,
      decision: "deny",
      revision: authority.trust_revision,
      detail: {
        helper: helperId,
        code: "OWNER_HELPER_CONTAINER_UPGRADE_REQUIRED",
      },
    });
    throw Error("OWNER_HELPER_CONTAINER_UPGRADE_REQUIRED");
  }
  if (inspection.installed && inspection.up_to_date) {
    await verifyOwnerHelper(helperId, options);
    auditOwnerOperation({
      operation: `owner_helper_ensure:${helperId}`,
      decision: "allow",
      revision: authority.trust_revision,
      detail: {
        helper: helperId,
        action: "already_current",
        sha256_prefix: sha256.slice(0, 12),
      },
    });
    return {
      helper: helperId,
      status: "READY",
      action: "already_current",
      sha256,
      verified: true,
    };
  }

  const installResult = runRemoteSsh(
    authority,
    [
      "sudo",
      "-n",
      "/bin/bash",
      "-c",
      `'${REMOTE_INSTALL_COMMAND}'`,
      "_",
      sha256,
      spec.remotePath,
      spec.containerName,
      spec.containerEntryPath,
    ],
    content,
    { ...options, timeout: 35_000 },
  );
  if (installResult.error || installResult.status !== 0) {
    const sshErr = classifySshStderr(String(installResult.stderr ?? ""));
    const code = sshErr ?? "OWNER_HELPER_INSTALL_FAILED";
    auditOwnerOperation({
      operation: `owner_helper_provision:${helperId}`,
      decision: "error",
      revision: authority.trust_revision,
      detail: { helper: helperId, code },
    });
    throw Error(code);
  }
  try {
    await verifyOwnerHelper(helperId, options);
  } catch (error) {
    const code =
      error instanceof Error && /^OWNER_/.test(error.message)
        ? error.message
        : "OWNER_HELPER_INSTALL_VERIFY_FAILED";
    auditOwnerOperation({
      operation: `owner_helper_provision:${helperId}`,
      decision: "error",
      revision: authority.trust_revision,
      detail: {
        helper: helperId,
        code: "OWNER_HELPER_INSTALL_VERIFY_FAILED",
        cause: code,
      },
    });
    throw Error("OWNER_HELPER_INSTALL_VERIFY_FAILED");
  }

  const action = inspection.installed ? "upgraded" : "installed";
  auditOwnerOperation({
    operation: `owner_helper_provision:${helperId}`,
    decision: "allow",
    revision: authority.trust_revision,
    detail: {
      helper: helperId,
      action,
      sha256_prefix: sha256.slice(0, 12),
    },
  });
  return {
    helper: helperId,
    status: "READY",
    action,
    sha256,
    verified: true,
  };
}

export async function ensureOwnerHelper(
  helperId: OwnerHelperId,
  options: OwnerProvisioningOptions = {},
): Promise<HelperEnsureResult> {
  const authority = resolveOwnerAuthority({ ...options, helperId });
  const key = `${helperId}:${authority.config_dir}:${authority.binding}`;
  const existing = ensureInFlight.get(key);
  if (existing) return existing;
  const task = ensureOwnerHelperUnlocked(helperId, options).finally(() => {
    if (ensureInFlight.get(key) === task) {
      ensureInFlight.delete(key);
    }
  });
  ensureInFlight.set(key, task);
  return task;
}

function isBusinessErrorWithoutRetry(stderr: string): string | null {
  const trimmed = stderr.trim();
  if (!BUSINESS_ERROR_PATTERN.test(trimmed)) return null;
  if (
    trimmed.endsWith("_HELPER_UNAVAILABLE") ||
    trimmed === "NATIVE_ADMIN_FAILED"
  ) {
    return null;
  }
  return trimmed;
}

export async function invokeOwnerHelper<T = unknown>(
  helperId: OwnerHelperId,
  rawRequest: unknown,
  options: OwnerProvisioningOptions = {},
): Promise<T> {
  const authority = resolveOwnerAuthority({ ...options, helperId });
  const spec = getOwnerHelperSpec(helperId);
  assertAllowedRemoteHelperPath(spec.remotePath);
  const validated = spec.validateRequest(rawRequest) as {
    method?: string;
    path?: string;
  };
  const payload = JSON.stringify(validated);

  const executeOnce = () =>
    runRemoteSsh(authority, ["sudo", "-n", spec.remotePath], payload, options);

  let autoProvisioned = false;
  let result = executeOnce();
  if (result.error || result.status !== 0) {
    const stderr = String(result.stderr ?? "");
    const sshErr = classifySshStderr(stderr);
    if (sshErr) {
      auditOwnerOperation({
        operation: `owner_helper_invoke:${helperId}`,
        decision: "error",
        revision: authority.trust_revision,
        detail: {
          helper: helperId,
          method: validated.method,
          path: validated.path,
          code: sshErr,
        },
      });
      throw Error(sshErr);
    }
    const businessCode = isBusinessErrorWithoutRetry(stderr);
    if (businessCode) {
      auditOwnerOperation({
        operation: `owner_helper_invoke:${helperId}`,
        decision: "error",
        revision: authority.trust_revision,
        detail: {
          helper: helperId,
          method: validated.method,
          path: validated.path,
          code: businessCode,
        },
      });
      throw Error(businessCode);
    }
    if (options.autoProvision === false) {
      throw Error("OWNER_HELPER_UNAVAILABLE");
    }
    await ensureOwnerHelper(helperId, options);
    autoProvisioned = true;
    result = executeOnce();
    if (result.error || result.status !== 0) {
      const retryStderr = String(result.stderr ?? "");
      const retrySshErr = classifySshStderr(retryStderr);
      const retryBusiness = isBusinessErrorWithoutRetry(retryStderr);
      const finalCode =
        retrySshErr ?? retryBusiness ?? "OWNER_HELPER_UNAVAILABLE";
      auditOwnerOperation({
        operation: `owner_helper_invoke:${helperId}`,
        decision: "error",
        revision: authority.trust_revision,
        detail: {
          helper: helperId,
          method: validated.method,
          path: validated.path,
          code: finalCode,
          auto_provisioned: autoProvisioned,
        },
      });
      throw Error(finalCode);
    }
  }

  let parsed: T;
  try {
    parsed = JSON.parse(String(result.stdout ?? "")) as T;
  } catch {
    auditOwnerOperation({
      operation: `owner_helper_invoke:${helperId}`,
      decision: "error",
      revision: authority.trust_revision,
      detail: {
        helper: helperId,
        method: validated.method,
        path: validated.path,
        code: "OWNER_HELPER_RESPONSE_INVALID",
      },
    });
    throw Error("OWNER_HELPER_RESPONSE_INVALID");
  }
  auditOwnerOperation({
    operation: `owner_helper_invoke:${helperId}`,
    decision: "allow",
    revision: authority.trust_revision,
    detail: {
      helper: helperId,
      method: validated.method,
      path: validated.path,
      auto_provisioned: autoProvisioned,
    },
  });
  return parsed;
}

export async function bindOwnerSshProfile(
  input: { ssh_target: string; ssh_identity: string },
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    configDir?: string;
    trustManager?: CentralTrustManager;
    spawn?: SshSpawnFn;
  } = {},
) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") {
    throw Error("OWNER_PLATFORM_UNSUPPORTED");
  }
  const manager = options.trustManager ?? centralTrust;
  const trust = manager.requireGlobalFullTrust();
  const validated = validateSshTargetAndIdentity(
    input.ssh_target,
    input.ssh_identity,
  );
  assertRegularIdentityFile(validated.ssh_identity);
  const probe = runRemoteSsh(
    {
      ssh_target: validated.ssh_target,
      ssh_identity: validated.ssh_identity,
    },
    ["true"],
    undefined,
    { ...(options.spawn ? { spawn: options.spawn } : {}), platform },
  );
  if (probe.error || probe.status !== 0) {
    const code =
      classifySshStderr(String(probe.stderr ?? "")) ??
      "OWNER_SSH_CONNECTION_FAILED";
    auditOwnerOperation({
      operation: "owner_ssh_profile_bind",
      decision: "error",
      revision: trust.revision,
      detail: { code },
    });
    throw Error(code);
  }
  const dir = options.configDir ?? ownerConfigDir(options.env, platform);
  const saved = writeOwnerHelperPolicy(
    dir,
    (current) => ({
      ...current,
      ssh_target: validated.ssh_target,
      ssh_identity: validated.ssh_identity,
    }),
    platform,
  );
  auditOwnerOperation({
    operation: "owner_ssh_profile_bind",
    decision: "allow",
    revision: trust.revision,
    detail: {
      ssh_target: validated.ssh_target,
      binding_prefix: validated.binding.slice(0, 12),
    },
  });
  return {
    ssh_target: validated.ssh_target,
    binding_prefix: validated.binding.slice(0, 12),
    revoked_helpers: saved.revoked_helpers,
  };
}

export function setOwnerHelperRevoked(
  helperId: OwnerHelperId,
  revoked: boolean,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    configDir?: string;
    trustManager?: CentralTrustManager;
  } = {},
) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") {
    throw Error("OWNER_PLATFORM_UNSUPPORTED");
  }
  getOwnerHelperSpec(helperId);
  const manager = options.trustManager ?? centralTrust;
  const trust = manager.requireGlobalFullTrust();
  const dir = options.configDir ?? ownerConfigDir(options.env, platform);
  const next = writeOwnerHelperPolicy(
    dir,
    (current) => {
      const set = new Set<OwnerHelperId>(current.revoked_helpers);
      if (revoked) set.add(helperId);
      else set.delete(helperId);
      return {
        ...current,
        revoked_helpers: [...set],
      };
    },
    platform,
  );
  auditOwnerOperation({
    operation: revoked
      ? `owner_helper_revoke:${helperId}`
      : `owner_helper_restore:${helperId}`,
    decision: "allow",
    revision: trust.revision,
    detail: { helper: helperId, revoked },
  });
  return {
    helper: helperId,
    revoked,
    revoked_helpers: next.revoked_helpers,
  };
}
