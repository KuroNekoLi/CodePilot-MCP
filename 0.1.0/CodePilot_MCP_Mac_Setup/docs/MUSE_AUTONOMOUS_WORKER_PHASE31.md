# Phase 3.1 — Server-side native validation and publication adapter

Development slice only. Base 7193ff4, feat/muse-autonomous-worker. No production deployment or credentials.

## Native validation

Coordinator optional configuration: MUSE_NATIVE_PYTHON, MUSE_NATIVE_WRAPPER,
MUSE_NATIVE_BUNDLE, MUSE_NATIVE_MANIFEST_SHA256, MUSE_NATIVE_DART. Supply all five
or none. Paths are owner-controlled absolute paths. Bundle and dependencies must be
built from the ELP source revision matching the Kit, mounted read-only, and
the manifest SHA pinned independently by the operator. No caller-controlled paths
or commands. The standalone wrapper actually runs the original Dart engine.
The current ELP main/Kit source mismatch remains unresolved.

- POST native-validation/start (live lease + explicit request_id) returns 202.
- GET native-validation/status/:request_id uses live lease and same agent slot.
- POST native-validation/advance requires trusted, current-hash receipt and existing
  stage gates. No caller-provided validation evidence.
- Coordinator selects the current registered media, subtitle and learning artifacts,
  checks their SHA and size, then validates SRT and Learning JSON using real Dart.
  The media identity is bound but this stage is not an audio decode check.
- Recheck authenticated worker, slot, live fencing token, stage and exact dependency
  before submitting the central receipt. Reserve coordinator-native-dart-v1:
  ordinary worker receipt endpoint rejects that source or validator version.
- One in-flight validation, bounded 64 status entries, 15 minute completed-state
  retention. No extra persistent task database. Existing receipt is durable; running
  state is process-local and a restart requires explicit revalidation of the same
  current artifacts. Do not claim automatic resume of a running native process.
- Wrapper timeouts: Dart 120 seconds; process 130 seconds; MCP uses short start/poll
  calls. Do not advance if failed, missing, stale or revoked.

## Muse Gateway flags

MUSE_ENABLE_LEASE_WRITES=0, MUSE_ENABLE_PIPELINE_TOOLS=0,
MUSE_ENABLE_NATIVE_VALIDATION=0, MUSE_ENABLE_PUBLICATION=0 by default.
Native and publication stage admission also requires the corresponding live
Coordinator feature negotiation. Do not enable production claims yet.

Added tools:
- yt_native_start / yt_native_status / yt_native_advance
- yt_publication_prepare / yt_publication_status / yt_publication_find

Publication prepare is V3-only on the Muse path and requires a trusted native receipt
matching the configured manifest and exact media/subtitle/learning hashes.
The existing Coordinator derives/reuses the publication quality receipt and
enforces existing freeze, learning, final preflight, manifest and server-owned
publisher gates. No Firebase credential or target is passed to Muse.
Publication status and request_id lookup are scoped to the requesting worker.
If prepare response is lost, reconcile via yt_publication_find rather than
retrying the now-fenced lease. These adapters are not production acceptance.

## Acceptance

Local tests: compile all TypeScript and both deployment configurations, 86/86
tests including actual macOS Dart fixture through Gateway and Coordinator.
The fixture media bytes are only synthetic identity; this test does not demonstrate
audio decoding, a full V3 production flow, or Firebase publication.
The matching ELP commit is 09524e433724a95450dc80635a8ee6cdfddb6364; the local
exported native bundle is temporary and must be rebuilt reproducibly for deployment.
Docker CLI is present but daemon was unavailable; no Linux image build or TLS test.

## Remaining before canary

1. Reconcile current ELP main with Kit; export and verify the matching version.
2. Build/pin the Linux Dart runtime and mount exact bundle/dependencies read-only.
   Verify real positive/negative fixtures and memory limits on staging.
3. Complete discovery/source probe, official caption fast path/ASR fallback,
   supported stage routing and trusted media/content/freeze/final-preflight steps.
4. Verify actual Muse Connector and signed transfer over HTTPS 443; confirm cron
   and subagent credential authorization.
5. Single real-video V3 production canary with Firebase readback. No claim that
   the current candidate tools can complete the whole Pipeline.
