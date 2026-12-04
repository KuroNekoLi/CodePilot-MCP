import {prepareObservation} from "./observations.js";
import { createHash } from "node:crypto";
import { packOracleResult } from "./results.js";
import { centralTrust } from "../trust/manager.js";
import { getProjectMetadata } from "../workspace/registry.js";
import {
  callOracleWorker,
  oracleProfile,
  type OracleIdentity,
  type OracleProfile,
} from "./profile.js";
export const catalogWrites = new Set([
  "save_query",
  "update_query",
  "deprecate_query",
  "approve_team_query",
]);
export const databaseReads = new Set([
  "run_readonly_query",
  "execute_saved_query",
]);
export class OracleResultError extends Error {
  constructor(
    code: string,
    readonly oracle_codes: string[] = [],
  ) {
    super(code);
  }
}
export function requireOracleSuccess(
  r: Awaited<ReturnType<typeof callOracleWorker>>,
) {
  if (!r.ok)
    throw new OracleResultError(
      r.error?.code ?? "ORACLE_BACKEND_FAILED",
      r.error?.oracle_codes ?? [],
    );
  return r.data;
}
export async function oracleDecision(projectId: string, operation: string) {
  const profile = oracleProfile();
  const decision = centralTrust.decision({
    project: await getProjectMetadata(projectId),
    domain: "oracle",
    operation,
    effect: catalogWrites.has(operation) ? "write" : "observe",
    oracle: {
      profile_digest: profile.digest,
      requires_database: databaseReads.has(operation),
    },
  });
  return { profile, decision };
}
export type OracleApproval = {
  profile_digest: string;
  revision: number;
  identity: OracleIdentity | null;
  saved_fingerprint?: string;
};
export async function prepareOracleApproval(
  projectId: string,
  operation: string,
  args: Record<string, unknown>,
  profile: OracleProfile,
  revision: number,
) {
  const identity = databaseReads.has(operation)
    ? (requireOracleSuccess(
        await callOracleWorker(profile, { operation: "identity" }, true),
      ) as OracleIdentity)
    : null;
  const saved =
    operation === "execute_saved_query"
      ? requireOracleSuccess(
          await callOracleWorker(profile, {
            operation: "resolve_saved_query",
            arguments: { name_or_alias: args.name_or_alias },
          }),
        )
      : null;
  const approval: OracleApproval = {
    profile_digest: profile.digest,
    revision,
    identity,
    ...(saved ? { saved_fingerprint: saved.fingerprint } : {}),
  };
  const key = createHash("sha256")
    .update(JSON.stringify([projectId, operation, args, approval]))
    .digest("hex");
  return {
    approval,
    key,
    message: `Authorize this Oracle ${operation} for ${profile.connection_name}${identity ? ` (${identity.user} @ ${identity.database} / ${identity.service})` : ""}?\n${JSON.stringify(args)}${saved ? `\nSaved version ${saved.version}:\n${saved.sql_template}` : ""}\nSELECT-only validation applies. Catalog changes are local to this OS user.`,
  };
}
export async function runOracleOperation(
  projectId: string,
  operation: string,
  args: Record<string, unknown>,
  approval?: OracleApproval,
  observation?: {baseline_id?:string},
) {
  const { profile, decision } = await oracleDecision(projectId, operation);
  if (
    approval &&
    (approval.profile_digest !== profile.digest ||
      approval.revision !== decision.revision)
  )
    throw Error("TRUST_AUTHORIZATION_CHANGED");
  if (decision.decision !== "allow" && !approval)
    throw Error("ORACLE_APPROVAL_REQUIRED");
  let identity: OracleIdentity | null = null;
  if (databaseReads.has(operation)) {
    if(decision.mode==="full"&&centralTrust.state().grant?.scope.global){
      identity=requireOracleSuccess(await callOracleWorker(profile,{operation:"identity"},true)) as OracleIdentity;
      if(centralTrust.assertRunning().revision!==decision.revision)throw Error("TRUST_AUTHORIZATION_CHANGED");
    }else if (decision.mode === "full")
      identity =
        centralTrust
          .state()
          .grant?.scope.oracle_connections.find(
            (p) => p.profile_digest === profile.digest,
          )?.identity ?? null;
    else identity = approval?.identity ?? null;
    if (!identity) throw Error("TRUST_ORACLE_IDENTITY_UNVERIFIED");
  }
  if(observation&&(operation!=="run_readonly_query"||!identity))throw Error("ORACLE_OBSERVATION_OPERATION_DENIED");
  const completeObservation=observation?await prepareObservation(projectId,args,profile.digest,identity!,decision.revision,observation.baseline_id):null;
  const data = requireOracleSuccess(
    await callOracleWorker(profile, {
      operation,
      arguments: args,
      confirmed: decision.decision === "allow" || Boolean(approval),
      expected_identity: identity,
      ...(approval?.saved_fingerprint
        ? { expected_saved_fingerprint: approval.saved_fingerprint }
        : {}),
    }),
  );
  if (decision.mode === "full" && data && typeof data === "object")
    delete data.save_prompt;
  return {
    data: completeObservation?await completeObservation(data):await packOracleResult(projectId, data, decision.revision),
    approval_mode:
      decision.mode === "full"
        ? "full_trust"
        : approval
          ? "per_operation"
          : "central_read_access",
    ui: { required: false },
  };
}
