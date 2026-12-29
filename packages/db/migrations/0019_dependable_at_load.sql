-- Outbox (R-04, R-05). failed_at sets aside a row whose payload can never be published, so it
-- cannot hold up the rows behind it. delivery_checked_at records when the queue last confirmed
-- that it still holds a published job, so a step waiting for a worker is not taken for a lost one.
ALTER TABLE outbox
  ADD COLUMN failed_at timestamptz,
  ADD COLUMN delivery_checked_at timestamptz;

-- Time a run has spent waiting for approvals, already added to deadline_at (R-13). Subtracting
-- it gives back the deadline the caller asked for.
ALTER TABLE workflow_runs ADD COLUMN approval_wait_ms bigint NOT NULL DEFAULT 0;

-- Newest runs first within one version and lifecycle: the listing reads a page, not the history (P-01).
CREATE INDEX workflow_runs_listing_idx
  ON workflow_runs (workflow_version_id, lifecycle, created_at DESC, id DESC);

CREATE INDEX workflow_runs_cancel_requested_idx
  ON workflow_runs (created_at, id) WHERE lifecycle = 'OPEN' AND control = 'CANCEL_REQUESTED';
