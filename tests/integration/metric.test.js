
const request = require('supertest');
const { randomUUID } = require('crypto');

const testPool = require('../helpers/test-db');
const createApp = require('../../client-api/index');

const app = createApp(testPool);

beforeEach(async () => {
    const result = await testPool.query('SELECT current_database()');

    if (result.rows[0].current_database !== 'nodeq_test') {
        throw new Error('Refusing to run tests against non-test database');
    }

    await testPool.query(
        `TRUNCATE TABLE jobs, outbox, job_attempts
         RESTART IDENTITY CASCADE`
    );
});

afterAll(async () => {
    await testPool.end();
});

describe('GET /metrics', () => {
    test('returns accurate job counts by status', async () => {
        const statuses = [
            'queued',
            'running',
            'completed',
            'failed',
            'dead_letter',
            'dead_letter'
        ];

        for (const status of statuses) {
            await testPool.query(
                `INSERT INTO jobs
                    (id, type, payload, status, priority)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                    randomUUID(),
                    'email',
                    JSON.stringify({ to: 'test@example.com' }),
                    status,
                    0
                ]
            );
        }

        const response = await request(app)
            .get('/metrics')
            .expect(200);

        expect(response.body.jobs).toEqual({
            total: 6,
            queued: 1,
            running: 1,
            completed: 1,
            failed: 1,
            dead_letter: 2
        });
    });

    test('returns accurate outbox counts', async () => {
        const jobResult = await testPool.query(
            `INSERT INTO jobs
                (id, type, payload, priority)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [
                randomUUID(),
                'email',
                JSON.stringify({ to: 'test@example.com' }),
                0
            ]
        );

        const jobId = jobResult.rows[0].id;

        // Two unpublished events.
        await testPool.query(
            `INSERT INTO outbox (job_id, event_type, payload)
             VALUES
                ($1, 'job.created', $2),
                ($1, 'job.retry', $2)`,
            [jobId, JSON.stringify({ jobId })]
        );

        // One published event.
        await testPool.query(
            `INSERT INTO outbox
                (job_id, event_type, payload, published_at)
             VALUES ($1, $2, $3, NOW())`,
            [
                jobId,
                'job.created',
                JSON.stringify({ jobId })
            ]
        );

        const response = await request(app)
            .get('/metrics')
            .expect(200);

        expect(response.body.outbox).toEqual({
            pending: 2,
            published: 1
        });
    });

    test('returns a metrics timestamp', async () => {
        const response = await request(app)
            .get('/metrics')
            .expect(200);

        expect(response.body.timestamp).toBeDefined();

        expect(
            Number.isNaN(Date.parse(response.body.timestamp))
        ).toBe(false);
    });
});
