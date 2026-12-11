# Shared Runtime Base V2 — candidate rollout
Baseline: 1320cbef07570e159f87a971015e5c1ab5b128fa (2026-12-11).

## P0 source audit
Both runtime stages use node:22-bookworm-slim (mutable tag) and install python3/ffmpeg separately. Publisher combines apt and its own directory initialization in one RUN; Coordinator separates setup but has a post-COPY chmod/mkdir layer. Coordinator rebuilds better-sqlite3 and prunes dependencies after compilation. Publisher copies compiled JS and kit only: no production node_modules. Both release scripts already use registry BuildKit caches, immutable image digests and fingerprint-tag reuse. Coordinator's deployment planner deliberately requires live host verification even for an unchanged fingerprint; native Runtime approval requires verified deployment. Do not replace these checks with naive path filtering.

## P1 candidate
Dockerfile.runtime-base contains the existing common OS dependencies, no application code, no native build toolchain or node_modules. Build it only with a reviewed upstream Node image digest for linux/amd64. Candidate publish and registry readback must yield a real immutable GHCR digest before service integration. No guessed or mutable production base reference.

## P2 service integration
Pin both runtime FROM instructions to the same verified GHCR digest. Record that digest in tracked Dockerfiles (or a lock file covered by both fingerprint scripts, if externalized). Preserve build-stage compatibility and native addon ABI. Separate Coordinator dependency preparation from frequently changing compilation; retain non-root users, directories, ports, kit and smoke contracts. Keep Publisher free of node_modules. Pin the build-stage upstream Node digest as well. Compare old/new layer descriptors; verify kit and filesystem ownership with container tests.

## P3 CI
Keep existing release fingerprint caches and registry error handling. A pure MCP change still needs native verification and authoritative runtime approval; avoid duplicate image builds using existing fingerprints. Optimize deployment only after verified-live receipt behavior is preserved, including manual dispatch and recovery. Do not advance runtime-approved-v2 independently of its release policy.

## P4 acceptance
Collect single-platform linux/amd64 manifests for current and candidate images and cached images on VPS. Run runtime-layer-delta.mjs to estimate compressed missing layer bytes, not actual network transfer. Independently measure actual pull duration and bytes in a safe benchmark without pruning production or rollback layers. Compare cold migration and subsequent code-only revisions. Target Publisher app-only missing layer bytes < 1 MB, contingent on actual compiled output. Do not deploy until smoke, security/update cadence, immutable receipts, maintenance/drain/leases and rollback are verified.

Status: source audit complete; candidate Dockerfile and manifest estimator prepared; actual registry digest, live VPS inventory, candidate build, service migration and production benchmark not yet verified.

## P2 integration candidate
Pinned both service runtime stages to the verified GHCR digest in runtime-base.lock.json; pinned build stages to the same upstream Node digest. Coordinator production pruning now precedes source compilation; the kit precedes application copy in each runtime. Dockerfile literals are already fingerprint inputs. Candidate CI verifies the lock matches both Dockerfiles, service smoke contracts, permissions and actual common rootfs layer prefix. This workflow has read-only registry access and never deploys or publishes service images. A registry-layer delta and real VPS pull benchmark remain pending.

## P3 selective build and delta evidence
P2 actual container integration run 48779784914 passed Coordinator health/schema/readiness, Publisher health/fail-closed readiness and seven identical rootfs prefix layers. Both release scripts already use the tracked input fingerprint to reuse immutable images. The BuildKit container builder is now created and bootstrapped only on a confirmed registry miss; denied/timeout/mismatched metadata still fail closed and all images are pulled by digest and smoke-tested. Retain live production NOOP/readiness and receipt verification; do not infer production state from a Git diff or skip the Coordinator runtime-approval gate. Candidate delta CI exports actual OCI manifests for baseline and isolated application-only variants with a fixed source timestamp. It does not publish or deploy service images. Compressed missing bytes are a manifest estimate, not measured VPS network traffic. The first migration may download a new base and dependencies; subsequent unchanged base blobs are expected to be reused.
