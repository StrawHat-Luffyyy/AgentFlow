import { randomUUID } from "node:crypto";
import { type Database, type Transaction, withTenantTransaction } from "@agentflow/db";
import { type ApprovalDecision, type WorkflowDefinition, workflowDefinitionSchema } from "@agentflow/shared";
import { asTenant, assertRunOwned, materializeStep, nextEventSequence, type TenantScope } from "./core.js";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import { getRun } from "./runs.js";
import { decisionBlocks } from "./separation.js";

/** Adds to each pending approval why `viewerId` may not decide it, or null. */
async function withDecisionBlocks<Row extends { status: string; startedBy: string | null }>(
  transaction: Transaction, tenant: TenantScope, viewerId: string, approvals: Row[],
) {
  const pending = approvals.filter((approval) => approval.status === "PENDING");
  const blocked = pending.length === 0 ? () => null
    : await decisionBlocks(transaction, tenant, viewerId, [...new Set(pending.map((approval) => approval.startedBy))]);
  return approvals.map(({ startedBy, ...approval }) =>
    ({ ...approval, decisionBlocked: approval.status === "PENDING" ? blocked(startedBy) : null }));
}

export const getRunApprovals = asTenant(async (database, tenant, runId: string, viewerId: string) => {
  await assertRunOwned(database, tenant, runId);
  const approvals = await database.query<{ status: string; startedBy: string | null }>(
    `SELECT id, run_id AS "runId", step_id AS "stepId", generation, status,
       proposal_json AS proposal, proposal_hash AS "proposalHash",
       payload_json AS payload, payload_hash AS "payloadHash",
       reviewer_role AS "reviewerRole", expires_at AS "expiresAt",
       decision, decision_at AS "decisionAt", decided_by AS "decidedBy",
       decided_role AS "decidedRole", decision_request_id AS "decisionRequestId",
       created_at AS "createdAt",
       (SELECT started_by FROM workflow_runs wr WHERE wr.id = approvals.run_id) AS "startedBy"
     FROM approvals WHERE run_id = $1 ORDER BY approvals.created_at, id`,
    [runId],
  );
  return withDecisionBlocks(database, tenant, viewerId, approvals.rows);
});

export const listPendingApprovals = asTenant(async (
  database,
  tenant,
  options: { roles: readonly string[]; viewerId: string; runId?: string },
) => {
  const approvals = await database.query<{ status: string; startedBy: string | null }>(
    `SELECT a.id, a.run_id AS "runId", a.step_id AS "stepId", a.generation, a.status,
       a.proposal_json AS proposal, a.proposal_hash AS "proposalHash",
       a.payload_json AS payload, a.payload_hash AS "payloadHash",
       a.reviewer_role AS "reviewerRole", a.expires_at AS "expiresAt",
       a.decision, a.decision_at AS "decisionAt", a.decided_by AS "decidedBy",
       a.decided_role AS "decidedRole", a.decision_request_id AS "decisionRequestId",
       a.created_at AS "createdAt", wr.started_by AS "startedBy"
     FROM approvals a JOIN workflow_runs wr ON wr.id = a.run_id
     WHERE a.status = 'PENDING' AND a.expires_at > now()
       AND a.reviewer_role = ANY($2::text[]) AND a.environment_id = $1
       AND ($3::uuid IS NULL OR a.run_id = $3)
     ORDER BY a.created_at, a.id`,
    [tenant.environmentId, [...options.roles], options.runId ?? null],
  );
  return withDecisionBlocks(database, tenant, options.viewerId, approvals.rows);
});

/** The role an approval needs; 404s for another tenant's approval. */
export const getApprovalReviewerRole = asTenant(async (database, tenant, approvalId: string): Promise<string> => {
  const approval = await database.query<{ reviewer_role: string }>(
    "SELECT reviewer_role FROM approvals WHERE id = $1 AND environment_id = $2",
    [approvalId, tenant.environmentId],
  );
  const row = approval.rows[0];
  if (!row) throw new NotFoundError("Approval not found");
  return row.reviewer_role;
});

export async function decideApproval(
  database: Database,
  tenant: TenantScope,
  approvalId: string,
  decision: ApprovalDecision,
  reviewer: { id: string; role: string },
) {
  const outcome = await withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const target = await transaction.query<{
      run_id: string;
      started_by: string | null;
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      state_revision: number;
      current_checkpoint_id: string;
      workflow_version_id: string;
      definition_json: WorkflowDefinition;
      step_id: string;
      position: number;
      max_attempts: number;
      retry_initial_ms: number;
      retry_multiplier: number;
      retry_cap_ms: number;
    }>(
      `SELECT wr.id AS run_id, wr.started_by, wr.lifecycle, wr.control,
         (wr.deadline_at > a.created_at) AS deadline_valid, wr.state_revision,
         wr.current_checkpoint_id, wr.workflow_version_id, wv.definition_json,
         a.step_id, ws.position, ws.max_attempts, ws.retry_initial_ms,
         ws.retry_multiplier, ws.retry_cap_ms
       FROM approvals a
       JOIN workflow_runs wr ON wr.id = a.run_id
       JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
       JOIN workflow_steps ws ON ws.id = a.step_id
       WHERE a.id = $1 AND a.environment_id = $2
       FOR UPDATE OF wr`,
      [approvalId, tenant.environmentId],
    );
    const run = target.rows[0];
    if (!run) throw new NotFoundError("Approval not found");

    const replay = await transaction.query<{
      id: string;
      decision: string | null;
      proposal_hash: string;
      payload_hash: string;
      decided_by: string | null;
      decided_role: string | null;
    }>(
      `SELECT id, decision, proposal_hash, payload_hash, decided_by, decided_role
       FROM approvals WHERE decision_request_id = $1 FOR UPDATE`,
      [decision.decisionRequestId],
    );
    const replayRow = replay.rows[0];
    if (replayRow) {
      if (
        replayRow.id !== approvalId ||
        replayRow.decision !== decision.decision ||
        replayRow.proposal_hash !== decision.proposalHash ||
        replayRow.payload_hash !== decision.payloadHash ||
        replayRow.decided_by !== reviewer.id ||
        replayRow.decided_role !== reviewer.role
      ) {
        throw new ConflictError("Decision request ID is already bound to a different decision");
      }
      return { kind: "accepted" as const, runId: run.run_id, replayed: true };
    }

    const approvalResult = await transaction.query<{
      status: string;
      proposal_hash: string;
      payload_hash: string;
      payload_json: Record<string, unknown>;
      reviewer_role: string;
      unexpired: boolean;
    }>(
      `SELECT status, proposal_hash, payload_hash, payload_json, reviewer_role,
         (expires_at > now()) AS unexpired
       FROM approvals WHERE id = $1 FOR UPDATE`,
      [approvalId],
    );
    const approval = approvalResult.rows[0]!;
    if (run.lifecycle !== "OPEN") throw new ConflictError("Terminal run cannot accept approval decisions");
    if (approval.status !== "PENDING") throw new ConflictError("Approval has already been resolved");
    if (approval.reviewer_role !== reviewer.role) {
      throw new ConflictError("Reviewer role is not authorized for this approval");
    }
    const blocked = (await decisionBlocks(transaction, tenant, reviewer.id, [run.started_by]))(run.started_by);
    if (blocked) throw new ForbiddenError(blocked);
    if (
      approval.proposal_hash !== decision.proposalHash ||
      approval.payload_hash !== decision.payloadHash
    ) {
      throw new ConflictError("Approval hashes do not match the persisted proposal and payload");
    }
    if (!run.deadline_valid) {
      const failure = { code: "RUN_DEADLINE_EXCEEDED" };
      await transaction.query(
        "UPDATE approvals SET status = 'CANCELLED', decision_at = now() WHERE id = $1",
        [approvalId],
      );
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2 AND status = 'WAITING_APPROVAL'`,
        [JSON.stringify(failure), run.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'TIMED_OUT', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), run.run_id],
      );
      const sequence = await nextEventSequence(transaction, run.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'RUN_TIMED_OUT', $5::jsonb)`,
        [randomUUID(), run.run_id, sequence, run.step_id, JSON.stringify(failure)],
      );
      return { kind: "timedOut" as const };
    }
    if (!approval.unexpired) {
      const failure = { code: "APPROVAL_EXPIRED", approvalId };
      await transaction.query(
        "UPDATE approvals SET status = 'EXPIRED', decision_at = now() WHERE id = $1",
        [approvalId],
      );
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2 AND status = 'WAITING_APPROVAL'`,
        [JSON.stringify(failure), run.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), run.run_id],
      );
      const sequence = await nextEventSequence(transaction, run.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'APPROVAL_EXPIRED', $5::jsonb)`,
        [randomUUID(), run.run_id, sequence, run.step_id, JSON.stringify(failure)],
      );
      return { kind: "expired" as const };
    }

    const approvalStatus = decision.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    await transaction.query(
      `UPDATE approvals SET status = $1, decision = $2, decision_at = now(),
         decided_by = $3, decided_role = $4, decision_request_id = $5
       WHERE id = $6`,
      [approvalStatus, decision.decision, reviewer.id, reviewer.role, decision.decisionRequestId, approvalId],
    );

    if (decision.decision === "REJECT") {
      const failure = { code: "APPROVAL_REJECTED", approvalId, reviewerId: reviewer.id };
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2`,
        [JSON.stringify(failure), run.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), run.run_id],
      );
      const sequence = await nextEventSequence(transaction, run.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'APPROVAL_REJECTED', $5::jsonb)`,
        [randomUUID(), run.run_id, sequence, run.step_id, JSON.stringify(failure)],
      );
      return { kind: "accepted" as const, runId: run.run_id, replayed: false };
    }

    await transaction.query(
      `UPDATE workflow_steps SET status = 'SUCCEEDED', accepted_output_json = $1::jsonb,
         completed_at = now(), failure_json = NULL WHERE id = $2`,
      [JSON.stringify(approval.payload_json), run.step_id],
    );
    const definition = workflowDefinitionSchema.parse(run.definition_json);
    const nextDefinition = definition.steps[run.position + 1];
    let successorId: string | null = null;
    let successorApprovalId: string | null = null;
    if (nextDefinition) {
      const successor = await materializeStep(transaction, {
        runId: run.run_id,
        workflowVersionId: run.workflow_version_id,
        position: run.position + 1,
        definition: nextDefinition,
        stepInput: approval.payload_json,
        policy: {
          maxAttempts: run.max_attempts,
          initialBackoffMs: run.retry_initial_ms,
          multiplier: run.retry_multiplier,
          maxBackoffMs: run.retry_cap_ms,
        },
        control: run.control,
      });
      successorId = successor.stepId;
      successorApprovalId = successor.approvalId;
    }

    // The execution deadline does not run while a person decides (R-13): give the wait back.
    await transaction.query(
      `UPDATE workflow_runs wr
       SET deadline_at = wr.deadline_at + wait.ms * interval '1 millisecond',
         approval_wait_ms = wr.approval_wait_ms + wait.ms
       FROM (SELECT floor(EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::bigint AS ms
             FROM approvals WHERE id = $2) wait
       WHERE wr.id = $1`,
      [run.run_id, approvalId],
    );

    const checkpointId = randomUUID();
    const revision = run.state_revision + 1;
    await transaction.query(
      `INSERT INTO checkpoints
         (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, 'APPROVAL_APPROVED', $7::jsonb)`,
      [
        checkpointId,
        run.run_id,
        revision,
        run.current_checkpoint_id,
        run.workflow_version_id,
        nextDefinition?.key ?? null,
        JSON.stringify({ approvalId, reviewerId: reviewer.id, successorId, successorApprovalId }),
      ],
    );
    if (nextDefinition) {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           wait_reason = $3 WHERE id = $4`,
        [checkpointId, revision, successorApprovalId ? "APPROVAL" : "NONE", run.run_id],
      );
    } else {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           lifecycle = 'SUCCEEDED', wait_reason = 'NONE', finished_at = now()
         WHERE id = $3`,
        [checkpointId, revision, run.run_id],
      );
    }
    const sequence = await nextEventSequence(transaction, run.run_id);
    await transaction.query(
      `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
       VALUES ($1, $2, $3, $4, 'APPROVAL_APPROVED', $5::jsonb)`,
      [
        randomUUID(),
        run.run_id,
        sequence,
        run.step_id,
        JSON.stringify({ approvalId, reviewerId: reviewer.id, checkpointId, successorId }),
      ],
    );
    return { kind: "accepted" as const, runId: run.run_id, replayed: false };
  });

  if (outcome.kind === "expired") throw new ConflictError("Approval has expired");
  if (outcome.kind === "timedOut") throw new ConflictError("Run deadline has expired");
  return {
    replayed: outcome.replayed,
    run: await getRun(database, tenant, outcome.runId),
    approvals: await getRunApprovals(database, tenant, outcome.runId, reviewer.id),
  };
}
