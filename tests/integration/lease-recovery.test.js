
const testPool = require('../helpers/test-db');
const { v4: uuidv4 } = require('uuid');
const {
    claimJob,
    completeJob
} = require('../../worker/job-store');

describe('Worker lease recovery', () => {
    let jobId;

    beforeEach(async () => {
        await testPool.query(
            'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
        );

        jobId = uuidv4();

        // Simulate a job owned by a worker whose lease has expired.
        await testPool.query(
            `INSERT INTO jobs
                (id, type, payload, priority, status, attempts,
                 max_attempts, worker_id, locked_until)
             VALUES
                ($1, 'email', $2, 5, 'running', 1, 3,
                 'worker-old', NOW() - INTERVAL '2 minutes')`,
            [jobId, JSON.stringify({ to: 'lease-test@example.com' })]
        );

        // Record the previous worker's attempt.
        await testPool.query(
            `INSERT INTO job_attempts
                (job_id, attempt_number, worker_id, status, started_at)
             VALUES
                ($1, 1, 'worker-old', 'running',
                 NOW() - INTERVAL '3 minutes')`,
            [jobId]
        );
    });

    afterAll(async () => {
        await testPool.end();
    });

    test('should allow another worker to reclaim a job after lease expiry', async () => {
        const result = await claimJob(jobId, 'worker-new', testPool);

        expect(result.acquired).toBe(true);

        const job = await testPool.query(
            `SELECT status, attempts, worker_id
             FROM jobs
             WHERE id = $1`,
            [jobId]
        );

        expect(job.rows[0].status).toBe('running');
        expect(job.rows[0].attempts).toBe(2);
        expect(job.rows[0].worker_id).toBe('worker-new');

        const attempts = await testPool.query(
            `SELECT attempt_number, worker_id, status
             FROM job_attempts
             WHERE job_id = $1
             ORDER BY attempt_number`,
            [jobId]
        );

        expect(attempts.rows).toHaveLength(2);

        expect(attempts.rows[0].attempt_number).toBe(1);
        expect(attempts.rows[0].worker_id).toBe('worker-old');
        expect(attempts.rows[0].status).toBe('abandoned');

        expect(attempts.rows[1].attempt_number).toBe(2);
        expect(attempts.rows[1].worker_id).toBe('worker-new');
        expect(attempts.rows[1].status).toBe('running');
    });

    test('should prevent an old worker from completing a job after lease reassignment', async () => {
        // Worker B reclaims the expired job.
        const reclaimResult = await claimJob(jobId, 'worker-new', testPool);

        expect(reclaimResult.acquired).toBe(true);

        // Worker A attempts to complete the job after losing ownership.
       await expect(
    completeJob(jobId, 'worker-old', testPool)
).rejects.toThrow('Job ownership lost or lease expired');

        // Verify that Worker B still owns the job.
        const job = await testPool.query(
            `SELECT status, worker_id, attempts
             FROM jobs
             WHERE id = $1`,
            [jobId]
        );

        expect(job.rows[0].status).toBe('running');
        expect(job.rows[0].worker_id).toBe('worker-new');
        expect(job.rows[0].attempts).toBe(2);

        // Verify that attempt history remains correct.
        const attempts = await testPool.query(
            `SELECT worker_id, status
             FROM job_attempts
             WHERE job_id = $1
             ORDER BY attempt_number`,
            [jobId]
        );

        expect(attempts.rows).toHaveLength(2);
        expect(attempts.rows[0].worker_id).toBe('worker-old');
        expect(attempts.rows[0].status).toBe('abandoned');
        expect(attempts.rows[1].worker_id).toBe('worker-new');
        expect(attempts.rows[1].status).toBe('running');
    });
});
