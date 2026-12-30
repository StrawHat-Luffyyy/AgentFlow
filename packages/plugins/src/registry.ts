import type { Database } from "@agentflow/db";
import { ProviderRegistry, ToolRegistry, createOutboundFetch, isDestination } from "@agentflow/harness";
import {
  AttemptTimeoutError,
  PermanentOperationError,
  executeDeterministicOperation,
  executeExternalWrite,
  executeToolOperation,
  type ClaimedOperation,
  type ExecutionFaultHooks,
} from "@agentflow/runtime";
import { pluginHandlerSchema, type WorkflowDefinition } from "@agentflow/shared";
import { z } from "zod";
import type { AgentFlowPlugin, ReferenceWorkflow, StepHandler, WriteHandler } from "./plugin.js";

/** Handlers the runtime has itself. */
const builtInSteps = ["generate-summary", "finalize"];
const builtInWrites = ["publish-report", "publish-approved-report"];

/** Everything the installed plugins add. Built once at start-up; a conflict or a bad declaration stops the process. */
export class PluginRegistry {
  readonly providers = new ProviderRegistry();
  readonly tools = new ToolRegistry();
  readonly references: ReferenceWorkflow[] = [];
  /** The models of each provider, for the console. */
  readonly models: Record<string, string[]> = {};
  readonly #steps = new Map<string, StepHandler>();
  readonly #writes = new Map<string, WriteHandler>();

  constructor(plugins: readonly AgentFlowPlugin[] = [], options: { production?: boolean } = {}) {
    const names = new Set<string>();
    const handler = (plugin: string, name: string) => {
      if (!pluginHandlerSchema.safeParse(name).success) throw new Error(`Plugin ${plugin}: invalid handler name "${name}"`);
      if ([...builtInSteps, ...builtInWrites].includes(name) || this.#steps.has(name) || this.#writes.has(name)) {
        throw new Error(`Plugin ${plugin}: handler ${name} already exists`);
      }
    };
    for (const plugin of plugins) {
      if (names.has(plugin.name)) throw new Error(`Plugin ${plugin.name} is installed twice`);
      names.add(plugin.name);
      for (const { provider, models, scripted } of plugin.providers ?? []) {
        if (scripted && options.production) continue;
        this.providers.register(provider);
        this.models[provider.name] = [...models];
      }
      for (const tool of plugin.tools ?? []) this.tools.register(tool);
      for (const step of plugin.steps ?? []) {
        handler(plugin.name, step.name);
        this.#steps.set(step.name, step);
      }
      for (const write of plugin.writes ?? []) {
        handler(plugin.name, write.name);
        // Plugins can be plain JavaScript, so the types alone do not make anyone declare these.
        if (!["RECEIVER_IDEMPOTENT_WRITE", "UNSAFE_WRITE"].includes(write.effectClass)) {
          throw new Error(`Plugin ${plugin.name}: write ${write.name} must declare RECEIVER_IDEMPOTENT_WRITE or UNSAFE_WRITE`);
        }
        if (typeof write.requiresApproval !== "boolean") throw new Error(`Plugin ${plugin.name}: write ${write.name} must declare requiresApproval`);
        if (!Array.isArray(write.destinations) || !write.destinations.every(isDestination)) {
          throw new Error(`Plugin ${plugin.name}: write ${write.name} must list its destinations as host names`);
        }
        this.#writes.set(write.name, write);
      }
      for (const reference of plugin.references ?? []) {
        if (this.references.some(({ name }) => name === reference.name)) throw new Error(`Plugin ${plugin.name}: reference workflow ${reference.name} already exists`);
        this.references.push(reference);
      }
    }
  }

  /**
   * Refuses a definition that names something not installed here, or uses it against its contract.
   * Providers are left out: only the workers know which keys they have.
   */
  assertSupported(definition: WorkflowDefinition): void {
    const issues: z.core.$ZodIssue[] = [];
    definition.steps.forEach((step, index) => {
      const refuse = (field: string, message: string) =>
        issues.push({ code: "custom", path: ["definition", "steps", index, field], message, input: undefined });
      if (step.kind === "DETERMINISTIC" && !builtInSteps.includes(step.handler) && !this.#steps.has(step.handler)) {
        refuse("handler", `No installed plugin has the step handler ${step.handler}`);
      }
      if (step.kind === "AGENT") {
        for (const tool of step.allowedTools) {
          if (!this.tools.has(tool)) refuse("allowedTools", `No installed plugin has the tool ${tool}`);
        }
      }
      if (step.kind === "TOOL" && !builtInWrites.includes(step.handler)) {
        const write = this.#writes.get(step.handler);
        if (!write) return refuse("handler", `No installed plugin has the write ${step.handler}`);
        if (step.effectClass !== write.effectClass) refuse("effectClass", `${write.name} is ${write.effectClass}`);
        if (step.toolVersion !== write.version) refuse("toolVersion", `The installed version of ${write.name} is ${write.version}`);
        if (write.requiresApproval && definition.steps[index - 1]?.kind !== "APPROVAL") {
          refuse("handler", `${write.name} needs an approval step directly before it`);
        }
      }
    });
    if (issues.length > 0) throw new z.ZodError(issues);
  }

  /** Runs a DETERMINISTIC step. */
  async executeStep(database: Database, operation: ClaimedOperation, leaseSignal: AbortSignal): Promise<Record<string, unknown>> {
    const step = this.#steps.get(operation.handler);
    if (!step) return executeDeterministicOperation(operation);
    return withinAttempt(operation, leaseSignal, async (signal, stopped) => {
      const output = await Promise.race([step.execute(operation, { database, signal }), stopped]);
      if (output === null || typeof output !== "object" || Array.isArray(output)) {
        throw new PermanentOperationError(`${step.name} must return an object`, "INVALID_STEP_RESULT");
      }
      return output;
    });
  }

  /** Runs a TOOL step. */
  async executeWrite(
    database: Database, operation: ClaimedOperation, leaseSignal: AbortSignal, faultHooks?: ExecutionFaultHooks,
  ): Promise<Record<string, unknown>> {
    const write = this.#writes.get(operation.handler);
    if (!write) return executeToolOperation(database, operation, faultHooks);
    const input = write.inputSchema.safeParse(operation.input);
    if (!input.success) throw new PermanentOperationError(`Invalid input for ${write.name}: ${input.error.message}`, "INVALID_WRITE_INPUT");
    return withinAttempt(operation, leaseSignal, (signal) => executeExternalWrite(database, operation, {
      namespace: `plugin:${write.name}`,
      version: write.version,
      effectClass: write.effectClass,
      requiresApproval: write.requiresApproval,
      send: async (idempotencyKey) => write.execute(input.data, {
        runId: operation.runId, attemptId: operation.attemptId, idempotencyKey, signal,
        fetch: createOutboundFetch({ destinations: write.destinations, signal }),
      }),
    }, signal, faultHooks));
  }
}

/** Gives work a signal that ends with the lease or the attempt's time, and a promise that rejects then. */
async function withinAttempt<T>(
  operation: ClaimedOperation, leaseSignal: AbortSignal, work: (signal: AbortSignal, stopped: Promise<never>) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new AttemptTimeoutError()), Math.max(0, operation.attemptDeadlineAt.getTime() - Date.now()));
  const signal = AbortSignal.any([leaseSignal, deadline.signal]);
  const stopped = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    else signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
  // Not everyone waits for it.
  stopped.catch(() => undefined);
  try {
    return await work(signal, stopped);
  } finally {
    clearTimeout(timer);
  }
}
