// Worker for crash experiments, the demo and the browser tests: the production worker plus the
// faults named in AGENTFLOW_FAULT_PLAN, which can make the process kill itself.
import { startWorkerProcess } from "../../../apps/worker/src/start.js";
import { createProcessFaultHooks, parseFaultPlan } from "./process-hooks.js";

if (process.env.NODE_ENV === "production") throw new Error("The evaluation worker injects faults and must not run in production");
const plan = process.env.AGENTFLOW_FAULT_PLAN;
await startWorkerProcess(plan ? { faultHooks: createProcessFaultHooks(parseFaultPlan(plan)) } : {});
