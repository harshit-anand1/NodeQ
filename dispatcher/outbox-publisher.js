
const pool = require('../database/db');
const Redis = require('ioredis');
const { randomUUID } = require('crypto');

const redis = new Redis(
    process.env.REDIS_URL || 'redis://localhost:6379'
);

const PUBLISHER_ID = `publisher-${randomUUID()}`;
const BATCH_SIZE = 10;
const LEASE_SECONDS = 60;
const STREAM_NAME = 'nodeq:jobs';

const sleep = (ms) =>
    new Promise(resolve => setTimeout(resolve, ms));

// Phase 1: Claim events in a short database transaction
async function claimBatch() {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(
            `WITH candidates AS (
                SELECT id
                FROM outbox
                WHERE published_at IS NULL
                  AND (
                      claimed_until IS NULL
                      OR claimed_until < NOW()
                  )
                      AND available_at <= NOW()
                ORDER BY id
                LIMIT $1
                FOR UPDATE SKIP LOCKED
            )
            UPDATE outbox AS o
            SET claimed_by = $2,
                claimed_until = NOW() + ($3 * INTERVAL '1 second'),
                attempts = attempts + 1
            FROM candidates
            WHERE o.id = candidates.id
            RETURNING o.id, o.job_id, o.event_type, o.payload`,
            [BATCH_SIZE, PUBLISHER_ID, LEASE_SECONDS]
        );

        await client.query('COMMIT');

        return result.rows;

    } catch (err) {
        await client.query('ROLLBACK');
        throw err;

    } finally {
        client.release();
    }
}

// Phase 2: Publish outside the database transaction
async function publishEvent(event) {
    await redis.xadd(
        STREAM_NAME,
        '*',
        'eventId', String(event.id),
        'jobId', event.job_id,
        'eventType', event.event_type,
        'payload', JSON.stringify(event.payload)
    );
}

// Phase 3: Acknowledge successful publication
async function acknowledgeEvent(eventId) {
    const result = await pool.query(
        `UPDATE outbox
         SET published_at = NOW(),
             claimed_by = NULL,
             claimed_until = NULL,
             last_error = NULL
         WHERE id = $1
           AND claimed_by = $2
           AND published_at IS NULL`,
        [eventId, PUBLISHER_ID]
    );

    if (result.rowCount !== 1) {
        throw new Error(`Could not acknowledge event ${eventId}`);
    }
}

// Record failure. The lease remains until expiry.
async function recordFailure(eventId, error) {
    await pool.query(
        `UPDATE outbox
         SET last_error = $1
         WHERE id = $2
           AND claimed_by = $3
           AND published_at IS NULL`,
        [error.message, eventId, PUBLISHER_ID]
    );
}

async function publishBatch() {
    const events = await claimBatch();

    for (const event of events) {
        try {
            await publishEvent(event);
            await acknowledgeEvent(event.id);

            console.log(`Published event ${event.id}`);

        } catch (err) {
            console.error(
                `Failed event ${event.id}:`,
                err.message
            );

            await recordFailure(event.id, err);
        }
    }

    return events.length;
}

async function startPublisher() {
    console.log(`Publisher started: ${PUBLISHER_ID}`);

    while (true) {
        try {
            const count = await publishBatch();

            if (count === 0) {
                await sleep(1000);
            }

        } catch (err) {
            console.error('Publisher error:', err.message);
            await sleep(2000);
        }
    }
}

startPublisher();
