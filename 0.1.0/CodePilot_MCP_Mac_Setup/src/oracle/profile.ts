import { createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { oracleRuntimeLayout, resolveOraclePython } from "../../scripts/oracle-runtime.mjs";
import { runOwnedProcess } from "../trust/process.js";
import { currentTrustSignal } from "../trust/manager.js";
export type OracleIdentity = {
  user: string;
  database: string;
  service: string;
};
export type OracleProfile = {
  digest: string;
  connection_name: string;
  catalog_file: string;
  python: string;
  worker: string;
  env: Record<string, string>;
};
export function oracleProfile(): OracleProfile {
  for (const key of [
    "CODEPILOT_ORACLE_PYTHON",
    "CODEPILOT_ORACLE_SQLCL_BIN",
    "CODEPILOT_ORACLE_CATALOG_FILE",
    "CODEPILOT_ORACLE_JAVA_HOME",
  ])
    if (process.env[key] && !isAbsolute(process.env[key]!))
      throw Error("ORACLE_PROFILE_INVALID");
  const dir = fileURLToPath(
    new URL("../../../../tools/oracle-knowledge-mcp/", import.meta.url),
  );
  // Status must remain callable even before setup; an unverified managed directory
  // cannot become an executable candidate merely by containing a Python binary.
  const layout = oracleRuntimeLayout(dir);
  let python: string;
  try {
    python = resolveOraclePython(dir);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "ORACLE_RUNTIME_NOT_INSTALLED") throw error;
    python = layout.legacyPython;
  }
  const worker = resolve(dir, "worker.py");
  const connection_name =
    process.env.CODEPILOT_ORACLE_CONNECTION_NAME ?? "OracleChatGPT";
  if (!/^[\p{L}\p{N}_ .-]{1,100}$/u.test(connection_name))
    throw Error("ORACLE_PROFILE_INVALID");
  const catalog_file = resolve(
    process.env.CODEPILOT_ORACLE_CATALOG_FILE ??
      resolve(
        homedir(),
        "Library/Application Support/OracleKnowledgeMCP/catalog.sqlite3",
      ),
  );
  const sqlcl =
    process.env.CODEPILOT_ORACLE_SQLCL_BIN ??
    (existsSync("/opt/homebrew/bin/sqlcl")
      ? "/opt/homebrew/bin/sqlcl"
      : "sqlcl");
  const env: Record<string, string> = {
    ORACLE_MEMORY_DB: catalog_file,
    ORACLE_SQLCL_CONNECTION_NAME: connection_name,
    SQLCL_BIN: sqlcl,
    ORACLE_MEMORY_ALLOW_LOCAL_REVIEW:
      process.env.CODEPILOT_ORACLE_ALLOW_LOCAL_REVIEW === "true"
        ? "true"
        : "false",
  };
  if (process.env.CODEPILOT_ORACLE_JAVA_HOME)
    env.JAVA_HOME = process.env.CODEPILOT_ORACLE_JAVA_HOME;
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        python: existsSync(python) ? realpathSync(python) : python,
        worker,
        env,
        dependency_lock: readFileSync(
          resolve(dir, "requirements-lock.txt"),
          "utf8",
        ),
        worker_source: readFileSync(worker, "utf8"),
        core_source: readFileSync(
          resolve(dir, "core/oracle_knowledge_mcp/server.py"),
          "utf8",
        ),
      }),
    )
    .digest("hex");
  return { digest, connection_name, catalog_file, python, worker, env };
}
export async function callOracleWorker(
  profile: OracleProfile,
  request: Record<string, unknown>,
  probe = false,
) {
  if (!existsSync(profile.python)) throw Error("ORACLE_RUNTIME_NOT_INSTALLED");
  let r;
  try {
    r = await runOwnedProcess(profile.python, [profile.worker], {
      cwd: resolve(profile.worker, ".."),
      input: JSON.stringify(request),
      env: profile.env,
      timeout: probe ? 18000 : 75000,
      maxBytes: 64 * 1024 * 1024,
      ...(currentTrustSignal() ? { signal: currentTrustSignal()! } : {}),
    });
  } catch (e) {
    if (e instanceof Error && e.message === "TRUST_PROCESS_TIMEOUT")
      throw Error("ORACLE_CONNECTION_TIMEOUT");
    if (e instanceof Error && e.message === "TRUST_PROCESS_OUTPUT_LIMIT")
      throw Error("ORACLE_RESULT_TOO_LARGE");
    throw e;
  }
  if (r.exit_code !== 0) throw Error("ORACLE_BACKEND_FAILED");
  try {
    return JSON.parse(r.stdout) as {
      ok: boolean;
      data?: any;
      error?: { code: string; oracle_codes?: string[] };
    };
  } catch {
    throw Error("ORACLE_RESPONSE_INVALID");
  }
}
export async function discoverOracleProfile() {
  const profile = oracleProfile();
  try {
    const r = await callOracleWorker(profile, { operation: "identity" }, true);
    return {
      profile_digest: profile.digest,
      connection_name: profile.connection_name,
      catalog_file: profile.catalog_file,
      identity: r.ok ? (r.data as OracleIdentity) : null,
      connection_ready: r.ok,
      available: existsSync(profile.python),
      error_code: r.error?.code ?? null,
    };
  } catch (e) {
    return {
      profile_digest: profile.digest,
      connection_name: profile.connection_name,
      catalog_file: profile.catalog_file,
      identity: null,
      connection_ready: false,
      available: existsSync(profile.python),
      error_code:
        e instanceof Error && /^ORACLE_[A-Z_]+$/.test(e.message)
          ? e.message
          : "ORACLE_CONNECTION_UNAVAILABLE",
    };
  }
}
