-- Webhooks (ARCHITECTURE.md, Decision 9). Triggers write a delivery for each endpoint that wants an
-- event, in the transaction that makes the change, so no code path can change a run without it.
CREATE TABLE webhook_endpoints (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  url text NOT NULL,
  description text NOT NULL,
  -- Event types. Empty = all, later ones included.
  events text[] NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  -- The secret is derived from the operator's key, this row's id and this number, and never stored.
  -- Its hash shows whether the operator's key is still the one it was derived from.
  secret_version integer NOT NULL DEFAULT 1,
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[a-f0-9]{64}$'),
  -- Until then, deliveries are signed with the secret before this one too.
  previous_secret_until timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT webhook_endpoints_environment_fk FOREIGN KEY (environment_id, org_id)
    REFERENCES environments(id, org_id) ON DELETE RESTRICT
);
CREATE INDEX webhook_endpoints_environment_idx ON webhook_endpoints (environment_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TRIGGER tenant_from_parent BEFORE INSERT ON webhook_endpoints
FOR EACH ROW EXECUTE FUNCTION agentflow_tenant_from_environment();
CREATE TRIGGER tenant_immutable BEFORE UPDATE OF org_id, environment_id ON webhook_endpoints
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_tenant_update();

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  endpoint_id uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE RESTRICT,
  -- Their order, and the cursor of the list.
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  -- The same for every endpoint and every attempt, so that a receiver can tell a repeat.
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  data_json jsonb NOT NULL,
  -- DEAD: every attempt failed. It is sent again only if someone asks.
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SUCCEEDED', 'DEAD')),
  -- Counts every attempt, and tells a sender whether the claim is still its own.
  attempt_count integer NOT NULL DEFAULT 0,
  -- Since the event, or since someone asked for it to be sent again.
  failure_count integer NOT NULL DEFAULT 0,
  -- While an attempt is being made: when to try again if its sender never reports back.
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_status integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (endpoint_id, next_attempt_at) WHERE status = 'PENDING';
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (endpoint_id, sequence DESC);

CREATE FUNCTION agentflow_tenant_from_webhook_endpoint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT org_id, environment_id INTO NEW.org_id, NEW.environment_id FROM webhook_endpoints WHERE id = NEW.endpoint_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tenant_from_parent BEFORE INSERT ON webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION agentflow_tenant_from_webhook_endpoint();
CREATE TRIGGER tenant_immutable BEFORE UPDATE OF org_id, environment_id ON webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_tenant_update();

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['webhook_endpoints', 'webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format($policy$CREATE POLICY tenant ON %I TO agentflow_tenant
      USING (environment_id = (SELECT NULLIF(current_setting('agentflow.environment_id', true), '')::uuid))$policy$, target);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO agentflow_tenant', target);
  END LOOP;
END;
$$;

-- The worker and the scheduler are not limited by the policies, so the environment is compared here.
CREATE FUNCTION agentflow_queue_webhooks(environment uuid, type text, data jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, data_json)
  SELECT endpoint.id, event.id, type, data
  FROM (SELECT gen_random_uuid() AS id) event
  JOIN webhook_endpoints endpoint ON endpoint.environment_id = environment
    AND endpoint.enabled AND endpoint.deleted_at IS NULL
    AND (cardinality(endpoint.events) = 0 OR type = ANY(endpoint.events));
$$;

-- Ids and states only. What a run was given and what it returned stay behind the API.
CREATE FUNCTION agentflow_webhook_run_data(run_id uuid, version_id uuid, public_status text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('runId', run_id, 'workflowId', v.workflow_id, 'workflowVersionId', v.id, 'status', public_status)
  FROM workflow_versions v WHERE v.id = version_id;
$$;

CREATE FUNCTION agentflow_run_webhooks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  status text := CASE WHEN NEW.lifecycle = 'OPEN' THEN 'NEEDS_ATTENTION' ELSE NEW.lifecycle END;
BEGIN
  PERFORM agentflow_queue_webhooks(NEW.environment_id, 'run.' || lower(status),
    agentflow_webhook_run_data(NEW.id, NEW.workflow_version_id, status));
  RETURN NULL;
END;
$$;
CREATE TRIGGER run_webhooks AFTER UPDATE OF lifecycle, wait_reason ON workflow_runs
FOR EACH ROW WHEN (
  (NEW.lifecycle <> 'OPEN' AND OLD.lifecycle IS DISTINCT FROM NEW.lifecycle)
  OR (NEW.lifecycle = 'OPEN' AND NEW.wait_reason = 'RECONCILIATION' AND OLD.wait_reason IS DISTINCT FROM NEW.wait_reason)
) EXECUTE FUNCTION agentflow_run_webhooks();

CREATE FUNCTION agentflow_approval_webhooks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentflow_queue_webhooks(NEW.environment_id, 'approval.requested',
    agentflow_webhook_run_data(NEW.run_id, run.workflow_version_id, 'WAITING_APPROVAL') || jsonb_build_object(
      'approvalId', NEW.id, 'reviewerRole', NEW.reviewer_role,
      'expiresAt', to_char(NEW.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
  FROM workflow_runs run WHERE run.id = NEW.run_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER approval_webhooks AFTER INSERT ON approvals
FOR EACH ROW WHEN (NEW.status = 'PENDING') EXECUTE FUNCTION agentflow_approval_webhooks();
