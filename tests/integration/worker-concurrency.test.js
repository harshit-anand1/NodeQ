
const testPool = require('../helpers/test-db');
const { v4: uuidv4 } = require('uuid');

const { claimJob } = require('../../worker/job-store');

describe('Worker concurrency', () => {
    let jobId;

    beforeAll(async () => {
        const result = await testPool.query(
            'SELECT current_database() AS database'
        );

        if (result.rows[0].database !== 'nodeq_test') {
            throw new Error('Not connected to test database');
        }
    });

    beforeEach(async () => {
        await testPool.query(
            'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
        );

        jobId = uuidv4();

        await testPool.query(
            `INSERT INTO jobs
                (id, type, payload, priority, status, max_attempts)
             VALUES ($1, 'email', $2, 5, 'queued', 3)`,
            [jobId, JSON.stringify({ to: 'worker-test@example.com' })]
        );
    });

    afterAll(async () => {
        await testPool.end();
    });

    test('should allow only one worker to claim the same job concurrently', async () => {
        const results = await Promise.all([
            claimJob(jobId, 'worker-A', testPool),
            claimJob(jobId, 'worker-B', testPool)
        ]);

        const successfulClaims = results.filter(
            result => result.acquired
        );

        const rejectedClaims = results.filter(
            result => !result.acquired
        );

        expect(successfulClaims).toHaveLength(1);
        expect(rejectedClaims).toHaveLength(1);
        expect(rejectedClaims[0].reason).toBe('already_running');

        const job = await testPool.query(
            'SELECT status, attempts, worker_id FROM jobs WHERE id = $1',
            [jobId]
        );

        expect(job.rows[0].status).toBe('running');
        expect(job.rows[0].attempts).toBe(1);

        const attempts = await testPool.query(
            'SELECT * FROM job_attempts WHERE job_id = $1',
            [jobId]
        );

        expect(attempts.rows).toHaveLength(1);
        expect(attempts.rows[0].status).toBe('running');
    });
});
