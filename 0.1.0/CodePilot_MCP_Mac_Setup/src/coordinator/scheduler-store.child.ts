import { actor, root, type PrepareArguments } from "./scheduler-store.fixture.js";
import { executeSchedulerControl, openCoordinatorDatabase, prepareScheduledPublication } from "./store.js";

const [path, mode] = process.argv.slice(2);
if (!path || !process.send) throw Error("SCHEDULER_CHILD_FIXTURE_REQUIRED");
const db = openCoordinatorDatabase(path,root);
process.send({phase:"READY"});
process.once("message", (input: {args?:PrepareArguments; day:string; now:number}) => {
  if (mode === "prepare") {
    if (!input.args) throw Error("SCHEDULER_PREPARATION_MISSING");
    const result = prepareScheduledPublication(db,...input.args);
    db.close();
    process.send!({phase:"RESULT",result});
    process.disconnect();
    return;
  }
  if (mode !== "before-commit" && mode !== "after-commit") throw Error("SCHEDULER_CHILD_MODE_INVALID");
  const apply = () => executeSchedulerControl(db,actor("kill-start"),{type:"TRANSITION_RUN",runId:input.day,next:"ACTIVE"},input.now);
  if (mode === "before-commit") {
    db.exec("BEGIN IMMEDIATE");
    const result = apply();
    process.send!({phase:"KILL_READY",result});
    // Only the parent test may terminate this fixture, after observing the open transaction.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15_000);
    db.exec("ROLLBACK");
  } else {
    const result = apply();
    process.send!({phase:"KILL_READY",result});
    setTimeout(() => process.disconnect(),15_000).unref();
  }
});
