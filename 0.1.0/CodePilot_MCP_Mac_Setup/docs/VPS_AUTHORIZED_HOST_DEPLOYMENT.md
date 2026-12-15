# VPS Authorized Host Deployment — Unified Deployment Lifecycle

## Scope and authority

This entrypoint unifies requests to the existing production deployment workflows. It does not install a new VPS controller, add SSH or sudo permissions, expose credentials, or change protected environment settings. GitHub and the existing owner-installed VPS helpers retain authority. Only Coordinator and Publisher are supported for host deployment. Shared Memory is supported for immutable image release and workflow status only. Muse VPS gateway, new services, host packages and credential provisioning remain outside this contract until separately authorized and implemented.

## Operator entrypoint

From the repository application directory, with existing authorized GitHub CLI access:

    node scripts/vps-host-deployment.mjs catalog
    node scripts/vps-host-deployment.mjs status coordinator
    node scripts/vps-host-deployment.mjs status publisher
    node scripts/vps-host-deployment.mjs status shared-memory

After explicit authorization for image publication (not VPS deployment):

    node scripts/vps-host-deployment.mjs release shared-memory --latest-main

This passes the exact observed main revision to the existing immutable image release workflow. The workflow independently requires successful push CI for that revision and checks main ancestry. Inspect the release receipt and pinned digest; a successful image release does not authorize or start a VPS service. The ordinary request command continues to reject Shared Memory until a separately owner-authorized deployment identity and initialized state exist.

After explicit authorization to request deployment of the latest main revision:

    node scripts/vps-host-deployment.mjs request coordinator --latest-main
    node scripts/vps-host-deployment.mjs request publisher --latest-main

These commands request existing workflows only. No service is deployed by catalog or status. The request is not a deployment receipt. The branch is resolved by GitHub at dispatch time; the observed SHA is informational, not an atomic revision lock. Existing workflow stale-main checks and environment protection still apply. Never auto-approve an environment review or retry a failed production deployment without reviewing its recovery state.

## Existing service lifecycle

| Service | Workflow | Maintenance | Recovery |
|---|---|---|---|
| Coordinator | coordinator-cicd.yml | GLOBAL | Existing backup, scoped rollback and recovery journal |
| Publisher | publisher-cicd.yml | PUBLISHER | Existing receipt-backed rollback, journal and readback |
| Shared Memory | shared-memory-image-release.yml (image only) | Not applicable | Owner provisioning and native bootstrap required |
| Muse VPS | No production workflow | Not authorized by this entrypoint | Owner provisioning required |

Coordinator and Publisher remain independently deployed. Do not recreate the Coordinator for a Publisher-only release. Reuse existing change-aware build fingerprints and immutable image digests. Do not change production deployment identities, bypass protected environment requirements, or run arbitrary remote scripts.

## Completion criteria

1. Inspect the resulting workflow run and deployment job, including skipped/obsolete cases.
2. Require a verified deployment receipt for an actual deployment; distinguish reused image content from source revision.
3. Read back production service identity, health/readiness and maintenance state through existing authorized status helpers.
4. On failure, preserve recovery journals and use the existing owner-reviewed recovery path. Publisher rollback uses the original workflow and a verified prior receipt, not arbitrary digests.

The unified CLI does not implement an unattended new-service installer or grant additional host authority. Existing automatic push deployment settings and owner approval rules remain unchanged.
