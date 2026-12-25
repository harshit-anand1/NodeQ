const request = require('supertest');
const createApp = require('../../client-api');
const testPool = require('../helpers/test-db');

const app = createApp(testPool);

describe('Concurrent idempotency', () => {
    beforeAll(async () => {
        const result = await testPool.query(
            'SELECT current_database() AS database'
        );

        if (result.rows[0].database !== 'nodeq_test') {
            throw new Error('Not connected to test database');
        }
    });

    afterAll(async () => {
        await testPool.end();
    });

    test('should create only one job for 10 simultaneous identical requests', async () => {
        const idempotencyKey = 'concurrent-idempotency-001';

        const payload = {
            type: 'email',
            payload: {
                to: 'concurrent-test@example.com'
            },
            priority: 5
        };

        const requests = Array.from({ length: 10 }, () =>
            request(app)
                .post('/submit')
                .set('Idempotency-Key', idempotencyKey)
                .send(payload)
        );

        const responses = await Promise.all(requests);

        // Every request should succeed.
        responses.forEach(response => {
            expect(response.status).toBe(202);
        });

        // All requests should return the same job ID.
        const jobIds = responses.map(response => response.body.jobId);

        expect(new Set(jobIds).size).toBe(1);

        // Exactly one request should have created the job.
        const newJobs = responses.filter(
            response => response.body.duplicate === false
        );

        expect(newJobs).toHaveLength(1);

        // Exactly one job should exist.
        const jobs = await testPool.query(
            'SELECT * FROM jobs WHERE idempotency_key = $1',
            [idempotencyKey]
        );

        expect(jobs.rows).toHaveLength(1);

        // Exactly one outbox event should exist.
        const outbox = await testPool.query(
            `SELECT * FROM outbox
             WHERE job_id = $1
             AND event_type = 'job.created'`,
            [jobIds[0]]
        );

        expect(outbox.rows).toHaveLength(1);
    });
});