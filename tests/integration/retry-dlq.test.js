
const testPool = require('../helpers/test-db');
const { v4: uuidv4 } = require('uuid');

const {
    claimJob,
    failJob
} = require('../../worker/job-store');

describe('Job retry and dead-letter handling', () => {
    let jobId;

    beforeEach(async () => {
        await testPool.query(
            'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
        );

        jobId = uuidv4();

        await testPool.query(
            `INSERT INTO jobs
                (id, type, payload, priority, status, attempts, max_attempts)
             VALUES
                ($1, 'email', $2, 5, 'queued', 0, 3)`,
            [jobId, JSON.stringify({ to: 'retry-test@example.com' })]
        );
    });

    afterAll(async () => {
        await testPool.end();
    });

    test('should retry failed jobs with backoff and eventually move them to DLQ', async () => {
        // First attempt
        const firstClaim = await claimJob(jobId, 'worker-1', testPool);

       // console.log('FIRST CLAIM RESULT:', firstClaim);

        expect(firstClaim.acquired).toBe(true);

        await failJob(jobId, 'worker-1', 'First attempt failed', testPool);

        let job = await testPool.query(
            `SELECT status, attempts, available_at
             FROM jobs WHERE id = $1`,
            [jobId]
        );

        expect(job.rows[0].status).toBe('queued');
        expect(job.rows[0].attempts).toBe(1);

        const firstRetryTime = new Date(job.rows[0].available_at).getTime();

        let outbox = await testPool.query(
            'SELECT * FROM outbox WHERE job_id = $1',
            [jobId]
        );

        expect(outbox.rows).toHaveLength(1);

        // Make the job available immediately.
        await testPool.query(
            'UPDATE jobs SET available_at = NOW() WHERE id = $1',
            [jobId]
        );

        // Second attempt
        const secondClaim = await claimJob(jobId, 'worker-2', testPool);

        //console.log('SECOND CLAIM RESULT:', secondClaim);

        expect(secondClaim.acquired).toBe(true);

        await failJob(jobId, 'worker-2', 'Second attempt failed', testPool);

        job = await testPool.query(
            `SELECT status, attempts, available_at
             FROM jobs WHERE id = $1`,
            [jobId]
        );

        expect(job.rows[0].status).toBe('queued');
        expect(job.rows[0].attempts).toBe(2);

        const secondRetryTime = new Date(job.rows[0].available_at).getTime();

        expect(secondRetryTime - firstRetryTime).toBeGreaterThan(1000);

        outbox = await testPool.query(
            'SELECT * FROM outbox WHERE job_id = $1 ORDER BY id',
            [jobId]
        );

        expect(outbox.rows).toHaveLength(2);

        // Make the job available immediately.
        await testPool.query(
            'UPDATE jobs SET available_at = NOW() WHERE id = $1',
            [jobId]
        );

        // Third attempt
        const thirdClaim = await claimJob(jobId, 'worker-3', testPool);

        //console.log('THIRD CLAIM RESULT:', thirdClaim);

        expect(thirdClaim.acquired).toBe(true);

        await failJob(jobId, 'worker-3', 'Third attempt failed', testPool);

        job = await testPool.query(
            `SELECT status, attempts, worker_id, locked_until
             FROM jobs WHERE id = $1`,
            [jobId]
        );

        expect(job.rows[0].status).toBe('dead_letter');
        expect(job.rows[0].attempts).toBe(3);
        expect(job.rows[0].worker_id).toBeNull();
        expect(job.rows[0].locked_until).toBeNull();

        const attempts = await testPool.query(
            `SELECT attempt_number, worker_id, status
             FROM job_attempts
             WHERE job_id = $1
             ORDER BY attempt_number`,
            [jobId]
        );

        expect(attempts.rows).toHaveLength(3);

        expect(attempts.rows.map(row => row.status)).toEqual([
            'failed',
            'failed',
            'failed'
        ]);

        outbox = await testPool.query(
            'SELECT * FROM outbox WHERE job_id = $1',
            [jobId]
        );

        expect(outbox.rows).toHaveLength(2);
    });

    test('should roll back retry state when outbox insertion fails', async () => {
        // Claim the job.
        const claimResult = await claimJob(jobId, 'worker-1', testPool);

      //  console.log('ATOMICITY CLAIM RESULT:', claimResult);

        expect(claimResult.acquired).toBe(true);

        // Create a trigger that deliberately fails outbox insertion.
        await testPool.query(`
            CREATE OR REPLACE FUNCTION test_fail_retry_outbox()
            RETURNS TRIGGER AS $$
            BEGIN
                RAISE EXCEPTION 'Simulated retry outbox failure';
            END;
            $$ LANGUAGE plpgsql;
        `);

        await testPool.query(`
            CREATE TRIGGER test_retry_outbox_failure
            BEFORE INSERT ON outbox
            FOR EACH ROW
            EXECUTE FUNCTION test_fail_retry_outbox();
        `);

        try {
            await expect(
                failJob(
                    jobId,
                    'worker-1',
                    'Simulated job failure',
                    testPool
                )
            ).rejects.toThrow('Simulated retry outbox failure');
        } finally {
            await testPool.query(
                'DROP TRIGGER IF EXISTS test_retry_outbox_failure ON outbox'
            );

            await testPool.query(
                'DROP FUNCTION IF EXISTS test_fail_retry_outbox()'
            );
        }

        // Verify the transaction rolled back.
        const job = await testPool.query(
            `SELECT status, attempts, worker_id
             FROM jobs
             WHERE id = $1`,
            [jobId]
        );

        expect(job.rows[0].status).toBe('running');
        expect(job.rows[0].attempts).toBe(1);
        expect(job.rows[0].worker_id).toBe('worker-1');

        const attempts = await testPool.query(
            `SELECT status
             FROM job_attempts
             WHERE job_id = $1`,
            [jobId]
        );

        expect(attempts.rows).toHaveLength(1);
        expect(attempts.rows[0].status).toBe('running');

        const outbox = await testPool.query(
            'SELECT * FROM outbox WHERE job_id = $1',
            [jobId]
        );

        expect(outbox.rows).toHaveLength(0);
    });
});