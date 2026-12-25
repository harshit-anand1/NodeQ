const request = require('supertest');
const createApp = require('../../client-api');
const testPool = require('../helpers/test-db');

const app = createApp(testPool);

beforeEach(async () => {
    // Safety check: never clean the development database.
    const result = await testPool.query(
        'SELECT current_database() AS database'
    );

    if (result.rows[0].database !== 'nodeq_test') {
        throw new Error('Refusing to clean a non-test database');
    }

    await testPool.query(`
        TRUNCATE TABLE jobs, outbox, job_attempts
        RESTART IDENTITY CASCADE
    `);
});

afterAll(async () => {
    await testPool.end();
});

describe('Job submission idempotency', () => {
    test('should create only one job and one outbox event for duplicate requests', async () => {
        const idempotencyKey = 'idempotency-test-001';

        const payload = {
            type: 'email',
            payload: {
                to: 'test@example.com'
            },
            priority: 5
        };

        // First submission
        const firstResponse = await request(app)
            .post('/submit')
            .set('Idempotency-Key', idempotencyKey)
            .send(payload);

        expect(firstResponse.status).toBe(202);
        expect(firstResponse.body.duplicate).toBe(false);

        // Second submission with the same key
        const secondResponse = await request(app)
            .post('/submit')
            .set('Idempotency-Key', idempotencyKey)
            .send(payload);

        expect(secondResponse.status).toBe(202);
        expect(secondResponse.body.duplicate).toBe(true);

        // Both responses must reference the same job
        expect(secondResponse.body.jobId)
            .toBe(firstResponse.body.jobId);

        // Verify actual PostgreSQL records
        const jobs = await testPool.query(
            'SELECT * FROM jobs WHERE idempotency_key = $1',
            [idempotencyKey]
        );

        const outbox = await testPool.query(
            `SELECT * FROM outbox
             WHERE job_id = $1 AND event_type = 'job.created'`,
            [firstResponse.body.jobId]
        );

        expect(jobs.rows).toHaveLength(1);
        expect(outbox.rows).toHaveLength(1);
    });
});