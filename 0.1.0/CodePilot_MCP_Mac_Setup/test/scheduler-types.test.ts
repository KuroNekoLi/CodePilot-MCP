import { laneAdmission, runtimeAdmission, type RuntimeContract } from "../src/coordinator/schedule-policy.js";
import { reduceScheduler, type SchedulerProjection, type PolicyContext, type CoreCommand } from "../src/coordinator/schedule-reducer.js";

declare const runtime: RuntimeContract;
declare const state: SchedulerProjection;
declare const context: PolicyContext;
// @ts-expect-error Scheduled membership is mandatory, with no old-client fallback.
laneAdmission("exact", { kind: "SCHEDULED" }, { kind: "MANUAL" }, true);
// @ts-expect-error The unified Catalog contract has no protocol-2 adapter.
const unsupported: RuntimeContract = { ...runtime, catalogProtocol: 2 };
void unsupported;
// @ts-expect-error A reducer cannot accept an untyped arbitrary command.
const arbitrary: CoreCommand = { type: "EXECUTE_SHELL", command: "noop" };
void arbitrary;
// @ts-expect-error Policy context cannot omit the explicit feature flags.
reduceScheduler(state, { type: "FINALIZE_RUN", runId: "r" }, { scope: state.scope, principal: "owner" });
runtimeAdmission(runtime, runtime, context.authorized);

declare const withoutOccurrenceBindings: Omit<PolicyContext, "occurrencePolicyBindings">;
// @ts-expect-error The reducer requires independent occurrence policy bindings.
reduceScheduler(state, { type: "FINALIZE_RUN", runId: "r" }, withoutOccurrenceBindings);
