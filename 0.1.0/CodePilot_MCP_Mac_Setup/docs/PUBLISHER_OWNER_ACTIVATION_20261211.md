# P0.5.2 — Publisher Owner Activation (2026-12-11)

Status: release metadata verified; Owner Provisioning and production activation
NOT completed. This document is a handoff, not an installation receipt.

Use the exact reviewed source release 5b1a6614230bc9a24f94f0998576c4e7529ce790
and the adjacent publisher-owner-release-plan-20261211.json. Do not assume
these values remain current if a later Coordinator release takes place.
CI #99 deployed Coordinator and the VPS status helper matched its immutable
digest and fingerprint. Publisher #13 published a candidate but skipped
production deploy. The live category-list probe returned
BBC_COORDINATOR_COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE.

## Owner-only prerequisites

1. Use the existing approved VPS owner administration session and an
   independently reviewed, trusted checkout of the pinned source release.
2. Confirm current Coordinator digest matches the release plan, deployment
   lock is free, GLOBAL and PUBLISHER admission are OPEN, no unresolved
   publication or recovery journal exists, and host resource headroom is
   adequate. Never clear someone else's maintenance session.
3. Use the existing documented deployment identity installer in
   COORDINATOR_CICD.md with the existing dedicated CI public identity.
   Do not grant CI a general shell, Docker access or arbitrary sudo.
4. Prepare the permanent Compose overlay and matching Sync V3 settings
   through the approved owner administration procedure described in
   FIREBASE_PUBLISHER_V6.md. Retain prior configuration and verified
   backups. Use the existing authorized Firebase target and local mounts.
   No credential contents belong in this document, GitHub or chat.
5. Pre-pull both immutable images through the existing authorized registry
   procedure before any maintenance. Do not activate a different digest.

## Existing approved first-activation executor

From the pinned package directory, after the owner prerequisites above,
run the existing preflight:

    sudo python3 -B scripts/publisher-activation-preflight.py

CONFIG_READY is necessary, not sufficient. If it fails, stop; do not
force a cutover. The executor arguments are the six verified immutable
release metadata values in the adjacent plan. The approved owner must
explicitly authorize --apply. The first-activation executor may recreate
Coordinator once, through GLOBAL Safe Drain and incremental backup. It
must not be run through a CI forced command. See FIREBASE_PUBLISHER_V6.md
for the failure and recovery boundary.

## Acceptance

- Record first-activation receipt, Publisher readiness, and existing
  Atomic Category Snapshot read-only verification.
- Verify both admissions reopened and no owned maintenance is left behind.
- Publish one actual Muse-generated, quality-approved material via the
  central publication API, then verify Firebase readback and deduplication.
- Test the subsequent Publisher-only CI deploy and receipt-backed rollback
  while unrelated work is active. Prove unchanged Coordinator container and
  no lost leases, checkpoints or artifacts.

## Outstanding limitation

An attempted combined owner-provisioning implementation was not written:
the native code-writing tool rejected the operation. No credential values
were provided to that tool. Do not treat this handoff as a one-click
installer or claim production acceptance. Owner-local setup still needs
the approved host administration procedure.
