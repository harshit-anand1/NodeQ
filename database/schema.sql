
CREATE TABLE jobs (
    id UUID PRIMARY KEY,
    type VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,

    status VARCHAR(30) NOT NULL DEFAULT 'queued'
        CHECK (status IN (
            'queued',
            'running',
            'completed',
            'failed',
            'dead_letter'
        )),

    priority INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,

    idempotency_key VARCHAR(255) UNIQUE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    last_error TEXT
);

CREATE INDEX idx_jobs_status_available
ON jobs(status, available_at);

CREATE TABLE job_attempts (
    id BIGSERIAL PRIMARY KEY,
    job_id UUID NOT NULL REFERENCES jobs(id),
    attempt_number INTEGER NOT NULL,
    worker_id VARCHAR(100),
    status VARCHAR(30) NOT NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    error TEXT,

    UNIQUE(job_id, attempt_number)
);

CREATE TABLE outbox (
    id BIGSERIAL PRIMARY KEY,
    job_id UUID NOT NULL REFERENCES jobs(id),
    event_type VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    claimed_by VARCHAR(100),
    claimed_until TIMESTAMPTZ
);

CREATE INDEX idx_outbox_unpublished
ON outbox(id)
WHERE published_at IS NULL;


ALTER TABLE jobs
ADD COLUMN IF NOT EXISTS worker_id TEXT;

ALTER TABLE jobs
ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
ALTER TABLE outbox
ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ
DEFAULT NOW();