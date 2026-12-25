
const Redis = require('ioredis');

const redis = new Redis(
    process.env.REDIS_URL || 'redis://localhost:6379'
);

redis.on('connect', () => {
    console.log('Connected to Redis');
});

redis.on('error', (err) => {
    console.error('Redis connection error:', err);
});

const STREAM_NAME = 'nodeq:jobs';
const CONSUMER_GROUP = 'nodeq-workers';

module.exports = {
    redis,
    STREAM_NAME,
    CONSUMER_GROUP
};
