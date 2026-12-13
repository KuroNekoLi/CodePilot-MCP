# Release B R1 — Publisher-first Projection

## Decision
Suspend dedicated Coordinator Firebase identity, WIF/OIDC and Owner Native Installer work. The Firebase Publisher remains the only runtime writing Firebase. Coordinator holds the publication lease, validates live claim and final receipt. Production defaults off.

## Candidate
ELP source commit f12e8a50b73b7dfc88b8a395be681d655983876c; bundle manifest SHA-256 190dc3c632daf93c84ddc0431f190a4e5002dd2b6e3848df6b11a39560519e41. Ten exact committed source files, no credentials. Publisher fingerprint includes bundle and verifier; Coordinator image no longer includes the projection runtime. Existing Publisher identity and SDK configuration are reused in the Publisher only; no new credential generation, IAM changes or credential handoff.

## Contract
Publisher claim protocol 1 is required when Coordinator ELP_PUBLISHER_PROJECTION_REQUIRED=true. Old publishers are denied before claiming jobs. Publisher ELP_PUBLISHER_PROJECTION_MODE=enabled checks matching Coordinator readiness; disabled/default accepts legacy Coordinator with no required projection. The authenticated projection-claim endpoint queries the live SQLite publication, checks owner, scope and expiry; never exposed to Workers. Publisher reads the claim asynchronously through this endpoint. Existing fence expiry, source version guard, create-only artifact storage and private scope stay enforced. Completion requires the exact current publication ID/generation/attempt and projection receipt. Failed projection goes to reconciliation, not completion. Existing legacy Firebase writes can precede projection failure; reconciliation and actual repeat publication need production canary. Do not claim atomic cross-system commit or instant revocation.

## R1 validation
76 Coordinator tests, 24 build-contract tests, 2 actual Firestore+Storage emulator tests, 2 identity/config fixture tests, both service builds and full TypeScript build passed. Packaged runtime import checked using existing local dependencies (not a Linux image or real Firebase identity). No production data or configuration changes.

## R2 gates
Isolate previously paused Owner Installer work before CodePilot commit. Push ELP pinned source first, then CodePilot reviewed candidate. Extend candidate-only Publisher CI trigger if necessary; verify both immutable images and receipts. Verify live Publisher identity matches expected existing bbc-workflow-publisher, exact runtime permission checks, and resource budget. Use existing approved deployment supervisor and scoped drain/rollback for coordinated compatibility rollout. Do not deploy the old Run #117 Coordinator projection image. Confirm matching feature flags and readback before a single real private material canary, including lease loss, reconciliation, no duplicate logical releases, vocabulary/segment/audio checks and memory peak. Existing projection fence is bounded by the issued lease (no long-running fence renewal), so verify timing under real load. ELP Functions/client deployment and historical migration are separate acceptance gates. No new WIF work.

