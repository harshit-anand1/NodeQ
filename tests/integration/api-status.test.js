
const testPool = require('../helpers/test-db');
const request = require('supertest');
const createApp = require('../../client-api');

const app = createApp(testPool);

describe('Job status API', () => {
    beforeEach(async () => {
        await testPool.query(
            'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
        );
    });

    afterAll(async () => {
        await testPool.end();
    });

    test('should return the correct job status throughout its lifecycle', async () => {
        // 1. Submit a new job.
        const submitResponse = await request(app)
            .post('/submit')
            .send({
                type: 'email',
                payload: {
                    to: 'status-test@example.com'
                },
                priority: 5
            });

        expect(submitResponse.status).toBe(202);
        expect(submitResponse.body.jobId).toBeDefined();

        const jobId = submitResponse.body.jobId;

        // 2. Retrieve the newly submitted job.
        const queuedResponse = await request(app)
            .get(`/status/${jobId}`);

        expect(queuedResponse.status).toBe(200);
        expect(queuedResponse.body.id).toBe(jobId);
        expect(queuedResponse.body.status).toBe('queued');
        expect(queuedResponse.body.type).toBe('email');
        expect(queuedResponse.body.priority).toBe(5);

        // 3. Simulate the worker completing the job.
        // The worker implementation is tested separately.
        await testPool.query(
            `UPDATE jobs
             SET status = 'completed',
                 completed_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [jobId]
        );

        // 4. Retrieve the job status again.
        const completedResponse = await request(app)
            .get(`/status/${jobId}`);

        expect(completedResponse.status).toBe(200);
        expect(completedResponse.body.id).toBe(jobId);
        expect(completedResponse.body.status).toBe('completed');
        expect(completedResponse.body.completed_at).not.toBeNull();
    });
});
