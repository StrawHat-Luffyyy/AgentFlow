import { createHash, randomUUID } from "node:crypto";
import { type Database, type Transaction, withTransaction, withTenantTransaction } from "@agentflow/db";
import { type ReconciliationDecision, type WorkflowDefinition, workflowDefinitionSchema } from "@agentflow/shared";
import type { ClaimedOperation } from "./claims.js";
import {
  asTenant,
  assertRunOwned,
  type ExecutionFaultHooks,
  hash,
  materializeStep,
  nextEventSequence,
  type TenantScope,
} from "./core.js";
import {
  ConflictError,
  NotFoundError,
  PermanentOperationError,
  RetryableOperationError,
  UnknownEffectError,
  WriteNotSentError,
} from "./errors.js";
import { assertFence, claimedSettlement, claimedWork, fenceColumnsSql, lockClaim, type FenceRow } from "./fence.js";
import { cancelLockedOperation, commitFailure, type OperationFailure } from "./failure.js";
import { loadRun } from "./runs.js";

export const getRunToolExecutions = asTenant(async (database, tenant, runId: string) => {
  await assertRunOwned(database, tenant, runId);
  const executions = await database.query(
    `SELECT te.id, te.run_id AS "runId", te.step_id AS "stepId",
       te.attempt_id AS "attemptId", te.effect_ordinal AS "effectOrdinal",
       te.tool_name AS "toolName", te.tool_version AS "toolVersion",
       te.effect_class AS "effectClass", te.request_hash AS "requestHash",
       te.idempotency_record_id AS "idempotencyRecordId",
       ir.idempotency_key AS "idempotencyKey", ir.status AS "idempotencyStatus",
       te.invocation_status AS "invocationStatus", te.receiver_id AS "receiverId",
       te.receipt_json AS receipt, te.sent_at AS "sentAt",
       te.completed_at AS "completedAt", te.created_at AS "createdAt"
     FROM tool_executions te
     JOIN idempotency_records ir ON ir.id = te.idempotency_record_id
     WHERE te.run_id = $1 ORDER BY te.created_at, te.id`,
    [runId],
  );
  return executions.rows;
});

export async function reconcileToolExecution(
  database: Database,
  tenant: TenantScope,
  toolExecutionId: string,
  decision: ReconciliationDecision,
  reconciledBy: string,
) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const locked = await transaction.query<{
      run_id: string;
      lifecycle: string;
      control: string;
      wait_reason: string;
      state_revision: number;
      current_checkpoint_id: string;
      workflow_version_id: string;
      definition_json: WorkflowDefinition;
      step_id: string;
      position: number;
      step_status: string;
      kind: string;
      idempotency_record_id: string;
      invocation_status: string;
      max_attempts: number;
      retry_initial_ms: number;
      retry_multiplier: number;
      retry_cap_ms: number;
    }>(
      `SELECT wr.id AS run_id, wr.lifecycle, wr.control, wr.wait_reason,
         wr.state_revision, wr.current_checkpoint_id, wr.workflow_version_id,
         wv.definition_json, ws.id AS step_id, ws.position, ws.status AS step_status, ws.kind,
         ws.max_attempts, ws.retry_initial_ms, ws.retry_multiplier, ws.retry_cap_ms,
         te.idempotency_record_id, te.invocation_status
       FROM tool_executions te
       JOIN workflow_steps ws ON ws.id = te.step_id
       JOIN workflow_runs wr ON wr.id = ws.run_id
       JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
       WHERE te.id = $1 AND te.environment_id = $2 FOR UPDATE OF wr`,
      [toolExecutionId, tenant.environmentId],
    );
    const row = locked.rows[0];
    if (!row) throw new NotFoundError("Tool execution not found");
    if (
      row.lifecycle !== "OPEN" || row.wait_reason !== "RECONCILIATION" ||
      row.step_status !== "UNKNOWN" || row.invocation_status !== "UNKNOWN"
    ) {
      throw new ConflictError("Tool execution is not awaiting reconciliation");
    }
    await transaction.query("SELECT 1 FROM workflow_steps WHERE id = $1 FOR UPDATE", [row.step_id]);
    await transaction.query("SELECT 1 FROM idempotency_records WHERE id = $1 FOR UPDATE", [row.idempotency_record_id]);
    await transaction.query("SELECT 1 FROM tool_executions WHERE id = $1 FOR UPDATE", [toolExecutionId]);

    if (decision.resolution === "FAIL_FINAL") {
      const failure = { code: "EFFECT_RECONCILED_FAILED", toolExecutionId };
      await transaction.query(
        `UPDATE tool_executions SET invocation_status = 'FAILED', completed_at = now()
         WHERE id = $1`,
        [toolExecutionId],
      );
      await transaction.query(
        `UPDATE idempotency_records SET status = 'FAILED_FINAL', updated_at = now()
         WHERE id = $1`,
        [row.idempotency_record_id],
      );
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2`,
        [JSON.stringify(failure), row.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), row.run_id],
      );
      const sequence = await nextEventSequence(transaction, row.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'EFFECT_RECONCILED_FAILED', $5::jsonb)`,
        [randomUUID(), row.run_id, sequence, row.step_id, JSON.stringify({ ...failure, reconciledBy })],
      );
      return loadRun(transaction, row.run_id);
    }

    // The next step expects what a remote step's worker would have returned, not AgentFlow's own receipt.
    const output = row.kind === "REMOTE" ? decision.receipt! : {
      published: true,
      receiverId: decision.receiverId!,
      receipt: decision.receipt!,
      reconciled: true,
    };
    await transaction.query(
      `UPDATE tool_executions SET invocation_status = 'SUCCEEDED', receiver_id = $1,
         receipt_json = $2::jsonb, completed_at = now() WHERE id = $3`,
      [decision.receiverId, JSON.stringify(decision.receipt), toolExecutionId],
    );
    await transaction.query(
      `UPDATE idempotency_records SET status = 'SUCCEEDED', result_json = $1::jsonb,
         receipt_json = $2::jsonb, updated_at = now() WHERE id = $3`,
      [JSON.stringify(output), JSON.stringify(decision.receipt), row.idempotency_record_id],
    );
    await transaction.query(
      `UPDATE workflow_steps SET status = 'SUCCEEDED', accepted_output_json = $1::jsonb,
         completed_at = now(), failure_json = NULL WHERE id = $2`,
      [JSON.stringify(output), row.step_id],
    );

    const definition = workflowDefinitionSchema.parse(row.definition_json);
    const nextDefinition = definition.steps[row.position + 1];
    let successorId: string | null = null;
    let successorApprovalId: string | null = null;
    if (nextDefinition) {
      const successor = await materializeStep(transaction, {
        runId: row.run_id,
        workflowVersionId: row.workflow_version_id,
        position: row.position + 1,
        definition: nextDefinition,
        stepInput: output,
        policy: {
          maxAttempts: row.max_attempts,
          initialBackoffMs: row.retry_initial_ms,
          multiplier: row.retry_multiplier,
          maxBackoffMs: row.retry_cap_ms,
        },
        control: row.control,
      });
      successorId = successor.stepId;
      successorApprovalId = successor.approvalId;
    }
    const checkpointId = randomUUID();
    const revision = row.state_revision + 1;
    await transaction.query(
      `INSERT INTO checkpoints
         (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, 'EFFECT_RECONCILED_SUCCEEDED', $7::jsonb)`,
      [
        checkpointId,
        row.run_id,
        revision,
        row.current_checkpoint_id,
        row.workflow_version_id,
        nextDefinition?.key ?? null,
        JSON.stringify({ toolExecutionId, receiverId: decision.receiverId, successorId }),
      ],
    );
    if (nextDefinition) {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           wait_reason = $3 WHERE id = $4`,
        [checkpointId, revision, successorApprovalId ? "APPROVAL" : "NONE", row.run_id],
      );
    } else {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           lifecycle = 'SUCCEEDED', wait_reason = 'NONE', finished_at = now()
         WHERE id = $3`,
        [checkpointId, revision, row.run_id],
      );
    }
    const sequence = await nextEventSequence(transaction, row.run_id);
    await transaction.query(
      `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
       VALUES ($1, $2, $3, $4, 'EFFECT_RECONCILED_SUCCEEDED', $5::jsonb)`,
      [
        randomUUID(),
        row.run_id,
        sequence,
        row.step_id,
        JSON.stringify({ toolExecutionId, receiverId: decision.receiverId, checkpointId, successorId, reconciledBy }),
      ],
    );
    return loadRun(transaction, row.run_id);
  });
}

export interface PreparedToolExecution {
  toolExecutionId: string;
  idempotencyRecordId: string;
  key: string;
  requestHash: string;
  effectClass: string;
  receiverNamespace: string;
}

const controlledPublicationNamespace = "controlled-publication-v1";

export async function prepareToolExecution(
  database: Database,
  operation: ClaimedOperation,
): Promise<PreparedToolExecution> {
  if (operation.kind !== "TOOL") throw new ConflictError("Operation is not a tool step");
  return withTransaction(database, (transaction) =>
    beginExternalWrite(transaction, operation, { namespace: controlledPublicationNamespace, account: "controlled" }));
}

/** The same for every attempt at a step, so a receiver can recognise a repeated write. */
export const stepIdempotencyKey = (step: { runId: string; operationId: string }) => `agentflow:${step.runId}:${step.operationId}:0`;

/** Records, before anything is sent, that this attempt may write. From here on its loss leaves the outcome unknown. */
export async function beginExternalWrite(
  transaction: Transaction,
  operation: ClaimedOperation,
  receiver: { namespace: string; account: string },
): Promise<PreparedToolExecution> {
  await lockClaim(transaction, operation, claimedWork, "Tool invocation");

  const requestHash = hash(operation.input);
  const key = stepIdempotencyKey(operation);
  const scope = `run:${operation.runId}`;
  const recordId = randomUUID();
  await transaction.query(
    `INSERT INTO idempotency_records
       (id, run_id, operation_id, effect_ordinal, scope, tool_namespace,
        idempotency_key, request_hash, status, receiver_account, retention_until)
     VALUES ($1, $2, $3, 0, $4, $5, $6, $7, 'PREPARED', $8,
       now() + interval '30 days')
     ON CONFLICT (operation_id, effect_ordinal) DO NOTHING`,
    [recordId, operation.runId, operation.operationId, scope, receiver.namespace, key, requestHash, receiver.account],
  );
  const recordResult = await transaction.query<{
    id: string;
    request_hash: string;
    idempotency_key: string;
    tool_namespace: string;
    status: string;
  }>(
    `SELECT id, request_hash, idempotency_key, tool_namespace, status
     FROM idempotency_records WHERE operation_id = $1 AND effect_ordinal = 0
     FOR UPDATE`,
    [operation.operationId],
  );
  const record = recordResult.rows[0]!;
  if (
    record.request_hash !== requestHash || record.idempotency_key !== key ||
    record.tool_namespace !== receiver.namespace
  ) {
    throw new ConflictError("Stable tool identity is bound to different request data");
  }
  if (record.status === "SUCCEEDED" || record.status === "FAILED_FINAL" || record.status === "UNKNOWN") {
    throw new ConflictError(`Tool identity is already ${record.status}`);
  }
  if (operation.effectClass === "UNSAFE_WRITE" && record.status === "IN_FLIGHT") {
    const prior = await transaction.query(
      "SELECT 1 FROM tool_executions WHERE idempotency_record_id = $1 AND attempt_id <> $2 LIMIT 1",
      [record.id, operation.attemptId],
    );
    if (prior.rowCount !== 0) {
      throw new ConflictError("Unsafe tool outcome must be reconciled before another send");
    }
  }

  const toolExecutionId = randomUUID();
  await transaction.query(
    `INSERT INTO tool_executions
       (id, run_id, step_id, attempt_id, effect_ordinal, tool_name, tool_version,
        effect_class, request_hash, idempotency_record_id, invocation_status)
     VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, 'PREPARED')
     ON CONFLICT (attempt_id, effect_ordinal) DO NOTHING`,
    [
      toolExecutionId,
      operation.runId,
      operation.operationId,
      operation.attemptId,
      operation.handler,
      operation.toolVersion,
      operation.effectClass,
      requestHash,
      record.id,
    ],
  );
  const execution = await transaction.query<{ id: string; request_hash: string; invocation_status: string }>(
    `SELECT id, request_hash, invocation_status FROM tool_executions
     WHERE attempt_id = $1 AND effect_ordinal = 0 FOR UPDATE`,
    [operation.attemptId],
  );
  const executionRow = execution.rows[0]!;
  if (executionRow.request_hash !== requestHash || executionRow.invocation_status !== "PREPARED") {
    throw new ConflictError("Tool attempt has already left its prepared state");
  }
  await transaction.query(
    `UPDATE idempotency_records SET status = 'IN_FLIGHT',
       first_sent_at = COALESCE(first_sent_at, now()), updated_at = now()
     WHERE id = $1`,
    [record.id],
  );
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = 'IN_FLIGHT', sent_at = now()
     WHERE id = $1`,
    [executionRow.id],
  );
  return {
    toolExecutionId: executionRow.id,
    idempotencyRecordId: record.id,
    key,
    requestHash,
    effectClass: operation.effectClass,
    receiverNamespace: receiver.namespace,
  };
}

export async function publishToControlledReceiver(
  database: Database,
  intent: PreparedToolExecution,
  payload: Record<string, unknown>,
) {
  if (hash(payload) !== intent.requestHash) {
    throw new ConflictError("Receiver payload does not match the prepared tool request");
  }
  return withTransaction(database, async (transaction) => {
    const receiverId = randomUUID();
    const receipt = { receiverId, status: "ACCEPTED" };
    const idempotencyKey = intent.effectClass === "RECEIVER_IDEMPOTENT_WRITE" ? intent.key : null;
    if (idempotencyKey) {
      await transaction.query(
        `INSERT INTO controlled_publication_effects
           (id, receiver_namespace, idempotency_key, request_hash, payload_json, receipt_json)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
         ON CONFLICT (receiver_namespace, idempotency_key)
           WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [
          receiverId,
          intent.receiverNamespace,
          idempotencyKey,
          intent.requestHash,
          JSON.stringify(payload),
          JSON.stringify(receipt),
        ],
      );
      const persisted = await transaction.query<{
        id: string;
        request_hash: string;
        receipt_json: Record<string, unknown>;
      }>(
        `SELECT id, request_hash, receipt_json FROM controlled_publication_effects
         WHERE receiver_namespace = $1 AND idempotency_key = $2 FOR UPDATE`,
        [intent.receiverNamespace, idempotencyKey],
      );
      const row = persisted.rows[0]!;
      if (row.request_hash !== intent.requestHash) {
        throw new ConflictError("Receiver idempotency key is bound to a different request");
      }
      return { receiverId: row.id, receipt: row.receipt_json, replayed: row.id !== receiverId };
    }

    await transaction.query(
      `INSERT INTO controlled_publication_effects
         (id, receiver_namespace, idempotency_key, request_hash, payload_json, receipt_json)
       VALUES ($1, $2, NULL, $3, $4::jsonb, $5::jsonb)`,
      [receiverId, intent.receiverNamespace, intent.requestHash, JSON.stringify(payload), JSON.stringify(receipt)],
    );
    return { receiverId, receipt, replayed: false };
  });
}

/** The step before must be an approval of exactly what this one is about to send. */
async function assertApprovedPayload(database: Database, operation: ClaimedOperation): Promise<void> {
  const approval = await database.query(
    `SELECT 1
     FROM approvals a
     JOIN workflow_steps approval_step ON approval_step.id = a.step_id
     WHERE a.run_id = $1 AND a.status = 'APPROVED'
       AND approval_step.position = $2 - 1
       AND approval_step.status = 'SUCCEEDED'
       AND a.payload_hash = $3
     LIMIT 1`,
    [operation.runId, operation.position, hash(operation.input)],
  );
  if (approval.rowCount !== 1) {
    throw new PermanentOperationError("Publication is not bound to an approved payload", "PUBLICATION_NOT_APPROVED");
  }
}

/** A write to a system of someone else's, made by code outside the runtime. */
export interface ExternalWrite {
  /** Names the receiver in the journal. */
  namespace: string;
  version: string;
  effectClass: "RECEIVER_IDEMPOTENT_WRITE" | "UNSAFE_WRITE";
  requiresApproval: boolean;
  send: (idempotencyKey: string) => Promise<{ receiverId: string; receipt: Record<string, unknown>; replayed?: boolean }>;
}

/**
 * Makes one external write. It is journalled as in flight before `send`, so a crash leaves a trace.
 * After an error an idempotent write is repeated under the same key. An unsafe one becomes UNKNOWN,
 * unless `send` says with WriteNotSentError that nothing left.
 */
export async function executeExternalWrite(
  database: Database,
  operation: ClaimedOperation,
  write: ExternalWrite,
  signal: AbortSignal,
  faultHooks?: ExecutionFaultHooks,
): Promise<Record<string, unknown>> {
  // The version of the workflow was published against another contract than the code now has.
  if (operation.effectClass !== write.effectClass || operation.toolVersion !== write.version) {
    throw new PermanentOperationError(
      `Step expects ${operation.handler} version ${operation.toolVersion} as ${operation.effectClass}, but version ${write.version} as ${write.effectClass} is installed`,
      "TOOL_CONTRACT_MISMATCH",
    );
  }
  if (write.requiresApproval) await assertApprovedPayload(database, operation);
  signal.throwIfAborted();
  const intent = await withTransaction(database, (transaction) =>
    beginExternalWrite(transaction, operation, { namespace: write.namespace, account: "plugin" }));
  try {
    const { receiverId, receipt, replayed } = await untilAborted(write.send(intent.key), signal);
    await faultHooks?.hit("after-receiver-commit", operation);
    if (typeof receiverId !== "string" || !receiverId || receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) {
      throw new Error("The write returned no receiver id or receipt");
    }
    return { published: true, receiverId, receipt, receiverReplayed: replayed ?? false };
  } catch (error) {
    if (error instanceof WriteNotSentError) throw error;
    const message = `${operation.handler}: ${error instanceof Error ? error.message : String(error)}`;
    if (write.effectClass === "UNSAFE_WRITE") throw new UnknownEffectError(message, error);
    if (error instanceof PermanentOperationError) throw error;
    if (error instanceof RetryableOperationError) throw error;
    throw new RetryableOperationError(message, "RECEIVER_UNAVAILABLE");
  }
}

/** Rejects when the signal aborts, whether or not the work reacts to it. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      stop = () => reject(signal.reason as Error);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    })]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
  }
}

/** Fails an attempt whose write was not sent. */
export async function settleUnsentWrite(database: Database, operation: ClaimedOperation, error: WriteNotSentError) {
  return withTransaction(database, (transaction) => commitUnsentWrite(transaction, operation, {
    code: "WRITE_NOT_SENT",
    errorClass: error.retryable ? "TRANSIENT" : "PERMANENT",
    message: error.message.slice(0, 1_000),
    retryable: error.retryable,
  }));
}

/** Commits a failure that leaves no unsafe write in doubt: this attempt made none. */
export async function commitUnsentWrite(transaction: Transaction, operation: ClaimedOperation, failure: OperationFailure) {
  // An idempotent write is safe to repeat, and an earlier attempt may have made it, so nothing is known there.
  if (operation.effectClass === "UNSAFE_WRITE") {
    await lockClaim(transaction, operation, claimedSettlement, "Failure");
    await settleWrite(transaction, operation, "FAILED");
  }
  const settlement = await commitFailure(transaction, operation, failure);
  if (!settlement.retryScheduled) {
    await transaction.query(
      "UPDATE idempotency_records SET status = 'FAILED_FINAL', updated_at = now() WHERE operation_id = $1 AND status = 'PREPARED'",
      [operation.operationId]);
  }
  return settlement;
}

/** Settles the write of an attempt whose outcome the worker knows. FAILED means nothing was written, so a retry may write. */
export async function settleWrite(transaction: Transaction, attempt: ClaimedOperation, outcome: "SUCCEEDED" | "FAILED", output?: Record<string, unknown>) {
  // What a customer's worker returned is the only receipt there is.
  const receipt = output === undefined ? null : JSON.stringify(output);
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = $2, receipt_json = $3::jsonb, completed_at = now()
     WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`, [attempt.attemptId, outcome, receipt]);
  await transaction.query(
    `UPDATE idempotency_records SET status = $2, result_json = $3::jsonb, receipt_json = $3::jsonb, updated_at = now()
     WHERE operation_id = $1 AND status = 'IN_FLIGHT'`, [attempt.operationId, outcome === "SUCCEEDED" ? "SUCCEEDED" : "PREPARED", receipt]);
}

export async function executeToolOperation(
  database: Database,
  operation: ClaimedOperation,
  faultHooks?: ExecutionFaultHooks,
): Promise<Record<string, unknown>> {
  if (operation.handler !== "publish-report" && operation.handler !== "publish-approved-report") {
    throw new PermanentOperationError(`Unsupported tool handler: ${operation.handler}`);
  }
  if (operation.handler === "publish-approved-report") {
    const report = operation.input.report;
    const publication = operation.input.publication;
    const sourceSet = operation.input.sourceSet;
    const binding = operation.input.approvalBinding;
    if (
      report === null || typeof report !== "object" || Array.isArray(report) ||
      publication === null || typeof publication !== "object" || Array.isArray(publication) ||
      sourceSet === null || typeof sourceSet !== "object" || Array.isArray(sourceSet) ||
      binding === null || typeof binding !== "object" || Array.isArray(binding)
    ) {
      throw new PermanentOperationError("Approved publication payload is malformed", "INVALID_PUBLICATION_BINDING");
    }
    const typedReport = report as Record<string, unknown>;
    const typedPublication = publication as Record<string, unknown>;
    const typedSourceSet = sourceSet as Record<string, unknown>;
    const typedBinding = binding as Record<string, unknown>;
    const reportContent = typedReport.content;
    const reportHash = typedReport.sha256;
    const publicationTarget = typedPublication.target;
    const corpusHash = typedSourceSet.corpusHash;
    if (
      typeof reportContent !== "string" || typeof reportHash !== "string" ||
      createHash("sha256").update(reportContent, "utf8").digest("hex") !== reportHash ||
      typedBinding.reportHash !== reportHash ||
      typedBinding.publicationTarget !== publicationTarget ||
      typedBinding.corpusHash !== corpusHash ||
      typedBinding.bindingHash !== hash({ reportHash, publicationTarget, corpusHash })
    ) {
      throw new PermanentOperationError("Publication binding does not match report, target, and corpus", "INVALID_PUBLICATION_BINDING");
    }
    await assertApprovedPayload(database, operation);
  }
  const intent = await prepareToolExecution(database, operation);
  let result: Awaited<ReturnType<typeof publishToControlledReceiver>>;
  try {
    result = await publishToControlledReceiver(database, intent, operation.input);
    await faultHooks?.hit("after-receiver-commit", operation);
  } catch (error) {
    if (error instanceof ConflictError) {
      throw new PermanentOperationError(error.message, "TOOL_IDENTITY_CONFLICT");
    }
    if (operation.effectClass === "UNSAFE_WRITE" || operation.effectClass === "RECONCILIABLE_WRITE") {
      throw new UnknownEffectError("Receiver outcome is ambiguous", error);
    }
    throw new RetryableOperationError("Receiver request did not produce a confirmed result", "RECEIVER_UNAVAILABLE");
  }
  return {
    published: true,
    receiverId: result.receiverId,
    receipt: result.receipt,
    receiverReplayed: result.replayed,
  };
}

export async function settleUnknownToolOutcome(
  database: Database,
  operation: ClaimedOperation,
  error: UnknownEffectError,
) {
  return withTransaction(database, (transaction) => commitUnknownEffect(transaction, operation, error.message));
}

/** Parks the run until someone settles the write, in the caller's transaction under the lease fence. */
export async function commitUnknownEffect(transaction: Transaction, operation: ClaimedOperation, message: string) {
  const locked = await transaction.query<FenceRow>(
    `SELECT ${fenceColumnsSql}
     FROM workflow_runs wr JOIN workflow_steps ws ON ws.run_id = wr.id
     WHERE wr.id = $1 AND ws.id = $2 FOR UPDATE OF wr, ws`,
    [operation.runId, operation.operationId],
  );
  const row = locked.rows[0];
  assertFence(row, operation, claimedSettlement, "Unknown tool outcome");
  if (row.control === "CANCEL_REQUESTED") {
    return cancelLockedOperation(transaction, operation);
  }
  const failure = {
    code: "EFFECT_OUTCOME_UNKNOWN",
    effectClass: operation.effectClass,
    message: message.slice(0, 1_000),
  };
  await transaction.query(
    `UPDATE step_attempts SET status = 'FAILED', finished_at = now(),
       error_class = 'TIMEOUT', retryable = false, error_json = $1::jsonb
     WHERE id = $2 AND status = 'RUNNING'`,
    [JSON.stringify(failure), operation.attemptId],
  );
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
     WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`,
    [operation.attemptId],
  );
  await transaction.query(
    `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
     WHERE operation_id = $1 AND status = 'IN_FLIGHT'`,
    [operation.operationId],
  );
  await transaction.query(
    `UPDATE workflow_steps SET status = 'UNKNOWN', lease_owner = NULL,
       lease_expires_at = NULL, next_attempt_at = NULL, failure_json = $1::jsonb
     WHERE id = $2`,
    [JSON.stringify(failure), operation.operationId],
  );
  if (row.deadline_valid) {
    await transaction.query(
      `UPDATE workflow_runs SET wait_reason = 'RECONCILIATION',
         control = CASE WHEN control = 'PAUSE_REQUESTED' THEN 'PAUSED' ELSE control END
       WHERE id = $1`,
      [operation.runId],
    );
  } else {
    await transaction.query(
      `UPDATE workflow_runs SET lifecycle = 'TIMED_OUT', wait_reason = 'NONE',
         failure_json = jsonb_build_object('code', 'RUN_DEADLINE_EXCEEDED'),
         finished_at = now() WHERE id = $1`,
      [operation.runId],
    );
  }
  const sequence = await nextEventSequence(transaction, operation.runId);
  await transaction.query(
    `INSERT INTO audit_events
       (id, run_id, sequence, step_id, attempt_id, type, payload_json)
     VALUES ($1, $2, $3, $4, $5, 'EFFECT_OUTCOME_UNKNOWN', $6::jsonb)`,
    [
      randomUUID(),
      operation.runId,
      sequence,
      operation.operationId,
      operation.attemptId,
      JSON.stringify(failure),
    ],
  );
  return { unknown: true, timedOut: !row.deadline_valid };
}
