# P3.1 Autonomous Runtime and Wake Engine

Accepted Coordinator base `c1a5dc696d5468b2eeec94d4d99052704453dc88`. The P3.1 entry point uses the existing synthetic Schema 6 Coordinator connection. Installation is explicit, pins a scope epoch, owner, enrolled Worker runtime ID, feature flags and daily budget, and uses a separate component contract version. Normal Coordinator open does not install the component.

## Provider inventory and execution contract

| Capability | Local inventory | P3.1 admission |
|---|---|---|
| MCP tools | The existing CodePilot runtime and Coordinator/BBC tools expose authenticated requests for registered capabilities. | Tool access is an input to a workflow or an interactive agent. The engine denies this mode for autonomous model execution. |
| Interactive execution | Muse `src/muse/execution.ts` provides scoped task execution/status for connected clients when `MUSE_ENABLE_EXECUTION` is enabled. | The session does not supply an independently enrolled, budgeted autonomous inference provider. This mode is denied. |
| Synthetic autonomous provider | P3.1 registers one local synchronous deterministic adapter with fixed maximum cost and SHA-256 output. | Admitted only by the explicitly enabled synthetic runtime, valid grant/worker/run, sufficient budget and available resource headroom. |
| Real autonomous inference | P3.1 has no approved provider registration or paid credential. | Unavailable. A later gate must establish actual invocation rights, bounds, accounting, revocation, effects and failure reconciliation for an approved provider. |

Each provider declares capability and maximum calls, tokens and minor currency units. Runtime selects only the built-in synthetic implementation. An MCP server label, an interactive session or a subscription supplies no autonomous provider registration. No Publisher permit or Catalog operation is available from this entry point.

## Durable steps

- `autonomous_timers` stores one cursor per armed schedule. The start loop reads current owner authority every poll and performs a wake using the Coordinator writer. Timer change, audit and the frozen OCCUR decision share the transaction. The stable schedule/date request key and existing occurrence key deduplicate independent pollers. Missed past dates record one half-open missed range and resume at the current Taipei day.
- Source admission creates a job in the existing scheduled lane. The registered Workflow must have the capability-gated final `AUTONOMOUS_MODEL` stage. Enrolled Linux Workers need a matching runtime ID, an active capability, and a heartbeat within 120 seconds. The existing claim path supplies the job, 30-second lease and current fence. Manual demand and resource headroom use the existing scheduler admission.
- `autonomous_attempts` is an accounting record keyed by existing job and fence. It charges the provider maximum to the Taipei day in the original claim transaction. Expiry and restart preserve that charge. They reuse the original retry and lease recovery bounds. Completion uses the original checkpoint API and commits the attempt outcome together with the job checkpoint. No independent queue or worker lease is created.
- An authenticated owner can pause, edit, resume or cancel using the existing CAS reducer. Cancellation disarms future wakes and fences incomplete synthetic-stage jobs for that schedule. Fresh execution rechecks the same occurrence authority, resource gates, lease and deadline before invoking the synthetic adapter.
- At 10% remaining in either model window the runtime stops new wakes and execution. From above 10% through 20%, it rejects fresh model admission and allows authorized in-flight work to converge. Usage readings are supplied by the owning host. Missing or invalid readings reject the operation. The synthetic test harness supplies declared measurements and never queries a model API.
- Audit goes to `coordinator_events`. It records arms, wakes, missed ranges, decisions, current job/fence and cancellation effects. A poll with no due work does not append a row. Credentials and model prompts are absent from the audit.

P3.3/P3.4 retain actual Publisher/Catalog 3 acceptance. Context compaction and adaptive reasoning remain V1.1/V1.2. Production stays NO-GO.
