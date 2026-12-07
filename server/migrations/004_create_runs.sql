CREATE TABLE runs (
  id UUID PRIMARY KEY,
  scenario_id UUID NOT NULL REFERENCES scenarios (id) ON DELETE CASCADE,
  status TEXT NOT NULL
    CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  idempotency_key TEXT
    CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{1,128}$'),
  stop_reason TEXT
    CHECK (stop_reason IN ('succeeded', 'non_retryable', 'attempts_exhausted',
                           'deadline_exceeded', 'cancelled')),
  expected_order_count INTEGER NOT NULL
    CHECK (expected_order_count BETWEEN 0 AND 5),
  actual_order_count INTEGER CHECK (actual_order_count >= 0),
  verdict TEXT CHECK (verdict IN ('passed', 'failed')),
  verdict_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  -- An unfinished run past this time has lost its runner (crash or kill)
  -- and may be marked failed by any API instance.
  lease_expires_at TIMESTAMPTZ NOT NULL,
  CHECK ((status IN ('completed', 'failed')) = (finished_at IS NOT NULL)),
  CHECK (verdict IS NULL OR status = 'completed')
);

-- Run history per scenario, newest first.
CREATE INDEX runs_scenario_id_created_at_idx
  ON runs (scenario_id, created_at DESC, id DESC);

-- The expired-lease sweep only ever looks at unfinished runs.
CREATE INDEX runs_unfinished_lease_idx
  ON runs (lease_expires_at)
  WHERE status IN ('queued', 'running');

CREATE TABLE run_attempts (
  run_id UUID NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 5),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  fault TEXT NOT NULL CHECK (fault ~ '^[a-z_]{1,64}$'),
  outcome_kind TEXT NOT NULL
    CHECK (outcome_kind IN ('response', 'timeout', 'network_error')),
  response_status INTEGER CHECK (response_status BETWEEN 100 AND 599),
  error_code TEXT CHECK (char_length(error_code) BETWEEN 1 AND 64),
  backoff_ms INTEGER CHECK (backoff_ms >= 0),
  PRIMARY KEY (run_id, attempt),
  CHECK ((outcome_kind = 'response') = (response_status IS NOT NULL)),
  CHECK ((outcome_kind = 'network_error') = (error_code IS NOT NULL))
);

-- Set by the runner so the orders a run produced can be counted.
-- No foreign key: an order may arrive for a run id the API has not seen.
ALTER TABLE orders ADD COLUMN run_id UUID;

CREATE INDEX orders_run_id_idx ON orders (run_id) WHERE run_id IS NOT NULL;
