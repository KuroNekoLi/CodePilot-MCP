import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function runOwnerHelperBootstrap({ verifyOnly = false } = {}) {
  const { OWNER_HELPER_IDS } = await import("../dist/trust/owner-helpers.js");
  const {
    isUnifiedOwnerAuthorized,
    ownerConfigDir,
    readOwnerHelperPolicy,
  } = await import("../dist/trust/owner-authority.js");
  const { ensureOwnerHelper, verifyOwnerHelper } = await import(
    "../dist/trust/owner-provisioning.js"
  );

  const authorizedIds = OWNER_HELPER_IDS.filter((id) =>
    isUnifiedOwnerAuthorized(id),
  );
  if (authorizedIds.length === 0) {
    return {
      status: "SKIPPED",
      reason: "OWNER_AUTHORITY_INACTIVE",
      helpers: [],
    };
  }

  const policy = readOwnerHelperPolicy(ownerConfigDir());
  const results = [];
  for (const id of OWNER_HELPER_IDS) {
    if (policy.revoked_helpers.includes(id)) {
      results.push({ helper: id, status: "REVOKED" });
      continue;
    }
    if (verifyOnly) {
      results.push(await verifyOwnerHelper(id));
    } else {
      results.push(await ensureOwnerHelper(id));
    }
  }
  return {
    status: "READY",
    mode: verifyOnly ? "verify" : "ensure",
    helpers: results,
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--verify-only")) {
    console.error("OWNER_HELPER_BOOTSTRAP_ARGUMENTS_INVALID");
    process.exitCode = 2;
  } else {
    runOwnerHelperBootstrap({ verifyOnly: args[0] === "--verify-only" })
      .then((summary) => {
        console.log(JSON.stringify(summary));
      })
      .catch((error) => {
        const code =
          error instanceof Error &&
          /^(OWNER|TRUST|NATIVE_ADMIN|AUTONOMOUS|COORDINATOR|SCHEDULER|MAINTENANCE)_[A-Z0-9_]{1,100}$/.test(
            error.message,
          )
            ? error.message
            : "OWNER_HELPER_BOOTSTRAP_FAILED";
        console.error(code);
        process.exitCode = 1;
      });
  }
}
