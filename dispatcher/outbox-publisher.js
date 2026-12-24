const pool = require('../database/db');
const Redis = require('ioredis');

const redis = new Redis(
    process.env.REDIS_URL || 'redis://localhost:6379'
);

const BATCH_SIZE = 10;
const STREAM_NAME = 'nodeq:jobs';

async function publishBatch(){
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(
             `SELECT id, job_id, event_type, payload
             FROM outbox
             WHERE published_at IS NULL
             ORDER BY id
             LIMIT $1
             FOR UPDATE SKIP LOCKED`,
            [BATCH_SIZE]
        );

        for(const event of result.rows){
            await redis.xadd(
                  STREAM_NAME,
                '*',
                'eventId', String(event.id),
                'jobId', event.job_id,
                'eventType', event.event_type,
                'payload', JSON.stringify(event.payload)
            );


             await client.query(
                `UPDATE outbox
                 SET published_at = NOW(),
                     attempts = attempts + 1
                 WHERE id = $1`,
                [event.id]
            );
        }

        await client.query('COMMIT');

        return result.rows.length;
    }

    catch (err){
        await client.query('ROLLBACK');
        throw err;
    }
    finally {
        client.release();
    }
}

async function startPublisher(){

    console.log('NodeQ Outbox Publisher started');
     while (true) {
        try {
            const published = await publishBatch();

            if (published === 0) {
                await new Promise(resolve => setTimeout(resolve, 1000));
            } else {
                console.log(`Published ${published} events`);
            }

        } catch (err) {
            console.error('Publisher error:', err.message);
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }

}

startPublisher();