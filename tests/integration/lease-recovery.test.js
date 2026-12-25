
const testPool = require('../helpers/test-db');
const { v4: uuidv4 } = require('uuid');
const { claimJob } = require('../../worker/job-store');

describe('Worker lease recovery', () => {
    let jobId;

    beforeEach(async () => {
        await testPool.query(
            'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
        );

        jobId = uuidv4();

        await testPool.query(
            `INSERT INTO jobs
                (id, type, payload, priority, status, attempts,
                 max_attempts, worker_id, locked_until)
             VALUES
                ($1, 'email', $2, 5, 'running', 1, 3,
                 'worker-old', NOW() - INTERVAL '2 minutes')`,
            [jobId, JSON.stringify({ to: 'lease-test@example.com' })]
        );

        await testPool.query(
            `INSERT INTO job_attempts
                (job_id, attempt_number, worker_id, status, started_at)
             VALUES ($1, 1, 'worker-old', 'running', NOW() - INTERVAL '3 minutes')`,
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
            'SELECT status, attempts, worker_id FROM jobs WHERE id = $1',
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
        expect(attempts.rows[0].status).toBe('abandoned');
        expect(attempts.rows[1].status).toBe('running');
        expect(attempts.rows[1].worker_id).toBe('worker-new');
    });
});
