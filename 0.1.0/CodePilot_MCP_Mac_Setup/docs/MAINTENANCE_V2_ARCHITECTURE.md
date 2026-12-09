# Maintenance V2 - Unified Maintenance Control Plane

Phase 1 design contract, not implemented. Baseline 4be300223f8be73a889ab88f29a3931967207430 (2026-12-09).
Breaking maintenance/runtime protocol is permitted. Existing data, jobs, checkpoints, artifacts, receipts, credentials and materials must be preserved.
Goal: single VPS admission authority, scoped maintenance, owned lifecycle, evidence-based recovery, independent Super Admin Native SSH. Reuse SQLite, current auth and supervised release processes. No ELP/Firebase data change, quality gate change, worker-pool redesign, new UI, new credential infrastructure or new database. No production maintenance during development.

## Baseline inventory
Paths relative to 0.1.0/CodePilot_MCP_Mac_Setup.
| Existing source | Responsibility | V2 |
|---|---|---|
| src/coordinator/store.ts getCoordinatorMaintenance, setCoordinatorMaintenance, coordinator_maintenance | Global bool/generation/drain counts | Session store and shared evaluator |
| src/coordinator/store.ts claimNextJob (normal/recovery), beginBbcDiscoverySweep, createJobs, claimPublication | Admission | Shared transactional scope gate |
| src/coordinator/store.ts renewLease, releaseLease, reportCheckpoint, registerArtifact, submitQualityReceipt, preparePublication, renewPublicationOwnership, finishPublication, failPublication, renewBbcDiscoverySweep, finishBbcDiscoverySweep | Existing authorized work | Preserve fencing and quality; permit valid work to finish/checkpoint/release while draining |
| src/coordinator/server.ts GET/POST /api/v1/admin/maintenance, workflow list/claim/recovery routes | Admin and worker API | Unified V2 status and mutations; explicit obsolete protocol rejection |
| src/coordinator/bbc-client.ts listRemote/runRemote/discoverRemote | Worker client | V2 preflight and blocked reason |
| src/workflows/bbc-pipeline.ts bbcDrainStatus/setBbcMaintenance/reserveBbcDeployment/releaseBbcDeployment; MCP maintenance-enter/exit/drain-status | Independent local flags and reservation | Remove local business admission in central mode; retire production legacy fallback |
| scripts/bbc-drain-control.mjs, bbc-release-drain-check.mjs, release-drain-admin.mjs | Local reserve and central checks | Session-aware CLI, no secret extraction |
| scripts/release-lifecycle.mjs, codepilot.mjs, update-macos.sh | Mac native update, release-cutover.lock, receipt, handoff | Keep independent supervisor and process mutex; use scoped session |
| Windows runtime native install/update | Host lifecycle | Phase 3 must identify actual installed supported launcher, no inferred Mac parity |
| scripts/deploy-coordinator-production.sh/.mjs, coordinator-deployment-state.sh | flock, .deployment-state, backup, compose, rollback | Bind native journal to session and generation |
| scripts/coordinator-production-status.py, src/vps/status.ts | Host observation | Authoritative session projection plus labelled host observations |
| root .github/workflows/coordinator-cicd.yml, scripts/coordinator-deployment-plan.mjs | Fingerprint/digest deploy and receipt | Keep verified no-op; explicit one-time cutover gate |
| docs/MACOS_RELEASE_LIFECYCLE.md, BBC_COORDINATOR_PRODUCTION_DEPLOYMENT.md, COORDINATOR_CICD.md, WINDOWS_BBC_SYNC_GUIDE.md, skills/bbc-news-pipeline/SKILL.md | Existing operator contracts | Replace conflicting guidance in Phase 3/4 |

Baseline confirmed from Git: current admin drain counts live jobs, expired RUNNING rows, live publisher and discovery separately. Status returns coordinator_maintenance AND local maintenance. Production deploy reads readonly SQLite lease snapshot, uses flock, refuses pre-existing maintenance without matching .deployment-state. Mac contract currently requires global and local maintenance, independent Terminal and explicit admin release. Recent failure was ownership mismatch, not active work.

## Identity and scope
GLOBAL blocks all new normal/recovery claims, new discovery and new server publisher claims. WORKER scope blocks all task/recovery/discovery claims for one stable registered device (all worker IDs/slots associated with it). Resolve authenticated worker_id to registered device_id, never request-supplied platform label. Credential rotation or new alias cannot escape a device barrier. Inventory stable identities at cutover; unknown/conflicting mappings fail closed. Server publisher is unaffected by worker scope.
WORKER: view global and own device; begin own scope and mutate own session under current generation. Cannot manage other devices, global, take over, revoke leases, or directly publish. Completion must be verified by an independent authorized native supervisor; arbitrary worker assertions are not evidence.
DEPLOYER: existing fixed CI SSH principal only verified Coordinator deployment, own global deployment session, not general admin shell.
ADMIN: existing authenticated Coordinator administrator, all scopes, takeover, recovery, explicit emergency. Full Trust is local authorization, not central role.
OS ADMIN: existing strict-host-verified Native SSH, independent of API, supervised offline recovery CLI with backup, durable private audit, import on recovery. Do not routinely edit SQLite to unlock. No secret disclosure or new broad permissions.

## Admission and invariants
Central SQLite session store is the only business admission authority. Host mutexes (VPS flock and per-device release lock) serialize actual side effects; native receipts are durable evidence, not independent business flags.
- One active GLOBAL session or one per device; separate devices may coexist. GLOBAL begin conflicts with any active device session; device begin conflicts with GLOBAL; same scope duplicate conflicts. Atomic BEGIN IMMEDIATE; no nested wait holding competing lock; 409 then bounded retry outside locks. No forced cancellation as normal conflict resolution.
- One-time breaking cutover uses one GLOBAL session; worker installations are subordinate steps, no nested sessions.
- Gate normal/recovery claims, discovery begin, publisher claim inside same transaction as mutation. Revalidate cached claim replay: return existing still-valid fence only, not expired/new lease. No new work admitted after begin commit. Bare createJobs cannot evade discovery gate. Existing valid work can renew, checkpoint, upload, receipt, advance, release, finish discovery, request publication. GLOBAL may leave REQUESTED publications queued; do not wait for queue to empty.
- Drain = zero live leases in scope using one evaluator and server clock; expired RUNNING rows separately counted, not manually cleared for deployment. Worker counts own job/discovery leases; global includes publisher. Lost publisher ownership with possible external writes requires stop/exclusion and readback reconciliation; expiry alone is insufficient.
- Release only matching session ID, generation, authenticated owner, allowed transition and required evidence; recheck state and leases transactionally. Never clear other scope implicitly. Repeat lost response with same idempotency key.
- Unreachable coordinator, unknown identity/target/evidence => fail closed, explicit blocker, no local fallback or false OFF.

## State machine
IDLE derived from no active session. Persist DRAINING -> DRAINED -> DEPLOYING -> VERIFYING -> COMPLETED.
DRAINING/DRAINED -> CANCELLED only proven no deployment side effects and exclusive cancellation of native intent. Existing valid work may resume.
Any active state -> RECOVERY_REQUIRED on owner loss, interruption or failed/inconsistent checks. Never auto-unlock on timeout.
DEPLOYING/VERIFYING/RECOVERY_REQUIRED -> ROLLING_BACK with exclusive process ownership and viable rollback. ROLLING_BACK -> VERIFYING -> ROLLED_BACK after previous compatible target verified.
RECOVERY_REQUIRED -> DRAINING/DRAINED/DEPLOYING/VERIFYING only explicit evidence-based recovery. No arbitrary state patch.
Manual maintenance may complete from DRAINED with no-deployment proof. Terminal states COMPLETED/ROLLED_BACK/CANCELLED open only that scope. DRAINED requires authoritative zero live leases. DEPLOYING requires native mutex, durable intent and drain. VERIFYING requires actual native result. Completion checks exact target, health/readiness, protocol, authenticated round trip and (VPS) schema/mounts/unrelated services unchanged.
Defaults: owner heartbeat 30s, stale 120s; drain and deploy deadlines 30 min each configurable. Existing job TTL unchanged. Heartbeat/deadline expiry triggers RECOVERY_REQUIRED, not unlock or revocation. Independent supervisor renews, not the MCP process being restarted. During Coordinator outage durable host journal persists; reconcile before release. Never remove process lock merely because PID/elapsed time suggests stale; verify PID start identity and command/target/exclusivity.

## Persistence and migration
Proposed DB schema v4; confirm PRAGMA in implementation. maintenance_sessions: session_id UUID PK; scope_type GLOBAL/WORKER and scope_id stable device or GLOBAL sentinel; owner_type/id; generation UUID; operation_kind MANUAL/DEPLOY/CUTOVER; reason_code and bounded reason; unique deployment_id where present; immutable target_revision/previous_revision; state; state_version; created_at_ms/updated_at_ms/heartbeat_at_ms/deadline_at_ms/terminal_at_ms; last_error_code; evidence references. Derive blocked from nonterminal state, no second enabled flag. Partial unique index per active scope + transaction guard across scopes. Reuse coordinator_events with actor, session, scope, generation, old/new state, reason, request ID and evidence hash; audit and transition atomic. Reuse durable idempotency infrastructure bound to actor/route/payload/session/generation. No tokens, raw commands or logs.
Migration: online backup, integrity and artifact verification, additive migration of V1 singleton. Enabled V1 becomes RECOVERY_REQUIRED unless explicit matching cutover ownership evidence establishes CUTOVER session; preserve old generation evidence. Preserve all job, receipt, artifact and credential records; reconcile local flags per device, never import a stale local flag as global. No delete/reset of production data. Validate counts and representative hashes. Unsupported DB schema fails closed.
Protocol version independent from DB schema. Require V2 on authenticated worker mutations; V1/missing protocol gets 426 UPDATE_REQUIRED. Verified launchers report release identity; version header is compatibility check, not binary attestation. Readonly diagnosis/admin recovery remain accessible. Do not rotate credentials without reason. Drain all old leases before switch. Full restore of pre-cutover DB permitted only before new mutations with verified backup and owner authorization; otherwise forward repair or compatible rollback.

## Recovery and emergency
Periodic scan marks stale/unfinished owner RECOVERY_REQUIRED with audit, no restart/unlock based on time. Supervisor reads actual process lock/target, health/schema, previous target, lease counts and native receipt. Proven no side effects -> cancel; verified target -> complete; verified compatible old target -> rolled back; uncertainty -> retain barrier and actionable blocker.
ADMIN takeover CAS on session/generation/state_version, rotate generation, fence old owner, retain history. Old owner cannot heartbeat/complete after takeover. No native side effects until prior process stopped or exclusive mutex proven. Native offline recovery remains available if API fails, uses existing owner authorization and audited receipt.
Emergency revoke requires explicit target/reason and ADMIN. Fence worker by advancing job fencing token, preserve checkpoint/artifacts, use existing retry/recovery disposition, never mark completed. Stop/fence discovery and reject late sweep results. Server publisher: stop or establish external write exclusion, retain reconciliation state and verify Firebase readback before resume; DB token cannot undo an external request. Forced termination may lose uncheckpointed work; disclose it. Emergency stop distinct from maintenance release.

## Breaking production cutover and rollback
Phase 2-5 isolated branch/worktree, isolated DB and test endpoints/emulator; no production mutations. Build/stage immutable VPS, Mac, Windows release first. Verify worker identities, native access and Windows launcher. Prevent auto main deploy until authorized coordinated cutover via approved CI gate; verify no competing deploy job. Record prior digest/release/schema/mounts/services, backup integrity and checkpoints.
1. Authorized admin enters V1 global maintenance, records exact generation and cutover intent. Drain all live jobs/publisher/discovery; allow existing work to save/finish. Stop old workers only after central proof; preserve config/credentials.
2. Under existing VPS flock backup and deploy V2. Migration keeps GLOBAL admission closed. Verify health/schema/digest/cutover session. Never allow legacy script to reopen on health alone.
3. Install Mac/Windows V2 via independent supervisors as subordinate cutover steps. Verify exact targets, stable identity, authenticated V2 round trip without creating production claims. Offline device remains UPDATE_REQUIRED; explicit deferred device, not full two-device acceptance.
4. Verify no old active processes/leases, all intended devices or explicit deferral, matching ownership and central health. Complete global cutover once, reopen admission. Real new material publication, catalog_projection receipt, Firebase readback and CSV separately verified. Do not republish completed jobs. Verify no residual barrier. If any prerequisite fails, retain maintenance and follow rollback/recovery. Never restore old snapshot after new writes.
Later routine releases: individual Worker session for host update; other devices and publisher continue. VPS global session uses safe drain, backup, native journal and proof.

## Implementation gates
Phase 2: schema/session, shared evaluator/admission, auth, status, API, version gate, unit/integration tests.
Phase 3: native/CI lifecycle, supervisor proof, durable receipts, cutover tooling, retire local admission after migration; actual Windows entry point inventory mandatory.
Phase 4: recovery scan, takeover, emergency, offline native fallback/audit.
Phase 5: isolated failure injection per MAINTENANCE_V2_ACCEPTANCE.json. All P0 cases except production must pass before cutover.
Phase 6: authorized commit/push, one-time cutover and real production acceptance.
No unrelated quality, artifact, auth or fencing changes. Exact endpoints in MAINTENANCE_V2_API.md. Phase 1 design only; Git source fallback, no standalone graph attestation; Windows native installed lifecycle and live failures still unverified. No zero downtime claim: single VPS requires coordinated interruption.
