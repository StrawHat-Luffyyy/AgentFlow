import type { Database } from "@agentflow/db";
import type { AgentHarness } from "@agentflow/harness";
import {
  claimOperation,
  classifyOperationError,
  completeOperation,
  settleOperationFailure,
  settleUnknownToolOutcome,
  settleUnsentWrite,
  UnknownEffectError,
  WriteNotSentError,
  BudgetExceededError,
  type EnvironmentLimitDefaults,
  type ExecutionFaultHooks,
} from "@agentflow/runtime";
import {
  operationJobSchema,
  queueName,
  setExecutionSpanAttributes,
  tracer,
} from "@agentflow/shared";
import { PluginRegistry } from "@agentflow/plugins";
import { Worker, type ConnectionOptions, type Job } from "bullmq";
import { executeBoundedAgentOperation, type AgentExecutionOptions } from "./agent.js";
import { holdLease } from "./lease.js";

export async function processOperationJob(
  database: Database,
  workerId: string,
  leaseMs: number,
  job: Job,
  heartbeatMs = Math.max(100, Math.floor(leaseMs / 3)),
  attemptTimeoutMs = 60_000,
  harness?: AgentHarness,
  faultHooks?: ExecutionFaultHooks,
  agentOptions: AgentExecutionOptions = {},
  limits: EnvironmentLimitDefaults = {},
  plugins: PluginRegistry = new PluginRegistry(),
) {
  return tracer.startActiveSpan("agentflow.operation.execute", async (span) => {
    const message = operationJobSchema.parse(job.data);
    setExecutionSpanAttributes(span, {
      runId: message.runId,
      workflowVersionId: message.workflowVersionId,
      stepId: message.operationId,
    });
    const claimedAt = performance.now();
    const operation = await claimOperation(database, message, workerId, leaseMs, attemptTimeoutMs, limits);
    if (!operation) {
      span.setAttribute("agentflow.operation.skipped", true);
      span.end();
      return { skipped: true, reason: "not-eligible" };
    }
    setExecutionSpanAttributes(span, {
      runId: operation.runId,
      workflowVersionId: operation.workflowVersionId,
      stepId: operation.operationId,
      stepKey: operation.nodeKey,
      stepKind: operation.kind,
      attemptId: operation.attemptId,
      attemptNumber: operation.attemptNo,
      leaseEpoch: operation.leaseEpoch,
    });

    const lease = holdLease({ database, operation, leaseMs, heartbeatMs, claimedAt });
    // Another worker may hold the step by now, so neither its result nor its failure is this worker's
    // to record; the lease fence would refuse both. Scheduling repair settles the abandoned attempt.
    const leaseLost = () => {
      span.setAttribute("agentflow.failure.class", "LEASE_LOST");
      return { skipped: false, leaseLost: true };
    };
    try {
      let output: Record<string, unknown>;
      try {
        await faultHooks?.hit("before-operation", operation);
        if (operation.kind === "TOOL") {
          output = await plugins.executeWrite(database, operation, lease.signal, faultHooks);
        } else if (operation.kind === "AGENT") {
          if (!harness) throw new Error("Worker has no agent harness configured");
          output = await executeBoundedAgentOperation(database, operation, harness, faultHooks, {
            ...agentOptions,
            signal: lease.signal,
          });
        } else {
          output = await plugins.executeStep(database, operation, lease.signal);
        }
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          // enforceRunBudget already moved the run to BUDGET_EXCEEDED under the lease
          // fence; settling the failure would only be rejected by the terminal run.
          span.setAttribute("agentflow.failure.class", "BUDGET_EXCEEDED");
          return { skipped: false, budgetExceeded: true, budget: error.check };
        }
        if (lease.signal.aborted) return leaseLost();
        if (error instanceof UnknownEffectError) {
          const settlement = await settleUnknownToolOutcome(database, operation, error);
          return { skipped: false, unknown: true, settlement };
        }
        if (error instanceof WriteNotSentError) {
          const settlement = await settleUnsentWrite(database, operation, error);
          return { skipped: false, failed: true, settlement };
        }
        const failure = classifyOperationError(error);
        span.setAttribute("agentflow.failure.class", failure.errorClass);
        const settlement = await settleOperationFailure(database, operation, failure);
        return { skipped: false, failed: true, failure, settlement };
      }
      if (lease.signal.aborted) return leaseLost();
      const completion = await completeOperation(database, operation, output, faultHooks);
      return { skipped: false, ...completion };
    } finally {
      lease.release();
      span.end();
    }
  });
}

export function createOperationWorker(options: {
  database: Database;
  connection: ConnectionOptions;
  workerId: string;
  leaseMs: number;
  attemptTimeoutMs?: number;
  heartbeatMs?: number;
  concurrency: number;
  queueName?: string;
  harness?: AgentHarness;
  plugins?: PluginRegistry;
  faultHooks?: ExecutionFaultHooks;
  /** For environments without limits of their own. */
  limits?: EnvironmentLimitDefaults;
}) {
  return new Worker(
    options.queueName ?? queueName,
    (job) => processOperationJob(
      options.database,
      options.workerId,
      options.leaseMs,
      job,
      options.heartbeatMs ?? Math.max(100, Math.floor(options.leaseMs / 3)),
      options.attemptTimeoutMs ?? 60_000,
      options.harness,
      options.faultHooks,
      {},
      options.limits,
      options.plugins,
    ),
    {
      connection: options.connection,
      concurrency: options.concurrency,
      lockDuration: options.leaseMs,
    },
  );
}
