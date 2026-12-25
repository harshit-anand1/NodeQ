
const pool = require('../database/db');

const LEASE_SECONDS = 60;

// Claim a job using PostgreSQL row-level locking.
async function claimJob(jobId, workerId, dbPool = pool) {
    const client = await dbPool.connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(
            `SELECT *
             FROM jobs
             WHERE id = $1
             FOR UPDATE`,
            [jobId]
        );

        if (result.rows.length === 0) {
            await client.query('COMMIT');
            return { acquired: false, reason: 'not_found' };
        }

        const job = result.rows[0];

        // Terminal jobs must never execute again.
        if (['completed', 'failed', 'dead_letter'].includes(job.status)) {
            await client.query('COMMIT');
            return { acquired: false, reason: 'terminal' };
        }

        // Another worker currently owns this job.
        if (
            job.status === 'running' &&
            job.locked_until &&
            new Date(job.locked_until) > new Date()
        ) {
            await client.query('COMMIT');
            return { acquired: false, reason: 'already_running' };
        }

        // Previous worker's lease expired. Finalize its attempt.
        if (job.status === 'running') {
            const abandonedAttempt = await client.query(
                `UPDATE job_attempts
                 SET status = 'abandoned',
                     finished_at = NOW(),
                     error = 'Worker lease expired before completion'
                 WHERE job_id = $1
                   AND attempt_number = $2
                   AND status = 'running'`,
                [jobId, job.attempts]
            );

            if (abandonedAttempt.rowCount !== 1) {
                throw new Error(
                    'Could not finalize expired worker attempt'
                );
            }
        }

        // Respect retry scheduling.
        if (new Date(job.available_at) > new Date()) {
            await client.query('COMMIT');
            return { acquired: false, reason: 'not_ready' };
        }

        // Enforce maximum attempts.
        if (job.attempts >= job.max_attempts) {
            await client.query(
                `UPDATE jobs
                 SET status = 'dead_letter',
                     worker_id = NULL,
                     locked_until = NULL,
                     updated_at = NOW()
                 WHERE id = $1`,
                [jobId]
            );

            await client.query('COMMIT');
            return { acquired: false, reason: 'max_attempts' };
        }

        // Acquire the job and establish a lease.
        const updated = await client.query(
            `UPDATE jobs
             SET status = 'running',
                 attempts = attempts + 1,
                 worker_id = $2,
                 locked_until = NOW() + ($3 * INTERVAL '1 second'),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [jobId, workerId, LEASE_SECONDS]
        );

        const claimedJob = updated.rows[0];

        // Record the execution attempt.
        await client.query(
            `INSERT INTO job_attempts
                (job_id, attempt_number, worker_id, status)
             VALUES ($1, $2, $3, 'running')`,
            [jobId, claimedJob.attempts, workerId]
        );

        await client.query('COMMIT');

        return {
            acquired: true,
            job: claimedJob
        };

    } catch (err) {
        await client.query('ROLLBACK');
        throw err;

    } finally {
        client.release();
    }
}


// Mark a job as completed.
async function completeJob(jobId, workerId, dbPool = pool) {
    const client = await dbPool.connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(
            `UPDATE jobs
             SET status = 'completed',
                 completed_at = NOW(),
                 updated_at = NOW(),
                 worker_id = NULL,
                 locked_until = NULL
             WHERE id = $1
               AND status = 'running'
               AND worker_id = $2
               AND locked_until > NOW()
             RETURNING attempts`,
            [jobId, workerId]
        );

        if (result.rowCount !== 1) {
            throw new Error('Job ownership lost or lease expired');
        }

        const attemptResult = await client.query(
            `UPDATE job_attempts
             SET status = 'completed',
                 finished_at = NOW()
             WHERE job_id = $1
               AND attempt_number = $2
               AND worker_id = $3
               AND status = 'running'`,
            [jobId, result.rows[0].attempts, workerId]
        );

        if (attemptResult.rowCount !== 1) {
            throw new Error('Current job attempt not found or already finalized');
        }

        await client.query('COMMIT');
        return true;

    } catch (err) {
        await client.query('ROLLBACK');
        throw err;

    } finally {
        client.release();
    }
}


// Record job failure and schedule retry or dead-letter transition.
async function failJob(jobId, workerId, error, dbPool = pool) {
    const client = await dbPool.connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(
            `SELECT attempts, max_attempts
             FROM jobs
             WHERE id = $1
               AND status = 'running'
               AND worker_id = $2
               AND locked_until > NOW()
             FOR UPDATE`,
            [jobId, workerId]
        );

        if (result.rowCount !== 1) {
            throw new Error('Job ownership lost or lease expired');
        }

        const { attempts, max_attempts } = result.rows[0];
        const errorMessage = String(error?.message ?? error);

        const attemptResult = await client.query(
            `UPDATE job_attempts
             SET status = 'failed',
                 finished_at = NOW(),
                 error = $1
             WHERE job_id = $2
               AND attempt_number = $3
               AND worker_id = $4
               AND status = 'running'`,
            [errorMessage, jobId, attempts, workerId]
        );

        if (attemptResult.rowCount !== 1) {
            throw new Error(
                'Current job attempt not found or already finalized'
            );
        }

        // Maximum attempts reached: move to dead letter.
        if (attempts >= max_attempts) {
            await client.query(
                `UPDATE jobs
                 SET status = 'dead_letter',
                     last_error = $1,
                     worker_id = NULL,
                     locked_until = NULL,
                     updated_at = NOW()
                 WHERE id = $2`,
                [errorMessage, jobId]
            );

            await client.query('COMMIT');
            return { status: 'dead_letter' };
        }

        // Exponential backoff: 2s, 4s, 8s...
        const delaySeconds = Math.pow(2, attempts);

        await client.query(
            `UPDATE jobs
             SET status = 'queued',
                 last_error = $1,
                 available_at = NOW() + ($2 * INTERVAL '1 second'),
                 worker_id = NULL,
                 locked_until = NULL,
                 updated_at = NOW()
             WHERE id = $3`,
            [errorMessage, delaySeconds, jobId]
        );

        // Persist retry dispatch event atomically.
        await client.query(
            `INSERT INTO outbox (
                job_id,
                event_type,
                payload,
                available_at
            )
            SELECT
                id,
                'job.retry',
                jsonb_build_object(
                    'jobId', id,
                    'type', type,
                    'payload', payload,
                    'priority', priority
                ),
                available_at
            FROM jobs
            WHERE id = $1`,
            [jobId]
        );

        await client.query('COMMIT');

        return {
            status: 'queued',
            retryInSeconds: delaySeconds
        };

    } catch (err) {
        await client.query('ROLLBACK');
        throw err;

    } finally {
        client.release();
    }
}


// Renew an active worker's lease.
async function renewLease(jobId, workerId, dbPool = pool) {
    const result = await dbPool.query(
        `UPDATE jobs
         SET locked_until = NOW() + ($3 * INTERVAL '1 second'),
             updated_at = NOW()
         WHERE id = $1
           AND worker_id = $2
           AND status = 'running'
           AND locked_until > NOW()
         RETURNING id`,
        [jobId, workerId, LEASE_SECONDS]
    );

    return result.rowCount === 1;
}


module.exports = {
    claimJob,
    completeJob,
    failJob,
    renewLease
};
