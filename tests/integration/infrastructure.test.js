const testPool = require('../helpers/test-db');
const testRedis = require('../helpers/test-redis');

afterAll(async () => {
    await testPool.end();
    await testRedis.quit();
});

describe('Test infrastructure', () => {
    test('should connect to PostgreSQL test database', async () => {
        const result = await testPool.query(
            'SELECT current_database() AS database'
        );

        expect(result.rows[0].database).toBe('nodeq_test');
    });

    test('should connect to isolated Redis database', async () => {
        const result = await testRedis.ping();

        expect(result).toBe('PONG');
    });
});