-- Organisation, project, environment (ARCHITECTURE.md, Decision 2).
--
-- Every tenant-owned row carries org_id and environment_id. Code never supplies them for a child
-- row: a trigger copies them from the row's parent, so a child cannot name a different tenant, and
-- a process still running the previous version keeps writing correct rows during an upgrade.

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  -- The principal whose personal organisation this is: the owner_id that existed before
  -- organisations did. NULL for an organisation created as one.
  personal_owner_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name),
  UNIQUE (id, org_id)
);

CREATE TABLE environments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT environments_project_fk FOREIGN KEY (project_id, org_id)
    REFERENCES projects(id, org_id) ON DELETE RESTRICT,
  UNIQUE (project_id, name),
  UNIQUE (id, org_id)
);

-- The one environment of a principal's personal organisation, created on first use. Safe to call
-- concurrently: whoever loses an insert reads the winner's row in its next statement.
CREATE FUNCTION agentflow_personal_environment(principal text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  organization uuid;
  project uuid;
  environment uuid;
BEGIN
  SELECT e.id INTO environment FROM organizations o
    JOIN projects p ON p.org_id = o.id AND p.name = 'default'
    JOIN environments e ON e.project_id = p.id AND e.name = 'default'
    WHERE o.personal_owner_id = principal;
  IF FOUND THEN RETURN environment; END IF;

  INSERT INTO organizations (name, personal_owner_id) VALUES (principal, principal)
    ON CONFLICT (personal_owner_id) DO NOTHING;
  SELECT id INTO STRICT organization FROM organizations WHERE personal_owner_id = principal;
  INSERT INTO projects (org_id, name) VALUES (organization, 'default') ON CONFLICT (org_id, name) DO NOTHING;
  SELECT id INTO STRICT project FROM projects WHERE org_id = organization AND name = 'default';
  INSERT INTO environments (org_id, project_id, name) VALUES (organization, project, 'default')
    ON CONFLICT (project_id, name) DO NOTHING;
  SELECT id INTO STRICT environment FROM environments WHERE project_id = project AND name = 'default';
  RETURN environment;
END;
$$;

ALTER TABLE workflows ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE workflow_versions ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE workflow_runs ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE workflow_steps ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE step_attempts ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE checkpoints ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE outbox ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE audit_events ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE approvals ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE idempotency_records ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE tool_executions ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE harness_operations ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE provider_calls ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE usage_records ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE harness_replays ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;
ALTER TABLE run_source_evidence ADD COLUMN org_id uuid, ADD COLUMN environment_id uuid;

-- Copies the tenant down from workflows to every row beneath them. Used by the backfill below, and
-- when an operator assigns a workflow that had no owner. Some of these tables refuse updates, so
-- their triggers are off while it runs; it writes no column but these two. Needs table ownership.
CREATE FUNCTION agentflow_restamp_tenants() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  link record;
BEGIN
  -- Parents come before their children.
  FOR link IN SELECT * FROM (VALUES
    (1, 'workflow_versions', 'workflows', 'workflow_id'),
    (2, 'workflow_runs', 'workflow_versions', 'workflow_version_id'),
    (3, 'workflow_steps', 'workflow_runs', 'run_id'),
    (4, 'step_attempts', 'workflow_steps', 'step_id'),
    (5, 'provider_calls', 'workflow_steps', 'step_id'),
    (6, 'checkpoints', 'workflow_runs', 'run_id'),
    (7, 'outbox', 'workflow_runs', 'run_id'),
    (8, 'audit_events', 'workflow_runs', 'run_id'),
    (9, 'approvals', 'workflow_runs', 'run_id'),
    (10, 'idempotency_records', 'workflow_runs', 'run_id'),
    (11, 'tool_executions', 'workflow_runs', 'run_id'),
    (12, 'harness_operations', 'workflow_runs', 'run_id'),
    (13, 'usage_records', 'workflow_runs', 'run_id'),
    (14, 'harness_replays', 'workflow_runs', 'run_id'),
    (15, 'run_source_evidence', 'workflow_runs', 'run_id')
  ) AS links(ordinal, child, parent, key) ORDER BY ordinal LOOP
    EXECUTE format('ALTER TABLE %I DISABLE TRIGGER USER', link.child);
    EXECUTE format(
      'UPDATE %I child SET org_id = parent.org_id, environment_id = parent.environment_id
       FROM %I parent WHERE parent.id = child.%I
         AND (child.environment_id IS DISTINCT FROM parent.environment_id OR child.org_id IS DISTINCT FROM parent.org_id)',
      link.child, link.parent, link.key);
    EXECUTE format('ALTER TABLE %I ENABLE TRIGGER USER', link.child);
  END LOOP;
END;
$$;

-- Backfill: each owner becomes a personal organisation with one project and one environment.
-- Two statements, because the second must see the rows the first one creates.
SELECT agentflow_personal_environment(owner_id) FROM (SELECT DISTINCT owner_id FROM workflows) owners;
UPDATE workflows w SET environment_id = e.id, org_id = e.org_id
FROM organizations o JOIN environments e ON e.org_id = o.id
WHERE o.personal_owner_id = w.owner_id;
SELECT agentflow_restamp_tenants();

ALTER TABLE workflows ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL,
  ADD CONSTRAINT workflows_environment_fk FOREIGN KEY (environment_id, org_id)
    REFERENCES environments(id, org_id) ON DELETE RESTRICT,
  ADD CONSTRAINT workflows_environment_name_key UNIQUE (environment_id, name);
ALTER TABLE workflow_versions ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE workflow_runs ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE workflow_steps ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE step_attempts ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE checkpoints ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE outbox ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE audit_events ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE approvals ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE idempotency_records ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE tool_executions ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE harness_operations ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE provider_calls ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE usage_records ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE harness_replays ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;
ALTER TABLE run_source_evidence ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN environment_id SET NOT NULL;

-- A workflow names its environment; one inserted without (the previous version) gets its owner's.
CREATE FUNCTION agentflow_workflow_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Only an unassigned workflow can reach here with a new owner: see protect_workflow_owner.
    IF NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id THEN RETURN NEW; END IF;
    NEW.environment_id := agentflow_personal_environment(NEW.owner_id);
  ELSIF NEW.environment_id IS NULL THEN
    NEW.environment_id := agentflow_personal_environment(NEW.owner_id);
  END IF;
  SELECT org_id INTO NEW.org_id FROM environments WHERE id = NEW.environment_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workflow_tenant BEFORE INSERT OR UPDATE OF owner_id ON workflows
FOR EACH ROW EXECUTE FUNCTION agentflow_workflow_tenant();

CREATE FUNCTION agentflow_restamp_after_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentflow_restamp_tenants();
  RETURN NULL;
END;
$$;
CREATE TRIGGER workflow_assignment AFTER UPDATE OF owner_id ON workflows
FOR EACH STATEMENT EXECUTE FUNCTION agentflow_restamp_after_assignment();

-- One function per kind of parent, not one with dynamic SQL, so their plans are cached.
CREATE FUNCTION agentflow_tenant_from_workflow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT org_id, environment_id INTO NEW.org_id, NEW.environment_id FROM workflows WHERE id = NEW.workflow_id;
  RETURN NEW;
END;
$$;
CREATE FUNCTION agentflow_tenant_from_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT org_id, environment_id INTO NEW.org_id, NEW.environment_id FROM workflow_versions WHERE id = NEW.workflow_version_id;
  RETURN NEW;
END;
$$;
CREATE FUNCTION agentflow_tenant_from_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT org_id, environment_id INTO NEW.org_id, NEW.environment_id FROM workflow_runs WHERE id = NEW.run_id;
  RETURN NEW;
END;
$$;
CREATE FUNCTION agentflow_tenant_from_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT org_id, environment_id INTO NEW.org_id, NEW.environment_id FROM workflow_steps WHERE id = NEW.step_id;
  RETURN NEW;
END;
$$;

CREATE FUNCTION agentflow_reject_tenant_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.environment_id IS DISTINCT FROM OLD.environment_id THEN
    RAISE EXCEPTION 'the tenant of a row is immutable' USING ERRCODE = '23514', CONSTRAINT = 'tenant_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('workflow_versions', 'workflow'), ('workflow_runs', 'version'),
    ('step_attempts', 'step'), ('provider_calls', 'step'),
    ('workflow_steps', 'run'), ('checkpoints', 'run'), ('outbox', 'run'), ('audit_events', 'run'),
    ('approvals', 'run'), ('idempotency_records', 'run'), ('tool_executions', 'run'),
    ('harness_operations', 'run'), ('usage_records', 'run'), ('harness_replays', 'run'),
    ('run_source_evidence', 'run')
  ) AS targets(child, parent) LOOP
    EXECUTE format('CREATE TRIGGER tenant_from_parent BEFORE INSERT ON %I
      FOR EACH ROW EXECUTE FUNCTION %I()', target.child, 'agentflow_tenant_from_' || target.parent);
    EXECUTE format('CREATE TRIGGER tenant_immutable BEFORE UPDATE OF org_id, environment_id ON %I
      FOR EACH ROW EXECUTE FUNCTION agentflow_reject_tenant_update()', target.child);
  END LOOP;
END;
$$;
CREATE TRIGGER tenant_immutable BEFORE UPDATE OF org_id, environment_id ON workflows
FOR EACH ROW EXECUTE FUNCTION agentflow_reject_tenant_update();

-- The open-run quota counts these, and the usage report reads those, without joining to workflows.
CREATE INDEX workflow_runs_open_environment_idx ON workflow_runs (environment_id) WHERE lifecycle = 'OPEN';
CREATE INDEX usage_records_environment_idx ON usage_records (environment_id, created_at);
CREATE INDEX harness_replays_environment_idx ON harness_replays (environment_id, created_at);
