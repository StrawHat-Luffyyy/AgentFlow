import type { Database } from "@agentflow/db";
import type { LLMProvider, OutboundFetch, ToolDefinition } from "@agentflow/harness";
import type { ClaimIdentity, ExternalWrite } from "@agentflow/runtime";
import type { z } from "zod";

/**
 * Code the operator installs into the API and the workers (ARCHITECTURE.md, Decision 14). It runs in
 * their process with all their rights, so it is trusted like the rest of the code. Customers' own code
 * never comes this way: it runs on their workers, as REMOTE steps.
 */
export interface AgentFlowPlugin {
  name: string;
  /** The version of this interface the plugin was written for. */
  apiVersion: 1;
  providers?: readonly PluginProvider[];
  /** Tools a model may call. They can only read; the tool registry refuses any other effect class. */
  tools?: readonly ToolDefinition[];
  /** Handlers of DETERMINISTIC steps. */
  steps?: readonly StepHandler[];
  /** Handlers of TOOL steps. */
  writes?: readonly WriteHandler[];
  references?: readonly ReferenceWorkflow[];
}

export interface PluginProvider {
  provider: LLMProvider;
  /** The models the console offers. */
  models: readonly string[];
  /** Canned answers. Never registered in production. */
  scripted?: boolean;
}

export type StepOperation = ClaimIdentity & { handler: string; input: Record<string, unknown> };

export interface StepContext {
  /** Whoever writes to it takes the claim first, with `lockClaim`. */
  database: Database;
  /** Aborted when the lease is lost or the attempt is out of time. */
  signal: AbortSignal;
}

export interface StepHandler {
  name: string;
  /** May run more than once for one step, so it must have no outside effect. */
  execute: (operation: StepOperation, context: StepContext) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface WriteContext {
  runId: string;
  attemptId: string;
  /** The same for every attempt at a step. A RECEIVER_IDEMPOTENT_WRITE must give it to the receiver. */
  idempotencyKey: string;
  signal: AbortSignal;
  /** Reaches the write's `destinations` and nothing else. */
  fetch: OutboundFetch;
}

export interface WriteHandler<TInput = unknown> {
  name: string;
  version: string;
  /**
   * What may be done when nobody knows whether the write arrived. RECEIVER_IDEMPOTENT_WRITE: send it
   * again, because the receiver recognises the key. UNSAFE_WRITE: ask a person.
   */
  effectClass: ExternalWrite["effectClass"];
  /** Whether the step before must be an approval of exactly this payload. */
  requiresApproval: boolean;
  /** Host names it may send requests to. */
  destinations: readonly string[];
  /** Checked before anything is sent. */
  inputSchema: z.ZodType<TInput>;
  /** Throws WriteNotSentError only if the receiver cannot have seen the write. */
  execute: (input: TInput, context: WriteContext) => ReturnType<ExternalWrite["send"]>;
}

/** A ready-made workflow that can be set up with one request, and the fixed sources it works on. */
export interface ReferenceWorkflow {
  name: string;
  corpus?: { name: string; manifest: unknown };
  ensure: (database: Database, setup: unknown, owner: { environmentId: string; ownerId: string }) => Promise<{ created: boolean }>;
}

/** For writing plugins: these keep the input type between a schema and the code that uses it. */
export const defineTool = <TInput, TOutput>(tool: ToolDefinition<TInput, TOutput>): ToolDefinition => tool as ToolDefinition;
export const defineWrite = <TInput>(write: WriteHandler<TInput>): WriteHandler => write as WriteHandler;
