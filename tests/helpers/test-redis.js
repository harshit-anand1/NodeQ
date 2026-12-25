const Redis = require('ioredis');

const testRedis = new Redis(
    process.env.TEST_REDIS_URL || 'redis://localhost:6379/1'
);

module.exports = testRedis;