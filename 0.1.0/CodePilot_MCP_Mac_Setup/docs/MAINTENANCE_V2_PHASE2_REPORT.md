# Maintenance V2 - Phase 2 implementation report

Baseline: 4be300223f8be73a889ab88f29a3931967207430
Branch: feat/maintenance-v2
Status: central controller core implemented and locally verified; NOT production-ready.

## Delivered
- maintenance.ts: persistent scoped sessions, V4 schema, single admission authority, owner/generation/state-version guards, manual begin/drain/complete/cancel, heartbeat, audit events, shared live/expired lease counts, role-limited status.
- maintenance-api.ts and server.ts: V2 status/session endpoints, strict schemas, idempotency, authenticated role boundaries. Old maintenance mutation and incompatible worker mutation return 426. Claim replays revalidate current lease and slot.
- store.ts: normal/recovery claims, discovery begin and server publisher claim use central transactional gate. Authenticated bare job creation obeys the gate; a pre-existing valid discovery sweep can finish. Existing valid leases can checkpoint/renew/release. V3 upgrade imports a closed CUTOVER session in RECOVERY_REQUIRED; no production migration executed.
- BBC client, bootstrap and preflight: V4 schema and maintenance protocol 2; worker execution planning uses central effective admission. Independent native/local flags remain pending Phase 3 removal.
- Dockerfile includes the new source files; coordinator test configuration includes maintenance tests.

## Verified on Windows isolated worktree
- Full TypeScript compile: PASS.
- Coordinator maintenance, store, server: 68/68 PASS.
- BBC client, bootstrap, preflight, pipeline and agent execution: 37/37 PASS.
- Combined run: 105/105 PASS, zero failures, zero skipped.
- Old preflight mocks initially failed two tests; updated schema/protocol fixtures and added explicit protocol-mismatch assertion; rerun passed.
- Existing acceptance JSON remains NOT_RUN for end-to-end P0 cases. Unit/HTTP regression tests are not production acceptance.

## Deferred / release blockers
- Phase 3: trusted native deployment evidence, session-aware Mac/Windows/VPS lifecycle, CI gate, schema 4 image smoke and deployment scripts, removal of independent local admission flags, one-time cutover coordinator. Current old deployment scripts are incompatible with V4; do not merge/push to main or deploy yet.
- Phase 4: automatic stale-owner recovery scan, admin takeover, emergency revoke, offline native recovery. Deployment transitions requiring native evidence and admin recovery endpoints fail closed with EVIDENCE_UNAVAILABLE until implemented. Heartbeat expiry rejects mutations but periodic persisted recovery transition is not implemented yet.
- Phase 5: full fault injection, cross-process maintenance/claim race, interrupted migration/rollback and native supervisor integration.
- Phase 6: actual production safe drain, backups, coordinated V2 cutover and real new publication receipt/CSV verification.

No production calls or runtime restarts were performed by this phase. No changes to ELP, production Firebase, existing quality rules or historical materials. Changes remain in isolated worktree; no commit or push.
