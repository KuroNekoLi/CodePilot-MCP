# Maintenance V2 - HTTP/MCP contract
Design only. Prefix /api/v2/maintenance. Reuse existing auth/TLS/SSH. Strict request schemas, reject unknown fields. All mutations require Idempotency-Key; bind to authenticated actor, route, payload and generation. Same key/payload replays result without side effect; different payload 409. Return request_id. IDs bounded, UUID session/generation, timestamps UTC milliseconds. Status readonly. Scope type is GLOBAL or WORKER. Authenticated principal classes are WORKER, DEPLOYER and ADMIN; OS ADMIN recovery uses a separate native interface.

| Method / relative route | Principal | Body | Success |
|---|---|---|---|
| GET /status | worker own + global, admin all, deployer global | none | 200 Status |
| POST /sessions | worker own scope, admin all, deployer verified GLOBAL deploy | scope, operation_kind, reason_code, reason?, deployment_id?, target_revision?, previous_revision? | 201 Session |
| GET /sessions/{id} | authorized scope/owner or admin | none | 200 Session |
| POST /sessions/{id}/heartbeat | current owner | generation, expected_state_version | 200 Session |
| POST /sessions/{id}/transition | owner or authorized admin recovery | generation, expected_state_version, action, evidence? | 200 Session |
| POST /sessions/{id}/takeover | admin | generation, expected_state_version, reason, evidence | 200 Session, rotated generation |
| POST /emergency/revoke | admin | scope, exact resource IDs, reason, safe-disposition evidence | 200 audited result or explicit reconciliation blocker |

Actions:
- observe-drain: DRAINING -> DRAINED if evaluator zero live, else 409 NOT_DRAINED with counts.
- begin-deploy: DRAINED -> DEPLOYING with native intent/lock and immutable deployment target.
- verify-deploy: DEPLOYING or ROLLING_BACK -> VERIFYING with native result; verification mode forward/rollback.
- complete: VERIFYING -> COMPLETED or ROLLED_BACK with actual verification evidence; manual from DRAINED with no-deploy proof.
- cancel: DRAINING/DRAINED -> CANCELLED only proven no side effects/exclusive intent cancellation.
- request-recovery: active -> RECOVERY_REQUIRED; preserve blocker.
- recover: RECOVERY_REQUIRED -> permitted resume phase with verified evidence, never skip completion.
- begin-rollback: DEPLOYING/VERIFYING/RECOVERY_REQUIRED -> ROLLING_BACK with viable compatible target and exclusive access.
- takeover: separate admin endpoint, rotates generation, increments version, retains RECOVERY_REQUIRED, no automatic release or OS stop.
Heartbeat updates heartbeat timestamp, not state_version; expected version prevents renewing superseded phase. Replayed result is not current state; re-read status before subsequent mutation.

Session: session_id, scope {type,id}, owner {type,id} (redact when necessary), generation, state_version, operation_kind, state, reason_code, reason?, deployment_id?, target_revision?, previous_revision?, created_at_ms, updated_at_ms, heartbeat_at_ms, deadline_at_ms, last_error_code?, evidence_refs, terminal_at_ms?. State enum DRAINING,DRAINED,DEPLOYING,VERIFYING,RECOVERY_REQUIRED,ROLLING_BACK,COMPLETED,ROLLED_BACK,CANCELLED. IDLE derived. Evidence typed, bounded, tied to session/generation/deployment; native receipt refs, revision/digest, health/schema, process identity, lease observation, verifier result. Phase 2 validators; Phase 3 bind real supervisor evidence; client assertion alone insufficient.

Status example (illustrative):
```json
{"maintenance_protocol":2,"authority":"vps-coordinator","evaluated_at_ms":1796780000000,"global":{"active_session":null,"admission":"OPEN"},"workers":[{"device_id":"registered-device-a","active_session":null,"effective_admission":"OPEN","blockers":[],"leases":{"live_jobs":0,"expired_jobs":0,"live_discovery":0}}],"central_leases":{"live_jobs":0,"expired_jobs":0,"live_publisher":0,"live_discovery":0},"host_observations":{"deployment_lock":"UNKNOWN","observed_at_ms":null},"required_worker_protocol":2}
```
Admission OPEN/BLOCKED/UNKNOWN. Global blocks every worker; scoped session affects only matching authenticated device. Publisher stays open during scoped worker update. Host lock observation FREE/HELD/UNKNOWN, not business authority. Blockers: code, relevant scope/session, live count, safe next_action. Workers see own scope/global summary only and authorized aggregates; admin all. Unavailable not OPEN.

Errors: 400 INVALID_REQUEST; 401 UNAUTHENTICATED; 403 FORBIDDEN; 404 SESSION_NOT_FOUND; 409 SCOPE_CONFLICT, GENERATION_MISMATCH, STATE_VERSION_MISMATCH, OWNER_MISMATCH, NOT_DRAINED, INVALID_TRANSITION, IDEMPOTENCY_CONFLICT, EVIDENCE_REQUIRED, RECOVERY_REQUIRED, MAINTENANCE_DRAINING, LEASE_STALE; 426 UPDATE_REQUIRED; 503 COORDINATOR_UNAVAILABLE/EVIDENCE_UNAVAILABLE. Error {code,request_id,scope?,session_id?,blockers?,retryable}. Conflict/not drained retry after status changes; stale owner/version re-read, no blind retry; auth/version remediation; unknown fails closed.
MCP exposes maintenance-status/begin/heartbeat/transition/takeover/emergency-revoke through authorized adapters (exact names Phase 2). BBC status uses same projection. Existing task paths may remain /api/v1 with mandatory protocol gate. Retire old maintenance writes with UPDATE_REQUIRED, never hidden local fallback. Offline admin Native SSH recovery separately audited.
