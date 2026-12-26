
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const logger = require('../utils/logger');

function createApp(pool, redisClient)  {
    const app = express();

    app.use(express.json());

    // Liveness check
app.get('/health', (req, res) => {
    return res.status(200).json({
        status: 'alive',
        service: 'nodeq-api',
        timestamp: new Date().toISOString()
    });
});

// Readiness check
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
            { err: error },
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
            { err: error },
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



// Operational metrics
app.get('/metrics', async (req, res) => {
    try {
        const jobMetrics = await pool.query(
            `SELECT
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
                COUNT(*) FILTER (WHERE status = 'running')::int AS running,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
                COUNT(*) FILTER (WHERE status = 'dead_letter')::int AS dead_letter
             FROM jobs`
        );

        const outboxMetrics = await pool.query(
            `SELECT
                COUNT(*) FILTER (
                    WHERE published_at IS NULL
                )::int AS pending,
                COUNT(*) FILTER (
                    WHERE published_at IS NOT NULL
                )::int AS published
             FROM outbox`
        );

        const metrics = {
            jobs: jobMetrics.rows[0],
            outbox: outboxMetrics.rows[0],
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





    // Request correlation ID and request logging.
    app.use((req, res, next) => {
        req.requestId = uuidv4();

        res.setHeader('X-Request-Id', req.requestId);

        logger.info(
            {
                requestId: req.requestId,
                method: req.method,
                path: req.path
            },
            'Incoming API request'
        );

        next();
    });

    const UUID_REGEX =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // Fetch job status
    app.get('/status/:jobId', async (req, res) => {
        const { jobId } = req.params;

        try {
            if (!UUID_REGEX.test(jobId)) {
                logger.warn(
                    {
                        requestId: req.requestId,
                        jobId
                    },
                    'Invalid job ID supplied'
                );

                return res.status(400).json({
                    error: 'Invalid job ID'
                });
            }

            const result = await pool.query(
                'SELECT * FROM jobs WHERE id = $1',
                [jobId]
            );

            if (result.rows.length === 0) {
                logger.warn(
                    {
                        requestId: req.requestId,
                        jobId
                    },
                    'Job not found'
                );

                return res.status(404).json({
                    error: 'Job not found'
                });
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

        } catch (err) {
            logger.error(
                {
                    err,
                    requestId: req.requestId,
                    jobId
                },
                'Failed to fetch job'
            );

            return res.status(500).json({
                error: 'Internal server error'
            });
        }
    });

    // Submit a job
    app.post('/submit', async (req, res) => {
        const { type, payload, priority = 0 } = req.body;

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
                {
                    requestId: req.requestId,
                    priority
                },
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
            client = await pool.connect();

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
                    `SELECT id FROM jobs
                     WHERE idempotency_key = $1`,
                    [idempotencyKey]
                );

                if (existing.rows.length === 0) {
                    throw new Error('Could not resolve existing job');
                }

                finalJobId = existing.rows[0].id;
                isDuplicate = true;
            }

            await client.query('COMMIT');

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

        } catch (err) {
            if (client) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    logger.error(
                        {
                            err: rollbackError,
                            requestId: req.requestId
                        },
                        'Transaction rollback failed'
                    );
                }
            }

            logger.error(
                {
                    err,
                    requestId: req.requestId,
                    type
                },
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

// Start a real server only when this file is executed directly.
if (require.main === module) {
    const pool = require('../database/db');
const { redis } = require('../queue');
const app = createApp(pool, redis);
    const PORT = 3000;

    app.listen(PORT, () => {
        logger.info(
            { port: PORT },
            'Client API listening'
        );
    });
}

module.exports = createApp;

