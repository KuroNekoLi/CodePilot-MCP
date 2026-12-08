# Worker Pool V2 ??Adaptive Hierarchical Agent Execution

## Compatibility
Worker Pool V2 is the runtime orchestration policy, not Coordinator protocol V2.
The server remains protocol 1, one current fenced job lease per parent slot,
five slots per registered Worker. No database migration or deployment of a new
Coordinator is required by this change. Children are not distinct authentication
principals; they receive no lease credential and do not issue coordinator mutations.
This is a cooperative agent contract; it does not create a sandbox for a child
that independently has access to the same Worker credential.

## Controller
Read preflight, skill and central status. Discover actual host launch capacity.
For multiple eligible videos, call execution-plan with execution_mode=parents,
execution_eligible_jobs (scope and active-cohort eligible count),
available_agent_launches (currently free launches excluding controller), and
controller_can_execute. A plan is advisory: refresh before dispatch and treat the
atomic claim as the only reservation. Start parent jobs before allocating spare
capacity to children. A controller that can execute can occupy one slot itself;
otherwise the controller does not claim. Keep capacity across all parent trees,
not a per-parent assumption. When host launches are unavailable, sequential
parent execution remains supported. Parents work independently, returning to
eligible claims without a batch-wide barrier. Stop on target completion or
maintenance, preserve all existing source/date and deferred-cohort rules.

## Parent/child work
Use execution-plan execution_mode=cues with stage, duration, cue count, exact
input SHA-256 and globally available child launches. Thresholds are advisory:
0/2/3 children at <=3/<=10/>10 minutes, bounded by 15 cues per partition and
actual capacity. A material complexity flag may enable one child on shorter
work. Parent and children have disjoint inclusive cue ranges; adjacent context
is read-only. Child outputs include the exact input hash, assigned cue IDs,
findings, evidence and uncertainty. Parent checks complete nonduplicated
coverage, cross-boundary context, translation and learning quality, and is
solely responsible for uploading, submitting receipts, advancing and heartbeats.
No frozen-SRT dependent learning generation before freeze; no concurrent
duplicate ASR inside a job. Failed children are handled by the parent or by
safe checkpoint/release.

## Acceptance and measurement
Run npm run test:bbc-pipeline and npm run test:coordinator.
The planner tests cover five parent slots, available host capacity, occupied
slots, maintenance, complete partitions, serial stages and exact hash binding.
Production agent execution requires an agent-capable host; the tool only
calculates a plan, never launches host agents or reserves slots.

For actual throughput benchmarking use comparable sets of eligible jobs,
matched by duration, source caption path and starting stage. Compare one
parent, five parents when the host supports them, and adaptive children.
Capture elapsed wall-clock time, completed/readback-confirmed videos per hour,
ASR audio seconds and wall time, child count, fallback and review-required
rates, lease expiry, CPU/memory and Publisher wait time. Do not publish
duplicate materials for benchmarking; use separate equivalent cohorts.
Do not declare measured speedup from a planner or unit test.
