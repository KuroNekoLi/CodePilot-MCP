import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createRequire } from "node:module";
import type { PrivateProjection } from "./server.js";
import type { BbcFirebaseTarget } from "../publisher/contract.js";

type RuntimeModule = {
  verifyRuntime: () => { contractVersion: number } | Promise<{ contractVersion: number }>;
  createRuntime: (options: { project: string; bucket: string; ownerId: string; serviceAccountEmail: string; credentialFile: string }) => Promise<PrivateProjection>;
};

/** Owner-provisioned, immutable, read-only mount. No worker request controls
 * the module path, provider project, or credential file. */
export async function loadPrivateProjection(env: NodeJS.ProcessEnv, target?: BbcFirebaseTarget): Promise<{mode:"off"|"verify"|"enabled";projection:PrivateProjection|undefined}> {
  const mode = env.ELP_PRIVATE_PROJECTION_MODE ?? "off";
  if (mode!=="off"&&mode!=="verify"&&mode!=="enabled") throw Error("CONTENT_PROJECTION_MODE_INVALID");
  if (mode === "off") return { mode, projection: undefined };
  const root = env.ELP_PRIVATE_PROJECTION_ROOT ?? "/opt/elp-private-projection";
  if (!isAbsolute(root) || !existsSync(root) || lstatSync(root).isSymbolicLink()) throw Error("CONTENT_PROJECTION_RUNTIME_MISSING");
  const path = join(realpathSync(root), "runtime.cjs");
  if (!existsSync(path) || lstatSync(path).isSymbolicLink()) throw Error("CONTENT_PROJECTION_RUNTIME_MISSING");
  const runtime = createRequire(import.meta.url)(path) as RuntimeModule;
  if ((await runtime.verifyRuntime()).contractVersion !== 1 || typeof runtime.createRuntime !== "function") throw Error("CONTENT_PROJECTION_RUNTIME_CONTRACT");
  if (mode === "verify") return { mode, projection: undefined };
  const credentialFile = env.ELP_PRIVATE_PROJECTION_CREDENTIAL_FILE;
  const serviceAccountEmail = env.ELP_PRIVATE_PROJECTION_SERVICE_ACCOUNT;
  if (!target || !credentialFile || !isAbsolute(credentialFile) || !serviceAccountEmail ||
      !existsSync(credentialFile) || lstatSync(credentialFile).isSymbolicLink()) throw Error("CONTENT_PROJECTION_OWNER_PROVISIONING_REQUIRED");
  if (env.FIRESTORE_EMULATOR_HOST || env.FIREBASE_STORAGE_EMULATOR_HOST || env.FIREBASE_AUTH_EMULATOR_HOST)
    throw Error("CONTENT_PROJECTION_EMULATOR_FORBIDDEN");
  const projection = await runtime.createRuntime({ project: target.project, bucket: target.bucket, ownerId: target.uid, serviceAccountEmail, credentialFile });
  return { mode, projection };
}
