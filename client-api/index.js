
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const logger = require('../utils/logger');

const STREAM_NAME = 'nodeq:jobs';
const CONSUMER_GROUP = 'nodeq-workers';

function parseRedisInfo(entries) {
    const info = {};

    for (let index = 0; index < entries.length; index += 2) {
        info[entries[index]] = entries[index + 1];
    }

    return info;
}

function createApp(pool, redisClient) {
    const app = express();

    // Assign a request ID before any parser or route can return a response.
    app.use((req, res, next) => {
        req.requestId = uuidv4();
        res.setHeader('X-Request-Id', req.requestId);

        const startedAt = process.hrtime.bigint();

        logger.info(
            {
                requestId: req.requestId,
                method: req.method,
                path: req.path
            },
            'Incoming API request'
        );

        res.on('finish', () => {
            const responseTimeMs =
                Number(process.hrtime.bigint() - startedAt) / 1e6;

            logger.info(
                {
                    requestId: req.requestId,
                    method: req.method,
                    path: req.path,
                    statusCode: res.statusCode,
                    responseTimeMs: Number(responseTimeMs.toFixed(2))
                },
                'API request completed'
            );
        });

        next();
    });

    app.use(express.json());

    // Liveness check: confirms that the API process is running.
    app.get('/health', (req, res) => {
        return res.status(200).json({
            status: 'alive',
            service: 'nodeq-api',
            timestamp: new Date().toISOString()
        });
    });

    // Readiness check: confirms that required dependencies are reachable.
    app.get('/health/ready', async (req, res) => {
        const checks = {
            postgres: 'unknown',
            redis: 'unknown'
        };

        try {
            await pool.query('SELECT 1');
            checks.postgres = 'healthy';
        } catch (error) {
            checks.postgres = 'unhealthy';
            logger.error(
                { err: error, requestId: req.requestId },
                'PostgreSQL readiness check failed'
            );
        }

        try {
            if (!redisClient) {
                throw new Error('Redis client not configured');
            }

            await redisClient.ping();
            checks.redis = 'healthy';
        } catch (error) {
            checks.redis = 'unhealthy';
            logger.error(
                { err: error, requestId: req.requestId },
                'Redis readiness check failed'
            );
        }

        const isReady =
            checks.postgres === 'healthy' &&
            checks.redis === 'healthy';

        return res.status(isReady ? 200 : 503).json({
            status: isReady ? 'ready' : 'not_ready',
            service: 'nodeq-api',
            checks,
            timestamp: new Date().toISOString()
        });
    });

    // Operational metrics are derived from PostgreSQL and Redis source data.
    app.get('/metrics', async (req, res) => {
        try {
            const jobMetrics = await pool.query(
                `SELECT
                    COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
                    COUNT(*) FILTER (WHERE status = 'running')::int AS running,
                    COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                    COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
                    COUNT(*) FILTER (WHERE status = 'dead_letter')::int AS dead_letter,
                    ROUND(
                        EXTRACT(
                            EPOCH FROM (
                                NOW() - MIN(created_at) FILTER (WHERE status = 'queued')
                            )
                        )
                    )::int AS oldest_queued_job_age_seconds
                 FROM jobs`
            );

            const outboxMetrics = await pool.query(
                `SELECT
                    COUNT(*) FILTER (WHERE published_at IS NULL)::int AS pending,
                    COUNT(*) FILTER (WHERE published_at IS NOT NULL)::int AS published,
                    ROUND(
                        EXTRACT(
                            EPOCH FROM (
                                NOW() - MIN(created_at) FILTER (WHERE published_at IS NULL)
                            )
                        )
                    )::int AS oldest_unpublished_event_age_seconds
                 FROM outbox`
            );

            let redisStreamMetrics = {
                available: false,
                stream: STREAM_NAME,
                consumerGroup: CONSUMER_GROUP,
                groupFound: false,
                pending: null,
                lag: null
            };

            try {
                if (!redisClient) {
                    throw new Error('Redis client not configured');
                }

                const groups = await redisClient.xinfo('GROUPS', STREAM_NAME);

const groupInfo = groups
    .map(entry => parseRedisInfo(entry))
    .find(entry => entry.name === CONSUMER_GROUP);

                redisStreamMetrics = {
                    available: true,
                    stream: STREAM_NAME,
                    consumerGroup: CONSUMER_GROUP,
                    groupFound: Boolean(groupInfo),
                    pending: groupInfo ? Number(groupInfo.pending) : null,
                    lag: groupInfo && groupInfo.lag !== undefined
                        ? Number(groupInfo.lag)
                        : null
                };
            } catch (error) {
                logger.error(
                    { err: error, requestId: req.requestId },
                    'Redis stream metrics unavailable'
                );
            }

            
const metrics = {
    jobs: {
        total: jobMetrics.rows[0].total,
        queued: jobMetrics.rows[0].queued,
        running: jobMetrics.rows[0].running,
        completed: jobMetrics.rows[0].completed,
        failed: jobMetrics.rows[0].failed,
        dead_letter: jobMetrics.rows[0].dead_letter
    },
    outbox: {
        pending: outboxMetrics.rows[0].pending,
        published: outboxMetrics.rows[0].published
    },
    jobAges: {
        oldestQueuedJobAgeSeconds:
            jobMetrics.rows[0].oldest_queued_job_age_seconds
    },
    outboxAges: {
        oldestUnpublishedEventAgeSeconds:
            outboxMetrics.rows[0].oldest_unpublished_event_age_seconds
    },
    redisStreams: redisStreamMetrics,
    databasePool: {
        totalConnections: pool.totalCount,
        idleConnections: pool.idleCount,
        waitingRequests: pool.waitingCount
    },
    timestamp: new Date().toISOString()
};


            logger.info(
                { requestId: req.requestId },
                'Operational metrics retrieved'
            );

            return res.status(200).json(metrics);
        } catch (error) {
            logger.error(
                { err: error, requestId: req.requestId },
                'Failed to retrieve operational metrics'
            );

            return res.status(500).json({
                error: 'Internal server error'
            });
        }
    });


    const UUID_REGEX =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // Fetch job status.
    app.get('/status/:jobId', async (req, res) => {
        const { jobId } = req.params;

        try {
            if (!UUID_REGEX.test(jobId)) {
                logger.warn(
                    { requestId: req.requestId, jobId },
                    'Invalid job ID supplied'
                );

                return res.status(400).json({ error: 'Invalid job ID' });
            }

            const result = await pool.query(
                'SELECT * FROM jobs WHERE id = $1',
                [jobId]
            );

            if (result.rows.length === 0) {
                logger.warn(
                    { requestId: req.requestId, jobId },
                    'Job not found'
                );

                return res.status(404).json({ error: 'Job not found' });
            }

            logger.info(
                {
                    requestId: req.requestId,
                    jobId,
                    status: result.rows[0].status
                },
                'Job status retrieved'
            );

            return res.status(200).json(result.rows[0]);
        } catch (error) {
            logger.error(
                { err: error, requestId: req.requestId, jobId },
                'Failed to fetch job'
            );

            return res.status(500).json({
                error: 'Internal server error'
            });
        }
    });

    // Submit a job and its outbox event in one PostgreSQL transaction.
    app.post('/submit', async (req, res) => {
        const {
            type,
            payload,
            priority = 0
        } = req.body || {};

        if (!type || payload === undefined || payload === null) {
            logger.warn(
                { requestId: req.requestId },
                'Job submission rejected: missing type or payload'
            );

            return res.status(400).json({
                error: 'Missing type or payload'
            });
        }

        const normalizedPriority =
            priority === 'high' ? 10 :
            Number.isInteger(priority) ? priority : null;

        if (normalizedPriority === null) {
            logger.warn(
                { requestId: req.requestId, priority },
                'Job submission rejected: invalid priority'
            );

            return res.status(400).json({
                error: 'Priority must be an integer or high'
            });
        }

        const idempotencyKey = req.get('Idempotency-Key') || null;
        const jobId = uuidv4();
        let client;

        try {
            const connectionStart = Date.now();
            client = await pool.connect();
            const connectionWaitMs = Date.now() - connectionStart;

            logger.info(
                {
                    requestId: req.requestId,
                    connectionWaitMs,
                    poolTotal: pool.totalCount,
                    poolIdle: pool.idleCount,
                    poolWaiting: pool.waitingCount
                },
                'Database connection acquired'
            );

            const transactionStart = Date.now();
            await client.query('BEGIN');

            const jobResult = await client.query(
                `INSERT INTO jobs
                    (id, type, payload, priority, idempotency_key)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (idempotency_key) DO NOTHING
                 RETURNING id`,
                [
                    jobId,
                    type,
                    JSON.stringify(payload),
                    normalizedPriority,
                    idempotencyKey
                ]
            );

            let finalJobId;
            let isDuplicate = false;

            if (jobResult.rows.length > 0) {
                finalJobId = jobResult.rows[0].id;

                await client.query(
                    `INSERT INTO outbox
                        (job_id, event_type, payload)
                     VALUES ($1, $2, $3)`,
                    [
                        finalJobId,
                        'job.created',
                        JSON.stringify({
                            jobId: finalJobId,
                            type,
                            payload,
                            priority: normalizedPriority
                        })
                    ]
                );
            } else {
                const existing = await client.query(
                    `SELECT id FROM jobs WHERE idempotency_key = $1`,
                    [idempotencyKey]
                );

                if (existing.rows.length === 0) {
                    throw new Error('Could not resolve existing job');
                }

                finalJobId = existing.rows[0].id;
                isDuplicate = true;
            }

            await client.query('COMMIT');
            const transactionDurationMs = Date.now() - transactionStart;

            logger.info(
                {
                    requestId: req.requestId,
                    transactionDurationMs,
                    duplicate: isDuplicate
                },
                'Database transaction completed'
            );

            logger.info(
                {
                    requestId: req.requestId,
                    jobId: finalJobId,
                    type,
                    priority: normalizedPriority,
                    duplicate: isDuplicate,
                    idempotencyKey
                },
                isDuplicate
                    ? 'Duplicate job submission received'
                    : 'Job submitted successfully'
            );

            return res.status(202).json({
                message: isDuplicate
                    ? 'Job already submitted'
                    : 'Job accepted',
                jobId: finalJobId,
                duplicate: isDuplicate
            });
        } catch (error) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    logger.error(
                        { err: rollbackError, requestId: req.requestId },
                        'Transaction rollback failed'
                    );
                }
            }

            logger.error(
                { err: error, requestId: req.requestId, type },
                'Job submission failed'
            );

            return res.status(500).json({
                error: 'Internal server error'
            });
        } finally {
            if (client) {
                client.release();
            }
        }
    });

    return app;
}

// Start the API only when this file is executed directly.
if (require.main === module) {
    const pool = require('../database/db');
    const { redis: redisClient } = require('../queue');
    const app = createApp(pool, redisClient);
    const port = process.env.PORT || 3000;

    const server = app.listen(port, () => {
        logger.info({ port }, 'Client API listening');
    });

    let shuttingDown = false;

    async function handleShutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;

        logger.info({ signal }, 'API shutdown initiated');

        // Stop accepting new requests before closing dependencies.
        server.close(async error => {
            if (error) {
                logger.error(
                    { err: error },
                    'HTTP server shutdown error'
                );
            }

            try {
                await redisClient.quit();
                logger.info('Redis connection closed');
            } catch (shutdownError) {
                logger.error(
                    { err: shutdownError },
                    'Redis shutdown error'
                );
            }

            try {
                await pool.end();
                logger.info('PostgreSQL pool closed');
            } catch (shutdownError) {
                logger.error(
                    { err: shutdownError },
                    'PostgreSQL shutdown error'
                );
            }

            logger.info('API shutdown complete');

            if (process.connected) {
                process.disconnect();
            }
        });
    }

    process.on('SIGINT', () => handleShutdown('SIGINT'));
    process.on('SIGTERM', () => handleShutdown('SIGTERM'));
    process.on('message', message => {
        if (message?.type === 'shutdown') {
            handleShutdown('IPC');
        }
    });
}

module.exports = createApp;
