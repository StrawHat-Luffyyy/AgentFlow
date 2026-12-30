-- Separation of duties for approvals (S-12; ARCHITECTURE.md, Decision 12).
--
-- Whether whoever started a run is refused as the one who decides its approvals. Tenants can read it
-- but not change it: the role agentflow_tenant has only SELECT on environments.
ALTER TABLE environments ADD COLUMN separate_approvers boolean NOT NULL DEFAULT false;

-- The principal that started the run, `key:<id>` for an API key. NULL for runs from before this
-- migration, whose starter was never recorded and is not guessed at here.
ALTER TABLE workflow_runs ADD COLUMN started_by text;

CREATE FUNCTION agentflow_reject_run_starter_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.started_by IS DISTINCT FROM OLD.started_by THEN
    RAISE EXCEPTION 'who started a run is immutable' USING ERRCODE = '23514', CONSTRAINT = 'run_starter_immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER run_starter_immutable BEFORE UPDATE OF started_by ON workflow_runs
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_run_starter_update();
