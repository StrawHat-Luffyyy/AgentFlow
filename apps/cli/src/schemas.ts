import { z } from "zod";

// Answers of the routes outside the /v1 contract. For the rest, the SDK has the types. Only what the CLI
// shows is checked; `.passthrough()` keeps every other field, so that `--json` prints the body unchanged.

export const loginSchema = z.object({
  user: z.object({ id: z.string(), username: z.string(), roles: z.array(z.string()) }).passthrough(),
}).passthrough();

export const healthSchema = z.object({ status: z.string() }).passthrough();
export const readySchema = z.object({ status: z.string(), database: z.string(), queue: z.string() }).passthrough();
export const okSchema = z.object({}).passthrough();

export const sourcesSchema = z.object({
  sources: z.array(z.object({
    id: z.string(),
    ordinal: z.number(),
    vendor: z.string(),
    title: z.string(),
    sourceUrl: z.string(),
  }).passthrough()),
}).passthrough();

export const referenceSetupSchema = z.object({
  workflowId: z.string(),
  workflowVersionId: z.string(),
  workflowName: z.string(),
  version: z.number(),
  created: z.boolean(),
  mode: z.string(),
  provider: z.string(),
}).passthrough();
