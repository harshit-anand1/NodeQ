
const testPool = require('../helpers/test-db');
const request = require('supertest');
const createApp = require('../../client-api');

const app = createApp(testPool);

describe('API input validation', () => {
    beforeEach(async () => {
        await testPool.query(
            'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
        );
    });

    afterAll(async () => {
        await testPool.end();
    });

    test('should reject submission when job type is missing', async () => {
        const response = await request(app)
            .post('/submit')
            .send({
                payload: { to: 'test@example.com' }
            });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Missing type or payload');
    });

    test('should reject submission when payload is missing', async () => {
        const response = await request(app)
            .post('/submit')
            .send({
                type: 'email'
            });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Missing type or payload');
    });

    test('should reject invalid priority values', async () => {
        const response = await request(app)
            .post('/submit')
            .send({
                type: 'email',
                payload: { to: 'test@example.com' },
                priority: 'urgent'
            });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe(
            'Priority must be an integer or high'
        );
    });

    test('should accept high priority and store it as 10', async () => {
        const response = await request(app)
            .post('/submit')
            .send({
                type: 'email',
                payload: { to: 'test@example.com' },
                priority: 'high'
            });

        expect(response.status).toBe(202);

        const result = await testPool.query(
            'SELECT priority FROM jobs WHERE id = $1',
            [response.body.jobId]
        );

        expect(result.rows[0].priority).toBe(10);
    });

    test('should reject an invalid job UUID in status requests', async () => {
        const response = await request(app)
            .get('/status/not-a-valid-uuid');

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Invalid job ID');
    });

    test('should return 404 for a valid but nonexistent job UUID', async () => {
        const response = await request(app)
            .get('/status/00000000-0000-4000-8000-000000000001');

        expect(response.status).toBe(404);
        expect(response.body.error).toBe('Job not found');
    });
});
