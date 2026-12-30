// A worker for your own steps, in plain Node 24+ with no dependencies. It runs steps of kind REMOTE whose
// handler it knows, in the one environment its key belongs to:
//
//   AGENTFLOW_URL=http://localhost:3000 AGENTFLOW_TOKEN=af_... node examples/remote-worker.mjs
//
// The key needs the role "worker". Run as many copies as you like; a step goes to one of them at a time.
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const base = `${process.env.AGENTFLOW_URL ?? "http://localhost:3000"}/v1/step-attempts`;
const token = process.env.AGENTFLOW_TOKEN;
if (!token) throw new Error("Set AGENTFLOW_TOKEN to an API key with the role worker");
const workerId = `${hostname()}-${process.pid}`.slice(-100);
const leaseMs = Number(process.env.LEASE_MS ?? 30_000);
const pollMs = Number(process.env.POLL_MS ?? 1_000);

// On Ctrl+C the step in hand is finished first.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stopping = true; });

/**
 * Your code. A handler gets the step's input and returns its output, an object. A write must send
 * `step.idempotencyKey` with it, which stays the same for every attempt at the step. `signal` fires when
 * the step is no longer this worker's: stop then, because another one may have it.
 */
const handlers = {
  async "order-total"(input, { signal }) {
    await sleep(Number(process.env.WORK_MS ?? 0), undefined, { signal }); // stands in for real work
    return { totalCents: input.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0) };
  },
};

async function post(path, body) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) return response.json();
  const { message } = await response.json().catch(() => ({}));
  throw Object.assign(new Error(message ?? `HTTP ${response.status}`), { status: response.status });
}

/** Sends a result until it is answered. Sending it twice is safe. A refusal (4xx) will not change, so it is not repeated. */
async function report(path, body) {
  for (;;) {
    try {
      return await post(path, body);
    } catch (error) {
      if (stopping || (error.status < 500 && error.status !== 429)) throw error;
      await sleep(pollMs);
    }
  }
}

async function run(step) {
  const lost = new AbortController();
  // Three heartbeats to a lease, so one that gets lost does no harm.
  const heartbeat = setInterval(() => {
    post(`/${step.attemptId}/heartbeat`, { leaseMs }).catch((error) => {
      if (error.status === 409) lost.abort(error);
    });
  }, leaseMs / 3);
  try {
    let result;
    try {
      result = ["complete", { output: await handlers[step.handler](step.input, { ...step, signal: lost.signal }) }];
    } catch (error) {
      if (lost.signal.aborted) throw lost.signal.reason;
      // For an UNSAFE_WRITE, add effect: "NONE" if you know that nothing was sent. Otherwise the run waits for an operator.
      result = ["fail", { message: String(error?.message || error).slice(0, 1_000), retryable: true }];
    }
    const { stepStatus } = await report(`/${step.attemptId}/${result[0]}`, result[1]);
    console.log(`${step.stepKey} attempt ${step.attemptNo}: ${stepStatus}`);
  } catch (error) {
    console.error(`${step.stepKey} attempt ${step.attemptNo} is no longer ours: ${error.message}`);
  } finally {
    clearInterval(heartbeat);
  }
}

console.log(`${workerId} takes steps for: ${Object.keys(handlers).join(", ")}`);
while (!stopping) {
  try {
    const { step } = await post("/claim", { workerId, handlers: Object.keys(handlers), leaseMs });
    if (step) {
      console.log(`${step.stepKey} attempt ${step.attemptNo}: claimed`);
      await run(step);
      continue;
    }
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error;
    console.error(`Could not claim: ${error.message}`);
  }
  await sleep(pollMs);
}
