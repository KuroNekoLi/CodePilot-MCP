# Firebase Publisher V6

## Service boundary

The Coordinator remains the only task and publication state authority. It owns
the SQLite database, quality gate, publication idempotency key, claim lease,
renewal, completion receipt, failure state and artifact references. The
Publisher receives a validated package through `/api/v1/publisher/*`; it never
mounts or opens the Coordinator database. Artifact downloads are bound to a
live publication owner and SHA-256, then checked again before Firebase use.

`src/workflows/bbc-firebase-sync.ts` remains the Firebase implementation. The
Publisher process reuses it for Firebase writes and readback. A failure after
an external write is marked `RECONCILE_REQUIRED`; a later claim reuses the
existing Firebase readback and reconciliation path before retrying.

## Local image build and fingerprint

Coordinator and Publisher have separate explicit Docker dependency closures.
BuildKit registry caches use separate tags. Publisher source changes do not
enter the Coordinator image fingerprint; Coordinator source changes do not
enter the Publisher fingerprint. Both fingerprints still include the shared
lockfile and their actual source dependencies. To refresh mutable base images
or apt packages, change the service-specific build epoch and release again.

Build a candidate from a clean committed tree:

```bash
docker buildx create --name publisher-builder --driver docker-container --use
docker buildx inspect --bootstrap
docker login ghcr.io
bash scripts/publisher-image-release.sh
```

The release script reuses `fp-<fingerprint>` when it exists, otherwise uses
BuildKit registry cache, pushes an immutable image and validates digest,
revision, fingerprint and the Publisher health/readiness contract. It does not
deploy the candidate.

## Compose overlay and secrets

The production Compose project must include `docker-compose.publisher.yml` as
an overlay to its existing `compose.yml`. It adds `firebase-publisher` and
mounts one shared Publisher API token into both services. The Firebase service
account secret is mounted only into `firebase-publisher`. Keep both secret
files untracked with owner-only permissions; neither secret belongs in image
build args, the repository, or CI logs. The overlay expects the existing
`migration` Docker network and the production Coordinator service key
`workflow-coordinator-production`.

The overlay reserves up to 512 MiB and 0.5 CPU for Publisher and limits PID
count and rotated logs. These are conservative ceilings; confirm them against
the current VPS resource snapshot before enabling the service. Publisher
readiness requires both Coordinator schema/API compatibility and a readable,
project-matched Firebase service account file.

## Production deployment boundary

Publisher-only release must pre-pull and verify the immutable digest before
opening `PUBLISHER` Maintenance. It must then let the current publication
lease finish or fail into reconciliation, safely replace only
`firebase-publisher`, verify health/readiness and restore publication claims.
It must not acquire `GLOBAL` Maintenance or recreate the Coordinator. Rollback
uses the prior digest through the same scope and receipt checks.

The current VPS status helper and deployment supervisor are Coordinator-only.
Do not run the overlay with a raw `docker compose up` as a production cutover.
Before enabling production Publisher CI deployment, install an owner-approved
Publisher supervisor and forced SSH command that implement the contract above,
then record its independent immutable deployment receipt. The current
`publisher-cicd.yml` deliberately builds and publishes a candidate only.

Production Storage API reads use the GCS JSON API base `https://storage.googleapis.com/storage/v1` with the existing service-account OAuth token. Direct Firebase Storage metadata requests returned 403, while the same bucket and existing media object were readable through GCS JSON API (HTTP 200). Uploads already use the GCS multipart API. No new credential is required.

## ELP Sync V3 and category snapshot compatibility

Production Publisher requires the explicit `PUBLISHER_ELP_SYNC_PROTOCOL=3` value in Compose; runtime startup rejects V2 and any other value. An unset production variable therefore fails configuration rather than silently downgrading the current ELP catalog contract. The Sync V3 Catalog Snapshot (`syncV3/manifest`,
`catalogState`, and partition snapshots) is distinct from the Atomic Category
Snapshot document. The category reader checks the atomic snapshot first; when
it is absent under protocol 3, it uses the existing V3 taxonomy snapshot and
revision fence. Atomic snapshot absence does not block readiness or publication.
No startup, deployment, or recovery operation initializes or deletes it.
Publication and taxonomy read-budget telemetry remain enabled for P0.4.4
comparison.
## Verification boundaries

Local Coordinator tests cover the additive schema migration, scoped drain,
lease continuity, API authentication, claim exclusivity, renewal, receipt
validation and reconciliation state. Fingerprint tests prove unrelated
Coordinator-only source does not alter the Publisher fingerprint. These tests
do not establish Firebase production readback, VPS resource headroom, Registry
throughput, Docker layer byte reuse, Publisher rollback, or uninterrupted live
Worker execution.

## 2026-12-11 first V6 production cutover receipt

GitHub Actions Coordinator run #89 completed successfully for main commit
`b1deea1760098d18eb954fc3214492e93881c95d`. The deployed immutable Coordinator
image was
`ghcr.io/kuronekoli/codepilot-coordinator@sha256:5e33e0ab77f03fca05e1057680cabc22c94456a0fde2673097841dd6c4ab84f3`,
with build fingerprint
`be4257d02382893bfe8035ebdc209137f78783f8331a06a0e27e7cebac9d5bfc`.
The fixed VPS deployment entrypoint verified the image and readiness, recreated
and started `migration-workflow-coordinator-production`, then reported its
owned maintenance session released. The Coordinator release receipt is
`coordinator-deployment-receipt-1` from run `48729451627`.

The VPS pull began at 2026-12-11 06:40:29 UTC and verified the digest at
07:02:31 UTC (about 22 minutes 03 seconds). Docker reported some existing
layers, but no per-layer byte counts or complete before/after OCI manifest diff
were captured. This duration is a real production measurement; it does not
establish the bytes downloaded, sustained throughput, or IPv4/IPv6 cause.

Publisher run #3 built and pushed candidate image
`ghcr.io/kuronekoli/codepilot-publisher@sha256:56782e73ee8ac730a69e578f39ff28ecddc82de1fceddec088c2502d576ca935`
with fingerprint
`9c719fa1e61986c45be594859d535ba5ff90c9bf7c13aa88f91ccfb85bf63761`.
Its candidate receipt explicitly records `production_deployed: false`. The
Publisher supervisor, production Compose overlay and credentials have not been
installed through an approved PUBLISHER-scoped deployment path, so this is not
Publisher production acceptance and no new Firebase publication is claimed.

The post-deploy Coordinator snapshot showed GLOBAL and PUBLISHER admission
OPEN with no active central maintenance session. It also showed one live Muse
transcription lease (job `31614bbc-d8ca-4c96-8c70-111863fe0d97`, owner
`muse-local-windows`, fencing token 5) with a heartbeat after the Coordinator
cutover. A matching pre-cutover lease/checkpoint snapshot and artifact readback
were not captured, so this is partial continuity evidence only. The separate
Windows CodePilot runtime still reports protocol 3 / `UPDATE_REQUIRED`.

Production acceptance remains incomplete pending Publisher-only deployment
and rollback, a real Firebase publication/readback, independent Worker lease
and artifact continuity evidence, VPS resource/disk measurements, and layer
byte/throughput plus IPv4/IPv6 measurements.

## Publisher supervisor hardening and initial activation boundary

The routine Publisher deployment helper is intentionally fail-closed when
the production overlay or existing Publisher container is absent. It is
not the first-activation installer. Before production use, an owner-approved
initial activation must establish the permanent Coordinator-side Publisher
configuration, the internal service endpoint and the protected local mounts.
The same Coordinator-side configuration must be retained by subsequent
Coordinator-only releases. Merely running the routine Publisher helper
cannot establish these prerequisites.

The first activation may require one controlled GLOBAL cutover to add the
expected Coordinator configuration/mounts and update the native receipt API.
Record the expected intentional mount changes before the cutover, retain
the previous config/image and database/Artifact volumes, and do not treat
this initial cutover as Publisher-only continuity evidence. The existing
Coordinator release supervisor ordinarily requires unchanged mounts; it
must not be used to attest a configuration migration without checking the
intended changes. The Publisher-side ELP protocol must be 3 and the
existing ACTIVE Atomic Category Snapshot must be consumed read-only.

The routine Publisher supervisor uses the shared production deployment host
mutex, validates session ownership, keeps the heartbeat alive during the
cutover, records the complete pending request for recovery, and verifies
a healthy same-digest no-op without overwriting the previous cutover receipt.
A reused fingerprint image may have a source revision older than the current
deployment commit; immutable image metadata and the verified build fingerprint
remain authoritative. The CI receipt must match the exact requested image,
revision, source commit and fingerprint.

Local checks do not authorize installing a new privileged entrypoint or
accessing protected production configuration. Do not expose Firebase or
registry credential values. First activation, authenticated Publisher readiness,
successful production publication, receipt-backed rollback and live-worker
continuity remain production gates, not results established by local tests.

### First-activation preflight and read-only category policy

The owner-local preflight at scripts/publisher-activation-preflight.py checks
the staged production Compose overlay, matching targets, Sync V3, internal
network isolation, local file mount scope and private permissions. It emits
only sanitized status/error codes, never configuration values. A CONFIG_READY
receipt is not a production deployment receipt. The existing credential
files remain on the owner-controlled host; no values should be sent to CI or
chat. The node UID 1000 file-backed secret requirement assumes the existing
rootful Docker setup without UID remapping; verify the actual runtime.

The Publisher requires an authenticated, configured Coordinator readiness
response with matching project, bucket and UID before claiming work. It uses
its own configured provider endpoints after verifying that a work package
has the same target. Its production category path requires the ACTIVE atomic
snapshot, rejects missing or invalid snapshots and new category provisioning,
and uses the existing fenced transaction without rewriting the taxonomy.
Legacy non-Publisher callers keep their original behavior.

Routine Coordinator deployments include the permanent Publisher overlay after
a real first-activation receipt exists. A staged overlay, missing previously
activated overlay or unresolved activation/deployment journal blocks routine
cutover. This deliberately does not implement or authorize the owner-only
first activation cutover; that migration must explicitly verify the intended
mount changes, retain prior configuration and preserve existing data volumes.

### Owner-local first activation executor

The reviewed first-activation executor is scripts/publisher-first-activation.py.
It is deliberately not a CI forced command. The VPS owner prepares the
permanent overlay and its local file-backed configuration using the approved
host administration procedure; existing base Compose and data mounts must
remain unchanged. Run the owner-local activation preflight before cutover.
Use both immutable CI image references and their verified revision/fingerprint
metadata, already pulled on the host before maintenance. The executor requires
explicit --apply and the common production host lock. It reuses the GLOBAL
supervisor and incremental backup, only allows the declared Coordinator-side
configuration changes, verifies real container recreation and the exact new
read-only mount, starts the Publisher, checks readiness, and invokes the
Publisher's read-only --verify-category-snapshot mode (no job claim).
The same Coordinator image can be used for this configuration-only migration;
the actual container recreation and mount change are mandatory evidence.

The first-activation receipt is distinct from independent Publisher update
receipts. The executor does not grant host access, provision credentials or
install the routine deployment identity. On failure after native intent, the
existing deployment journal and owned maintenance state remain authoritative.
Do not delete the journal, force-unlock maintenance or retry a cutover whose
result is ambiguous. Use the existing owner-controlled Maintenance V2 recovery
procedure and the verified previous image/base Compose and backup; automated
first-activation rollback has not been established. Successful production
publication and routine Publisher-only rollback/worker continuity still
require live acceptance.

### Legacy in-process Publisher migration (existing production)

When the current Coordinator has the old bind mount at
/run/secrets/firebase-publisher.json, the generic additive overlay cannot
remove that mount. Use Docker Compose v2.24.4 or newer, and the pure
volume-metadata renderer scripts/publisher-legacy-overlay.py. It accepts
only the normalized Coordinator service volumes array on stdin and the
explicit owner-approved legacy source path. It produces a reviewable
overlay, without modifying the base Compose or reading any credential.
The renderer removes the six old COORDINATOR_FIREBASE_* settings with
!reset and replaces the volumes list with !override, preserving every
other mount's complete metadata. The first-activation executor must be
called with the matching --legacy-publisher-mount-source path. Without
that explicit option a legacy mount is rejected before maintenance.
Both normalized Compose and live mount evidence must match the exact
removal and new read-only shared mount; unrelated services and data or
artifact volumes cannot change. This is an owner-local migration, not
a grant of additional CI privileges. No credential provisioning is
implemented by the renderer.

### Production project network

Production uses the Compose-managed default network workflow-coordinator-production_default, not the older shared migration bridge. Render its legacy overlay with --network-key default. The Coordinator and Muse Gateway retain their existing network membership; Publisher joins only the same project default network. Preflight checks the normalized network identity and rejects unrelated or additional Publisher networks. Legacy migration-network fixtures remain supported.
