// An example plugin: a tool that a model may call, and a write that needs an approval. Install it in the
// API and in every worker with AGENTFLOW_PLUGINS=<absolute path to this file>. README, "Plugins".
import { defineTool, defineWrite, RetryableOperationError, WriteNotSentError } from "@agentflow/plugins";
import { z } from "zod";

/** A model chooses the arguments. The tool can reach `destinations` only, whatever they are. */
const lookUpCountry = defineTool({
  name: "look-up-country",
  version: "1",
  description: "Return the capital and population of a country by its two-letter code.",
  effectClass: "REPEATABLE_READ",
  destinations: ["countries.example.com"],
  timeoutMs: 5_000,
  inputSchema: z.object({ code: z.string().regex(/^[A-Z]{2}$/) }).strict(),
  outputSchema: z.object({ capital: z.string(), population: z.number() }),
  providerSchema: {
    type: "object",
    properties: { code: { type: "string", description: "ISO 3166-1 alpha-2 code, e.g. IN" } },
    required: ["code"],
    additionalProperties: false,
  },
  execute: async ({ code }, { fetch }) => {
    const response = await fetch(`https://countries.example.com/v1/${code}`);
    if (response.status !== 200) throw new Error(`The country service answered ${response.status}`);
    return JSON.parse(response.body);
  },
});

/** The receiver recognises a repeated Idempotency-Key, so sending again after a lost answer is safe. */
const createInvoice = defineWrite({
  name: "create-invoice",
  version: "1",
  effectClass: "RECEIVER_IDEMPOTENT_WRITE",
  requiresApproval: true,
  destinations: ["billing.example.com"],
  inputSchema: z.object({ customer: z.string(), amount: z.number().positive() }),
  execute: async (invoice, { fetch, idempotencyKey }) => {
    const token = process.env.BILLING_TOKEN;
    if (!token) throw new WriteNotSentError("BILLING_TOKEN is not set", false);
    const response = await fetch("https://billing.example.com/invoices", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(invoice),
    });
    if (response.status !== 201) throw new RetryableOperationError(`The billing service answered ${response.status}`);
    const receipt = JSON.parse(response.body);
    return { receiverId: receipt.id, receipt };
  },
});

export default { name: "example", apiVersion: 1, tools: [lookUpCountry], writes: [createInvoice] };
