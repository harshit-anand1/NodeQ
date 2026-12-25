
const {
    redis,
    STREAM_NAME,
    CONSUMER_GROUP
} = require('../queue');

const {
    claimJob,
    completeJob,
    failJob
} = require('./job-store');

const { executeJob } = require('./handlers');

const WORKER_ID = `worker-${process.pid}`;

function parseFields(fields) {
    const data = {};

    for (let i = 0; i < fields.length; i += 2) {
        data[fields[i]] = fields[i + 1];
    }

    return data;
}

async function acknowledge(messageId) {
    await redis.xack(
        STREAM_NAME,
        CONSUMER_GROUP,
        messageId
    );
}

async function processMessage(messageId, fields) {
    const event = parseFields(fields);

    if (!event.jobId || !event.eventType) {
        throw new Error(`Invalid stream message: ${messageId}`);
    }

    console.log('Received job:', event.jobId, event.eventType);

    const claim = await claimJob(event.jobId, WORKER_ID);

    if (!claim.acquired) {
        console.log('Job not acquired:', claim.reason);

        if (claim.reason === 'not_ready') {
            // Leave pending. Recovery logic will handle it.
            return;
        }

        // Duplicate, missing or terminal job.
        await acknowledge(messageId);
        return;
    }

    try {
        await executeJob(claim.job);

        await completeJob(claim.job.id, WORKER_ID);

        console.log('Job completed:', claim.job.id);

        await acknowledge(messageId);

    } catch (error) {
        console.error('Job execution failed:', error.message);

        // Persist failure and retry/DLQ decision before acknowledging.
        await failJob(claim.job.id, WORKER_ID, error);

        console.log('Job failure recorded:', claim.job.id);

        await acknowledge(messageId);
    }
}

async function startConsumer() {
    console.log(`Worker ${WORKER_ID} started`);

    while (true) {
        try {
            const messages = await redis.xreadgroup(
                'GROUP',
                CONSUMER_GROUP,
                WORKER_ID,
                'COUNT',
                1,
                'BLOCK',
                5000,
                'STREAMS',
                STREAM_NAME,
                '>'
            );

            if (!messages) continue;

            for (const [, entries] of messages) {
                for (const [messageId, fields] of entries) {
                    try {
                        await processMessage(messageId, fields);
                    } catch (error) {
                        console.error(
                            'Message processing error:',
                            messageId,
                            error.message
                        );
                    }
                }
            }
        } catch (error) {
            console.error('Consumer error:', error);
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }
}

startConsumer();
