# CI/CD V4 — intelligent impact routing and independent release

The V4 planner uses immutable Git diffs and advisory CI-Scope / CI-Level trailers. Unknown paths, changed service inputs, explicit full/integration/release trailers, manual and weekly runs retain conservative verification. No LLM call or user-provided tag is required. CodePilot adds trailers for its own repository to staged commits when absent. Other repositories are unchanged.

The delegated Publisher job reuses seven identical Coordinator test invocations and fixtures. Its standalone run retains them. Memory History retains its named workflow, with macOS/Linux duplicate tests removed from overlapping automatic Memory V3 runs; Windows 2022 and manual coverage remain.

## Independent release

A main push can use the independent lane only when:
- all changed paths are explicitly reviewed (README, selected GitNexus paths, seven existing Agent Intelligence source/test files), and both service build fingerprints match a trusted ancestor;
- both Coordinator and Publisher source suites actually ran successfully on that ancestor within 72 hours (no chained reuse);
- the current Mac and Windows Runtime verification gate passes;
- the existing production environment authorizes a fixed, read-only SSH command that verifies live immutable image identities, fingerprints, Compose configuration, readiness, Maintenance V2 admission and recovery state;
- the existing auto-update and cutover flags and the new CODEPILOT_RUNTIME_INDEPENDENT_RELEASE_ENABLED repository variable are true.

On success, no Coordinator/Publisher image publication or host deployment is requested; the existing runtime-approved-v2 ref advances without force, only for the current main and a fresh (120 seconds) readback. With the new variable absent or false, the legacy deployment path remains available. A failed attempted readback blocks release, rather than silently granting approval. Unknown changes retain full verification.

## Owner provisioning (one-time)

For an existing authorized CI identity, use the owner-native install-runtime-service-readback.sh upgrade from the reviewed release. It verifies the existing dispatcher version, retains the authorized keys and existing sudoers policy, installs a fixed read-only helper and a dedicated command rule, and does not change containers or credentials. Fresh installs include the helper through the existing install-coordinator-ci-deployment-identity.sh. Do not enable the new repository variable before the live owner-provisioned command has been verified. A host mismatch or unavailable authorization must not be worked around.

## Acceptance

Run the V4 planner, service evidence, workflow contract, native runtime, readback receipt, Python and SSH boundary suites. Replay an actual narrow main push and confirm runtime approval advances while Coordinator/Publisher release/deployment jobs are skipped and no containers change. Record GitHub Actions wall time and runner minutes separately. A normal full release and a failed readback must preserve the existing gates. Do not claim production cutover based on local tests alone.
