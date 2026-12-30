/** What `agentflow init` writes. */
export function starterFiles(directory: string): Record<string, string> {
  const name = directory.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "workflows";
  return {
    // First: if it exists, nothing else is written.
    "agentflow.ts": `// Your workflows. \`agentflow dev\` publishes what this file exports and runs the steps here.
import { defineWorkflow } from "@agentflow/sdk";

export const greeting = defineWorkflow<{ name: string }>({ name: "greeting", description: "Greets someone" })
  .step({
    handler: "compose-greeting",
    // Whether the step may run again after its worker disappeared. PURE: it changes nothing outside.
    effectClass: "PURE",
    run: ({ name }) => ({ message: \`Hello, \${name}!\` }),
  })
  .step({
    handler: "count-letters",
    effectClass: "PURE",
    // The input is what the step before returned.
    run: ({ message }) => ({ message, letters: message.length }),
  });
`,
    "worker.ts": `// Runs the steps in production: \`npm run worker\`, with AGENTFLOW_URL, and AGENTFLOW_TOKEN set to an API
// key with the role \`worker\`. Publish changed workflows with \`agentflow deploy\`.
import { AgentFlowClient } from "@agentflow/sdk";
import { Worker } from "@agentflow/sdk/worker";
import { greeting } from "./agentflow.ts";

const token = process.env.AGENTFLOW_TOKEN;
if (!token) throw new Error("Set AGENTFLOW_TOKEN to an API key with the role worker");
const client = new AgentFlowClient({ baseUrl: process.env.AGENTFLOW_URL ?? "http://localhost:3000", token });
await new Worker({ client, workflows: [greeting] }).run();
`,
    "package.json": `${JSON.stringify({
      name,
      private: true,
      type: "module",
      engines: { node: ">=24" },
      scripts: {
        dev: "agentflow dev",
        deploy: "agentflow deploy",
        worker: "node --env-file-if-exists=.env worker.ts",
        typecheck: "tsc",
      },
      devDependencies: { "@types/node": "^24.0.0", typescript: "^5.9.0" },
    }, null, 2)}\n`,
    // Node runs the files as they are, which leaves out syntax that needs compiling, such as enums.
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        target: "ES2024", module: "NodeNext", types: ["node"], strict: true, noEmit: true, skipLibCheck: true,
        allowImportingTsExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true,
      },
    }, null, 2)}\n`,
    ".gitignore": "node_modules/\n.env\n",
  };
}
