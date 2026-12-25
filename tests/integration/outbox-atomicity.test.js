const request = require('supertest');
const createApp = require('../../client-api');
const testPool = require('../helpers/test-db');

const app = createApp(testPool);

describe('Transactional outbox', () => {
    beforeAll(async () => {
        const result = await testPool.query(
            'SELECT current_database() AS database'
        );

        if (result.rows[0].database !== 'nodeq_test') {
            throw new Error('Not connected to test database');
        }

        // Create a trigger that deliberately fails outbox insertion.
        await testPool.query(`
            CREATE OR REPLACE FUNCTION test_fail_outbox_insert()
            RETURNS TRIGGER AS $$
            BEGIN
                RAISE EXCEPTION 'Simulated outbox failure';
            END;
            $$ LANGUAGE plpgsql;
        `);

        await testPool.query(`
            CREATE TRIGGER test_outbox_failure
            BEFORE INSERT ON outbox
            FOR EACH ROW
            EXECUTE FUNCTION test_fail_outbox_insert();
        `);
    });

    afterAll(async () => {
        await testPool.query(`
            DROP TRIGGER IF EXISTS test_outbox_failure ON outbox;
        `);

        await testPool.query(`
            DROP FUNCTION IF EXISTS test_fail_outbox_insert();
        `);

        await testPool.end();
    });

    test('should roll back job insertion when outbox insertion fails', async () => {
        const idempotencyKey = 'outbox-failure-test-001';

        const response = await request(app)
            .post('/submit')
            .set('Idempotency-Key', idempotencyKey)
            .send({
                type: 'email',
                payload: {
                    to: 'atomicity-test@example.com'
                },
                priority: 5
            });

        expect(response.status).toBe(500);

        const jobs = await testPool.query(
            'SELECT * FROM jobs WHERE idempotency_key = $1',
            [idempotencyKey]
        );

        expect(jobs.rows).toHaveLength(0);
    });
});