# Maintenance V2 - Phase 4 Recovery & Super Admin

Branch feat/maintenance-v2. Isolated development worktree; no production change.

## Implemented
- Persisted stale-owner scan (startup and 15-second interval). Expired maintenance heartbeat (120 seconds) or deployment deadline moves the session to RECOVERY_REQUIRED without opening admission.
- Admin takeover requires exact session generation/version, stale or recovery state, explicit reason and bound native evidence. Atomically rotates generation, renews ownership/deadline and audits the previous owner epoch. Prior owners cannot mutate the session.
- Evidence-based recovery can resume drain, cancel a proven unstarted deployment, resume a drained deployment, or resume verification of a target already observed. Compatible rollback proceeds through ROLLING_BACK and VERIFYING to ROLLED_BACK only after prior immutable revision, health, protocol, roundtrip and required GLOBAL mount/service evidence. No timeout-based unlock.
- Exact-resource emergency revocation covers jobs, discovery sweeps and publisher attempts, scoped by active maintenance, admin ownership, generation and version. Job checkpoint is preserved; old fence is invalidated; retry/original recovery disposition is retained. Discovery revocation does not promote backlog. Publisher requires explicit prior-process-stop/external-write-quiescence/readback evidence. Expired in-flight publisher is no longer automatically claimed; explicit reconciliation is required. Emergency revocation does not complete maintenance.
- Read-only admin idempotency-operation lookup and native journal reconciler resolve ambiguous begin/transition/complete results without replaying writes; verify request hash, deployment identity and current session. Native helper uses exact HTTP path and preserves structured conflict codes.
- Imported V3 cutover remains closed until authenticated admin takeover, legacy generation, backup, schema/protocol, target health, native evidence and complete device inventory are accepted. Deferred devices require explicit reason and all existing registrations revoked; no silent omission.
- Offline SQLite inspection is read-only and reports admission UNKNOWN. Restore API and reconcile before release. No offline SQL unlock or automatic external-write clearance. Existing owner-authorized SSH path retained; ordinary Worker cannot access takeover/emergency/operation lookup.

## Tests
- All TypeScript builds (full, coordinator tests, coordinator production) passed.
- Final selected regression suite: 153/153 PASS, 0 failed, 0 skipped. Python offline inspector compile, Node reconciler syntax and git diff --check also PASS.
- Recovery-specific suite: 10/10 passed after final two cases (lost completion response and offline read-only inspection).
- Recovery-specific tests included in native maintenance npm and CI test commands.
- Evidence is administrator-attested and bound by central contracts, not cryptographic remote hardware attestation. Real native process stop, host mutex, backup and external Firebase readback still require actual host observations.

## Remaining acceptance and release blockers
- Phase 5: isolated true native Mac and Windows update, Docker/VPS deployment and rollback, live HTTP/SSH helper authorization, heartbeat/owner-loss fault injection, persisted-journal recovery, and publisher external-write reconciliation. Physical rollback is an owner-supervised native action; central rollback state-machine tests are not actual host rollback.
- Verify first V3-to-V4 cutover with backup, all device identities, supervisor installs and actual readback before opening admission. Offline inspection is diagnostic only; recovery mutations require restored API and valid admin evidence.
- Do not auto-release on unavailable/ambiguous evidence. Confirm terminal journal result against actual native state before removing archived/stale local deployment lock. Do not delete active lock or force stop based only on heartbeat expiry.
- Phase 6: coordinated release with approved immutable artifacts and installed helpers; enable CI cutover gate only after production acceptance. No actual production VPS operation, worker restart, Firebase write, commit or push performed by Phase 4.
