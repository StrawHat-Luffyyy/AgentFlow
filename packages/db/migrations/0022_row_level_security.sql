-- Row-level security, the second layer of tenant isolation (S-11; ARCHITECTURE.md, Decision 2).
--
-- A request's queries run as agentflow_tenant, which sees only the environment named by
-- agentflow.environment_id. The server takes that role inside each tenant transaction
-- (withTenantTransaction in packages/db), so it still needs only one login. The worker, the
-- dispatcher and the scheduler work across tenants as the role that owns the tables, which policies
-- do not restrict.

-- Roles belong to the whole PostgreSQL server, so another database may have created this one.
DO $$
BEGIN
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentflow_tenant') THEN
      BEGIN
        CREATE ROLE agentflow_tenant NOLOGIN NOINHERIT;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL; -- another database's migration was first
      END;
    END IF;
    IF NOT pg_has_role(current_user, 'agentflow_tenant', 'SET') THEN
      EXECUTE format('GRANT agentflow_tenant TO %I WITH SET TRUE', current_user);
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION 'migration 0022 needs the role agentflow_tenant, and % may not create it or take it', current_user
      USING ERRCODE = '42501', HINT = format('As an administrator, run %sGRANT agentflow_tenant TO %I;',
        CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentflow_tenant') THEN ''
          ELSE 'CREATE ROLE agentflow_tenant NOLOGIN NOINHERIT; ' END, current_user);
  END;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentflow_tenant' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'the role agentflow_tenant must not be a superuser or have BYPASSRLS';
  END IF;
END;
$$;

DO $$
DECLARE
  target record;
BEGIN
  -- Only what requests do. Nothing here may delete, and history can only be added to.
  FOR target IN SELECT * FROM (VALUES
    ('workflows', 'SELECT, INSERT'), ('workflow_versions', 'SELECT, INSERT'),
    ('workflow_runs', 'SELECT, INSERT, UPDATE'), ('workflow_steps', 'SELECT, INSERT, UPDATE'),
    ('step_attempts', 'SELECT, UPDATE'), ('checkpoints', 'SELECT, INSERT'), ('outbox', 'SELECT, INSERT, UPDATE'),
    ('audit_events', 'SELECT, INSERT'), ('approvals', 'SELECT, INSERT, UPDATE'),
    ('idempotency_records', 'SELECT, UPDATE'), ('tool_executions', 'SELECT, UPDATE'),
    ('harness_operations', 'SELECT'), ('provider_calls', 'SELECT'), ('usage_records', 'SELECT'),
    ('harness_replays', 'SELECT'), ('run_source_evidence', 'SELECT'),
    ('api_keys', 'SELECT, INSERT, UPDATE'), ('audit_log', 'SELECT, INSERT')
  ) AS targets(name, privileges) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target.name);
    -- In a sub-select, so it is read once per query and not once per row. Without a tenant it is
    -- NULL, which matches nothing.
    EXECUTE format($policy$CREATE POLICY tenant ON %I TO agentflow_tenant
      USING (environment_id = (SELECT NULLIF(current_setting('agentflow.environment_id', true), '')::uuid))$policy$, target.name);
    EXECUTE format('GRANT %s ON %I TO agentflow_tenant', target.privileges, target.name);
  END LOOP;
END;
$$;

ALTER TABLE environments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON environments TO agentflow_tenant
  USING (id = (SELECT NULLIF(current_setting('agentflow.environment_id', true), '')::uuid));
GRANT SELECT ON environments TO agentflow_tenant;
-- The installation's own, the same for every tenant.
GRANT SELECT ON research_sources TO agentflow_tenant;

-- The policy reads environment_id on every row a request touches. With the column in the index,
-- counting a tenant's runs is still answered by the index alone; without it, each run counted costs
-- a read of the table (five times slower to list 6,000 failed runs).
DROP INDEX workflow_runs_listing_idx;
CREATE INDEX workflow_runs_listing_idx
  ON workflow_runs (workflow_version_id, lifecycle, created_at DESC, id DESC) INCLUDE (environment_id);
