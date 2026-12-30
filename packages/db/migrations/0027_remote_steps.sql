-- Steps that customer workers run (ARCHITECTURE.md, Decision 3).
ALTER TABLE workflow_steps
  DROP CONSTRAINT workflow_steps_kind_check,
  ADD CONSTRAINT workflow_steps_kind_check
    CHECK (kind IN ('DETERMINISTIC', 'APPROVAL', 'TOOL', 'AGENT', 'REMOTE'));

-- The principal that claimed the attempt through the API, and the only one that may settle it.
-- NULL for AgentFlow's own workers.
ALTER TABLE step_attempts ADD COLUMN claimed_by text;

-- A customer worker's claim is a request, so it runs as the tenant's role (migration 0022).
GRANT INSERT ON step_attempts, idempotency_records, tool_executions TO agentflow_tenant;

-- A claim takes the oldest ready step whose handler it names. These steps have no delivery, so
-- this index is their queue. The handler is in it to skip other handlers' steps without reading them.
CREATE INDEX workflow_steps_remote_ready_idx ON workflow_steps (environment_id, created_at, id, handler)
  WHERE status = 'READY' AND kind = 'REMOTE';
