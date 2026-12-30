-- Limits per environment and fair dispatch (ARCHITECTURE.md, Decision 10).
--
-- NULL means the installation's default. Tenants can read these but not change them: the role
-- agentflow_tenant has only SELECT on environments.
ALTER TABLE environments
  ADD COLUMN max_open_runs integer CHECK (max_open_runs >= 0),
  ADD COLUMN max_running_steps integer CHECK (max_running_steps >= 1),
  ADD COLUMN max_tokens_per_day bigint CHECK (max_tokens_per_day >= 0);

-- Finds the environments that have deliveries to make, and the oldest of each, without reading the
-- rest of a long backlog. It replaces the one on (available_at, id), which nothing uses any more.
CREATE INDEX outbox_held_idx ON outbox (environment_id, available_at, id)
  WHERE published_at IS NULL AND failed_at IS NULL;
DROP INDEX outbox_unpublished_idx;
