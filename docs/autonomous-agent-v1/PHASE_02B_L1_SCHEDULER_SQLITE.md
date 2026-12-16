# Phase 2B-L1 · Scheduler SQLite Contract

Base `0284144ddd60929b16e04ccda86e3eebff729533`. Frozen Scheduler Core content `8ce47d94fb693bb4e178bb0caf325c09e96688c75ff6712aa88d24153b5720d9`.

## Open and initialize

The existing Coordinator SQLite Store owns Schema 6. Explicit initialization accepts a new empty SQLite file, one synthetic automatic scope, an epoch and the exact RuntimeContract from the frozen policy. The root identity is the canonical SHA-256 of `[scope key, epoch, runtime contract]`. DDL, legacy Coordinator tables for the empty root, the scheduler checkpoint and `user_version=6` are committed under a single writer transaction. Reopen checks version, identity and the clock checkpoint. An existing legacy database passed to the scheduler open method fails before journal configuration. The ordinary legacy mode keeps its original product schema and refuses Schema 6. Schema 6 opens in WAL mode with FULL synchronization, a five-second SQLite busy timeout and foreign keys enabled.

The optional `schedulerRoot` constructor parameter selects this mode on the existing Coordinator server. The environment-based product launcher and the existing HTTP API have no scheduled command entry point. The synthetic mode rejects native validator, migration and Publisher target configuration. Internal Store callers supply verified principal, runtime pins, grants, resource facts and material evidence. Feature flags default to off. The existing Worker HTTP lane cannot use a scheduled lease via a legacy job route. This phase exercises internal Store entry points with synthetic evidence only.

## Identity and persistence

| Data | Key and write rule |
|---|---|
| Scope and clock | `scheduler_metadata` has one row per DB with root identity, durable observed high-watermark and separate last applied business time. A valid later central observation is committed even on refusal or replay. A lower or invalid observation stops scheduler work. Infrastructure rollback commits neither watermark nor business writes. |
| Policy | `scheduler_policies(schedule_id)` is the current revision selected by CAS. The partial unique index allows one active policy in the single scope. `scheduler_policy_revisions(schedule_id, revision)` holds immutable bodies and canonical digests. |
| Occurrence | `scheduler_occurrences(schedule_id,business_date)` is independent of the Run projection. Its unique Run ID and composite revision/digest FK pin the original policy. The reducer checks both loaded and proposed projections. The lane admission path checks the same binding and time window. |
| Work | `coordinator_jobs.lane` explicitly records MANUAL or SCHEDULED. `scheduler_run_jobs(job_id)` associates an existing job with a Run and its verified source fact. Both lanes share the original create, claim, attempt and fence logic. Exact, generic and recovery selectors filter by requested lane. Existing job identity retains priority if the same media is seen in both lanes. |
| Reservation | `scheduler_reservations(publication_id)` links the existing Coordinator publication to one Run and a scope-unique canonical video. Existing publication preparation, worker fence, reducer admission and reservation are one immediate transaction. Rejection rolls back tentative publication and job writes to a savepoint. |
| Effect and debit | `scheduler_effects(publication_id)` records dispatch/effect evidence with at most one unresolved effect. The original Coordinator publication row supplies the current publisher owner, lease expiry and execution attempt. `scheduler_debits(publication_id)` is immutable and unique. Only the Coordinator may prove an explicitly identified hold was unsent from its original REQUESTED row with zero execution attempts. Release, debit, carry-barrier change and relevant job/publication state changes commit together. |
| Requests | `scheduler_commands(command_key)` uses the frozen canonical principal/scope/request key and stores the stable payload digest and outcome. The submitted fence is excluded from this digest. The live Coordinator fence is checked before an effect command or its replay. A terminal receipt can be checked with the acknowledged owner and final fence. The reducer still checks the matching debit when replaying a receipt. |

The reducer sees all open Runs, the specifically requested Run or occurrence, Runs on the touched business days, and historical Runs whose effects touch those days or remain unresolved. Release candidates are limited to the effective day. The retained tables provide global canonical video uniqueness and indexed request lookup even when unrelated closed history is outside the projected slice. Same-scope scheduled cap is five; manual work uses the original queue and does not consume this cap. S01 evidence must include historical-volume and manual-work timings on the fixed Linux runner.

## Acceptance boundaries

The synthetic ledger decisions grant no external write permit. I03 and I04 actual Publisher target authorization, conditional writes and Catalog Protocol 3 verification require later acceptance. Production migration, native OS and Staging IAM are separate gates. Local verification commits identify exact source for the Sandbox.
