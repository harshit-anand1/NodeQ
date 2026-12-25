
const express = require('express');
const { v4: uuidv4 } = require('uuid');

function createApp(pool) {
    const app = express();
    app.use(express.json());

    const UUID_REGEX =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // Fetch job status
    app.get('/status/:jobId', async (req, res) => {
        try {
            const { jobId } = req.params;

            if (!UUID_REGEX.test(jobId)) {
                return res.status(400).json({ error: 'Invalid job ID' });
            }

            const result = await pool.query(
                'SELECT * FROM jobs WHERE id = $1',
                [jobId]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({ error: 'Job not found' });
            }

            return res.status(200).json(result.rows[0]);

        } catch (err) {
            console.error('Failed to fetch job:', err);
            return res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Submit a job
    app.post('/submit', async (req, res) => {
        const { type, payload, priority = 0 } = req.body;

        if (!type || payload === undefined || payload === null) {
            return res.status(400).json({
                error: 'Missing type or payload'
            });
        }

        const normalizedPriority =
            priority === 'high' ? 10 :
            Number.isInteger(priority) ? priority : null;

        if (normalizedPriority === null) {
            return res.status(400).json({
                error: 'Priority must be an integer or high'
            });
        }

        const idempotencyKey = req.get('Idempotency-Key') || null;
        const jobId = uuidv4();

        const client = await pool.connect();

        try {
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

            return res.status(202).json({
                message: isDuplicate
                    ? 'Job already submitted'
                    : 'Job accepted',
                jobId: finalJobId,
                duplicate: isDuplicate
            });

        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Job submission failed:', err);

            return res.status(500).json({
                error: 'Internal server error'
            });

        } finally {
            client.release();
        }
    });

    return app;
}

// Start a real server only when this file is executed directly.
if (require.main === module) {
    const pool = require('../database/db');
    const app = createApp(pool);

    const PORT = 3000;

    app.listen(PORT, () => {
        console.log(`Client API listening on ${PORT}`);
    });
}

module.exports = createApp;
