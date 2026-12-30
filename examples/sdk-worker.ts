// A workflow of your own steps, and the worker that runs them, with the TypeScript SDK. In this repository:
//
//   AGENTFLOW_TOKEN=<key with the role worker>    node --import tsx examples/sdk-worker.ts
//   AGENTFLOW_TOKEN=<key with the role developer> node --import tsx examples/sdk-worker.ts start
//
// The first runs steps until Ctrl+C. The second registers the workflow and starts a run. In a project that
// has the SDK installed, Node 24 runs this file as it is, without tsx.
import { setTimeout as sleep } from "node:timers/promises";
import { AgentFlowClient, defineWorkflow, StepError } from "@agentflow/sdk";
import { Worker } from "@agentflow/sdk/worker";

interface Order {
  items: Array<{ quantity: number; unitCents: number }>;
}

const orders = defineWorkflow<Order>({ name: "sdk-example-orders", description: "Adds up an order and charges for it" })
  .step({
    handler: "order-total",
    effectClass: "PURE",
    async run({ items }, { signal }) {
      await sleep(Number(process.env.WORK_MS ?? 0), undefined, { signal }); // stands in for real work
      return { totalCents: items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0) };
    },
  })
  .step({
    handler: "order-charge",
    effectClass: "RECEIVER_IDEMPOTENT_WRITE",
    // `totalCents` is what the step above returned, and the compiler knows it.
    run({ totalCents }, { idempotencyKey }) {
      if (totalCents <= 0) throw new StepError("There is nothing to charge", { code: "EMPTY_ORDER", retryable: false });
      // A real one sends the key with the charge. It is the same for every attempt, so the receiver charges once.
      return { chargedCents: totalCents, reference: idempotencyKey };
    },
  });

const token = process.env.AGENTFLOW_TOKEN;
if (!token) throw new Error("Set AGENTFLOW_TOKEN to an API key");
const client = new AgentFlowClient({ baseUrl: process.env.AGENTFLOW_URL ?? "http://localhost:3000", token });

if (process.argv[2] === "start") {
  const { workflows } = await client.listWorkflows();
  const { id } = workflows.find(({ name }) => name === orders.name) ?? await client.createWorkflow({ name: orders.name, description: orders.description });
  // A version cannot change, so changed steps need the next number.
  const { versions } = await client.getWorkflow(id);
  const version = versions.find(({ version }) => version === 1) ?? await client.createWorkflowVersion(id, { version: 1, definition: orders.definition });
  const run = await client.createRun({ workflowVersionId: version.id, input: { items: [{ quantity: 2, unitCents: 150 }] } satisfies Order });
  console.log(`Started run ${run.id}`);
} else {
  await new Worker({
    client, workflows: [orders], leaseMs: Number(process.env.LEASE_MS ?? 30_000), pollMs: Number(process.env.POLL_MS ?? 1_000),
  }).run();
}
