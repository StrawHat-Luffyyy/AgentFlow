# AgentFlow SDK for TypeScript

A typed client for the AgentFlow `/v1` API, workflow definitions, and a worker that runs your own steps. It has no dependencies, needs Node 24 or later, and its client also runs in browsers.

```ts
import { AgentFlowClient, defineWorkflow } from "@agentflow/sdk";
import { Worker } from "@agentflow/sdk/worker";

const client = new AgentFlowClient({ baseUrl: "http://localhost:3000", token: process.env.AGENTFLOW_TOKEN });

const greetings = defineWorkflow<{ name: string }>({ name: "greetings" })
  .step({ handler: "greet", effectClass: "PURE", run: ({ name }) => ({ text: `Hello ${name}` }) });

await new Worker({ client, workflows: [greetings] }).run();
```

`verifyWebhook` checks that a webhook came from AgentFlow and returns its event.

Section 13.9 of the AgentFlow README describes it in full.
