# ELP Private Projection — Owner Provisioning Contract V1

Status: candidate contract; not an activation receipt. B1.2 remains blocked until the owner-provisioned identity actually exchanges and renews credentials, and the live runtime passes the gates below.

## Scope and responsibility

Target: ELP private content projection only. Project english-learning-player-auth; bucket english-learning-player-auth.firebasestorage.app; service account elp-content-projection@english-learning-player-auth.iam.gserviceaccount.com. WIF pool elp-vps-projection, provider vps-local-oidc, exact subject elp-private-projection-b1. Shared/platform grants are not included.

| Actor | Responsibility | Prohibited |
| --- | --- | --- |
| VPS Owner | Native interactive authorization, provider-approved credential bootstrap, rotation/revocation and root-owned configuration | Exporting secrets to chat, Git, CI logs or workers |
| CodePilot operator | Read-only inventory, candidate preparation, metadata evidence validation, authorized deployment/readback | Treating Full Trust or a successful SSH probe as credential authorization |
| CI deployment identity | Existing forced-command immutable digest deployment | Arbitrary shell, credential bootstrap, broader sudo, IAM changes |
| Coordinator | Existing lease authority, projection hook and scoped runtime | Receiving legacy Publisher credentials, granting itself IAM permissions |
| Publisher/Worker | Existing legacy publication and readback contract | Receiving projection identity, modifying owner configuration |

## Reuse existing CodePilot contracts

- VPS connection: src/vps/tools.ts and src/vps/ssh.ts; strict known-host verification and existing authorized SSH identity. SCP only transports non-sensitive candidate artifacts and metadata. Check archive SHA-256 before extraction. Never send credentials through MCP stdin, args, output, SCP through an agent session, or CI artifacts.
- Owner interaction: scripts/muse-owner-provision.sh is a precedent for native owner authorization and isolation. It is Muse-specific and must not be executed for ELP. Owner authorizes the ELP target and approved provider-native provisioning process in an interactive VPS terminal. The existing MCP security denial is not an instruction to change transport or retry via another execution path.
- Owner-local Activation delivery: `scripts/install-projection-owner-activation.sh` is separate from the CI forced-command installer. Prepare its source scripts directory from one independently reviewed, SHA-256-verified archive of a single main commit, then run it as root with that directory, the versioned `/usr/local/libexec/codepilot-r2-*` destination, and the full source commit SHA. It installs the eight-file `projection-owner-activation.files` set together, records per-file hashes and the source commit, and checks Python imports before replacing the release marker. The Activation entrypoint rejects missing, altered or mixed-version modules. This installs the owner tool only; it does not activate Projection, take Maintenance, provision credentials or change IAM.
- CI: scripts/install-coordinator-ci-deployment-identity.sh and docs/COORDINATOR_CICD.md. Preserve codepilot-deploy forced-command restrictions, existing GitHub Environment and required approval; do not change deploy identity permissions. Deploy only reviewed main builds and immutable digests with verified revision/fingerprint.
- Docker: existing Coordinator runtime deployment entrypoint scripts/deploy-coordinator-production.mjs, scripts/deploy-coordinator-production.sh and scripts/coordinator-deployment-v2.py. Candidate must contain the approved ELP runtime bundle, pinned dependency lock, source revisions and bundle hash. The previous locally overlaid verification image is not by itself a CI-approved production image. Integrate the bundle into the tracked reproducible image and fingerprint before production deployment. Do not replace existing data volumes or Publisher service.
- Maintenance/rollback: existing GLOBAL maintenance ownership, Safe Drain, verified backup, lock, previous immutable image and exact configuration rollback; use only the existing deployment supervisor. Do not manually unlock or bypass drain. Roll back if health, readiness, identity readiness or runtime mode differs; release only the owned maintenance session after successful verification of either target or rollback.
- Readback: vps_coordinator_status, existing health/readiness, deployed digest/revision/fingerprint, exact projection mode, unchanged volumes and Publisher, and admission OPEN. Generic health alone does not prove projection activation.

## Ordered gates

1. PLAN: bind Coordinator commit, ELP commit, immutable candidate image digest, bundle SHA-256 and exact target.
2. OWNER: provision independent WIF identity using an owner-approved supported mechanism. Keep Google user-managed service-account keys at zero. A root-controlled signing identity, if used, needs an explicit rotation/revocation and recovery policy. Ensure a dedicated read-only runtime mount, deny other services access, and verify refresh-service readiness. Do not assume the current root-owned issuer file is proof of completed bootstrap. No automatic fallback to legacy Publisher or ambient ADC.
3. PREFLIGHT: verify actual token exchange under runtime identity, successful renewal (not cached token reuse), allowed Firestore read/transaction and permitted Storage read/create, and negative tests for foreign prefixes and overwrite/delete. Use an isolated reserved canary namespace with no real material mutation; owner-approved cleanup as needed. Do not test destructive rights on real objects. Firestore IAM roles are database-level, not collection-level; record this residual privilege and enforce application ownership checks. Storage project-level IAM Conditions are configured but their actual effectiveness must be measured. Do not flip Bucket UBLA without separate compatibility approval. Require recent proof (15 minutes for the activation decision), exact plan binding and evidence timestamps.
4. DEPLOY: use CI fixed deployment identity and existing supervisor, with owner-provisioned runtime configuration validated independently. Do not execute until the above gates are independently verified. Preserve existing volumes, Publisher and rollback image.
5. READBACK: verify enabled mode, actual running digest and healthy readiness, confirm owned drain/backup and released maintenance. Read back independent provider identity evidence as well; a JSON receipt does not prove a native operation happened.
6. CANARY: after activation evidence is complete, separately authorize one real private material through Publisher, projection, search and audio. B2 remains required; do not classify B1.2 as a full Release B rollout.

## Metadata contract

scripts/elp-owner-provisioning-contract.mjs is a pure metadata validator. It is deliberately not a deployment command, IAM writer, credential bootstrapper, signature verifier or approval mechanism. It accepts only non-sensitive fields. All receipts must be generated from trusted observations, not hand-authored PASS flags. The caller must authenticate their provenance and independently verify actual runtime status; schema validation alone is never permission to deploy. No fabricated Owner receipt is acceptable. The CLI does not read or print credential material.

Owner-local Activation bundle installation (run the verified source archive on the VPS; replace `<commit>` with its full 40-character SHA):
```sh
sudo bash scripts/install-projection-owner-activation.sh \
  /path/to/verified-release/0.1.0/CodePilot_MCP_Mac_Setup/scripts \
  /usr/local/libexec/codepilot-r2-3d6484d \
  <commit>
```

Do not install only the missing `publisher-first-activation.py` into an older bundle. The archive digest and recorded source commit must refer to the same reviewed main release. The installer does not use or broaden the CI deployment identity.

Run the metadata contract from CodePilot setup root:
```sh
node --test scripts/elp-owner-provisioning-contract.test.mjs
node scripts/elp-owner-provisioning-contract.mjs PLAN.json EVIDENCE.json
```

Plan fields: schemaVersion=1, coordinatorCommit, elpCommit, imageDigest, bundleSha256, target (project, bucket, serviceAccount, pool, provider, subject).
Evidence fields: owner, preflight, readback; null for not completed. Each non-null receipt repeats the exact plan fields plus checkedAt (UTC ISO timestamp) and its stage-specific fields as defined in the validator/test. The validator rejects unknown fields, wrong targets, stale preflight, unsafe rollback and absent success conditions. A complete result is ACTIVATION_EVIDENCE_COMPLETE, canaryRequired=true, not production authorization.

## Current checkpoint

Existing WIF provider and exact subject binding have been verified previously. The credential bootstrap operation was denied by the tool safety layer and no renewal process was installed in the last readback. Keep the runtime off until the owner completes the supported provisioning path. This contract does not perform or bypass that step.

## Build integration checkpoint

The tracked runtime/elp-projection directory pins ELP commit a93bb08e2266873dcfab46717dcc78131a9da050 and its ten exact source blobs. Docker build verifies the source manifest before locked npm ci and compiles the CodePilot builder from tracked TypeScript. CI runs the bundle tests and the no-network image smoke checks the actual runtime module and default off readiness. The existing CI deployment command and owner-approved configuration remain separate; this does not install the Owner identity, enable the runtime, or change the deployment supervisor. A new immutable image and independent activation evidence are required.
