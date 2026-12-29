// The production worker plus the two behaviours the load harness needs: die at a random point of the
// work in hand, or hold a claimed step until it is killed or a fixed time has passed.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionFaultBoundary, ExecutionFaultHooks } from "@agentflow/runtime";
import { startWorkerProcess } from "../../../../apps/worker/src/start.js";

if (process.env.NODE_ENV === "production") throw new Error("The load worker injects faults and must not run in production");

/** Set by the harness: where to record the crash. A worker without it does not crash. */
const crashLog = process.env.LOAD_CRASH_LOG;
/** How long to hold each claimed step before executing it. */
const holdMs = Number(process.env.LOAD_HOLD_MS ?? 0);

const boundaries: ExecutionFaultBoundary[] = [
  "before-operation", "after-receiver-commit", "completion-start", "before-checkpoint-commit", "after-checkpoint-commit",
];
// Every boundary gets the same share of the crashes, though a worker passes some of them more often.
const crashAt = boundaries[Math.floor(Math.random() * boundaries.length)];
let passesLeft = Math.floor(Math.random() * 3);

const faultHooks: ExecutionFaultHooks = {
  async hit(boundary, operation) {
    if (crashLog && boundary === crashAt && passesLeft-- <= 0) {
      // Written synchronously, so a crash is counted if and only if it happened here.
      appendFileSync(crashLog, `${JSON.stringify({ boundary, operationId: operation.operationId, attemptNo: operation.attemptNo, at: Date.now() })}\n`);
      process.kill(process.pid, "SIGKILL");
      await delay(60_000);
    }
    if (holdMs > 0 && boundary === "before-operation") await delay(holdMs);
  },
};

await startWorkerProcess({ faultHooks });
