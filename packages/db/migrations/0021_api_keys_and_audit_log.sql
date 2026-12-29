-- API keys (ARCHITECTURE.md, Decision 8). Only a hash of the secret is stored. A key belongs to one
-- environment. Revoking or replacing one keeps its row, so what it did stays attributable.
CREATE TABLE api_keys (
  id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{16}$'),
  org_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  name text NOT NULL,
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[a-f0-9]{64}$'),
  scopes text[] NOT NULL CHECK (cardinality(scopes) > 0),
  -- Approval steps name the role that may decide them; these are the ones this key holds.
  reviewer_roles text[] NOT NULL DEFAULT '{}',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  -- The key this one replaces. Unique: a key is replaced once, so at most two are active.
  rotated_from text UNIQUE REFERENCES api_keys(id) ON DELETE RESTRICT,
  CONSTRAINT api_keys_environment_fk FOREIGN KEY (environment_id, org_id)
    REFERENCES environments(id, org_id) ON DELETE RESTRICT
);
CREATE INDEX api_keys_environment_idx ON api_keys (environment_id, created_at DESC, id);

CREATE FUNCTION agentflow_tenant_from_environment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT org_id INTO NEW.org_id FROM environments WHERE id = NEW.environment_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tenant_from_parent BEFORE INSERT ON api_keys
FOR EACH ROW EXECUTE FUNCTION agentflow_tenant_from_environment();
CREATE TRIGGER tenant_immutable BEFORE UPDATE OF org_id, environment_id ON api_keys
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_tenant_update();

-- What a key may do never changes after it is issued. Changing it means issuing another.
CREATE FUNCTION agentflow_reject_api_key_grant_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the grant of an API key is immutable' USING ERRCODE = '23514', CONSTRAINT = 'api_key_grant_immutable';
END;
$$;
CREATE TRIGGER api_key_grant_immutable
BEFORE UPDATE OF id, secret_hash, scopes, reviewer_roles, created_by, created_at, rotated_from ON api_keys
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_api_key_grant_update();

-- Access and administration (S-09), apart from audit_events, which records what runs did.
-- No foreign keys: an entry outlives what it mentions. The tenant is NULL for a sign-in that named
-- no known user.
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid,
  environment_id uuid,
  actor_id text,
  action text NOT NULL,
  target text,
  detail_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  address text,
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((org_id IS NULL) = (environment_id IS NULL))
);
CREATE INDEX audit_log_environment_idx ON audit_log (environment_id, id DESC);

CREATE FUNCTION agentflow_reject_audit_log_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the audit log is append-only' USING ERRCODE = '23514', CONSTRAINT = 'audit_log_append_only';
END;
$$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
FOR EACH STATEMENT EXECUTE FUNCTION agentflow_reject_audit_log_change();

-- Run events are append-only as well (S-18). Two changes remain, both made by foreign keys: an event
-- goes when its run does, and forgets a step or attempt that was deleted.
CREATE FUNCTION agentflow_reject_audit_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM workflow_runs WHERE id = OLD.run_id) THEN RETURN OLD; END IF;
  ELSIF (NEW.step_id IS NULL OR NEW.step_id = OLD.step_id) AND (NEW.attempt_id IS NULL OR NEW.attempt_id = OLD.attempt_id)
    AND to_jsonb(NEW) - 'step_id' - 'attempt_id' = to_jsonb(OLD) - 'step_id' - 'attempt_id'
    AND (NEW.step_id IS NOT DISTINCT FROM OLD.step_id OR NOT EXISTS (SELECT 1 FROM workflow_steps WHERE id = OLD.step_id))
    AND (NEW.attempt_id IS NOT DISTINCT FROM OLD.attempt_id OR NOT EXISTS (SELECT 1 FROM step_attempts WHERE id = OLD.attempt_id))
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'run events are append-only' USING ERRCODE = '23514', CONSTRAINT = 'audit_events_append_only';
END;
$$;
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_audit_event_change();
