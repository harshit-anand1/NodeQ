
const {
    redis,
    STREAM_NAME,
    CONSUMER_GROUP
} = require('../queue');

const {
    claimJob,
    completeJob,
    failJob,
    renewLease
} = require('./job-store');

const { executeJob } = require('./handlers');
const logger = require('../utils/logger');

const PENDING_IDLE_MS = 65000;
const RECOVERY_BATCH_SIZE = 10;

let pendingCursor = '0-0';

const WORKER_ID = `worker-${process.pid}`;

const pool = require('../database/db');

let shuttingDown = false;

const SHUTDOWN_TIMEOUT_MS = 30000;
let shutdownTimer = null;

function handleShutdown(signal) {
    if (shuttingDown) return;

    logger.info(
        { signal, workerId: WORKER_ID },
        'Graceful shutdown initiated'
    );

    shuttingDown = true;

    shutdownTimer = setTimeout(() => {
        logger.fatal(
            { workerId: WORKER_ID },
            'Graceful shutdown timeout exceeded. Forcing worker termination'
        );

        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

process.on('message', message => {
    if (message?.type === 'shutdown') {
        handleShutdown('IPC');
    }
});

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

const HEARTBEAT_INTERVAL = 20000;

function startHeartbeat(jobId, workerId) {
    let lostLease = false;
    let heartbeatInProgress = false;

    const timer = setInterval(async () => {
        if (heartbeatInProgress || lostLease) return;

        heartbeatInProgress = true;

        try {
            const renewed = await renewLease(jobId, workerId);

            if (!renewed) {
                lostLease = true;

                logger.error(
                    { jobId, workerId },
                    'Worker lease lost'
                );

                clearInterval(timer);
            } else {
                logger.debug(
                    { jobId, workerId },
                    'Worker lease renewed'
                );
            }
        } catch (error) {
            lostLease = true;

            logger.error(
                { err: error, jobId, workerId },
                'Heartbeat failed'
            );

            clearInterval(timer);
        } finally {
            heartbeatInProgress = false;
        }
    }, HEARTBEAT_INTERVAL);

    return {
        async stop() {
            clearInterval(timer);

            // Wait for an in-progress heartbeat to finish.
            while (heartbeatInProgress) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }

            return !lostLease;
        }
    };
}

async function processMessage(messageId, fields) {
    const event = parseFields(fields);

    if (!event.jobId || !event.eventType) {
        throw new Error(`Invalid stream message: ${messageId}`);
    }

    logger.info(
        {
            jobId: event.jobId,
            eventType: event.eventType,
            messageId,
            workerId: WORKER_ID
        },
        'Job message received'
    );

    const claim = await claimJob(event.jobId, WORKER_ID);

    if (!claim.acquired) {
        logger.info(
            {
                jobId: event.jobId,
                messageId,
                workerId: WORKER_ID,
                reason: claim.reason
            },
            'Job not acquired'
        );

        if (
            claim.reason === 'not_ready' ||
            claim.reason === 'already_running'
        ) {
            return;
        }

        await acknowledge(messageId);
        return;
    }

    logger.info(
        {
            jobId: claim.job.id,
            workerId: WORKER_ID,
            attempt: claim.job.attempts
        },
        'Job processing started'
    );

    const heartbeat = startHeartbeat(claim.job.id, WORKER_ID);

    let processingError = null;

    try {
        await executeJob(claim.job);
    } catch (error) {
        processingError = error;
    }

    const leaseValid = await heartbeat.stop();

    if (!leaseValid) {
        logger.error(
            {
                jobId: claim.job.id,
                workerId: WORKER_ID,
                messageId
            },
            'Job left pending because worker lost ownership'
        );

        return;
    }

    if (processingError) {
        try {
            await failJob(
                claim.job.id,
                WORKER_ID,
                processingError
            );

            logger.warn(
                {
                    err: processingError,
                    jobId: claim.job.id,
                    workerId: WORKER_ID,
                    attempt: claim.job.attempts
                },
                'Job failure recorded'
            );

            await acknowledge(messageId);
        } catch (error) {
            logger.error(
                {
                    err: error,
                    jobId: claim.job.id,
                    workerId: WORKER_ID,
                    messageId
                },
                'Could not record job failure'
            );
        }

        return;
    }

    try {
        await completeJob(claim.job.id, WORKER_ID);

        logger.info(
            {
                jobId: claim.job.id,
                workerId: WORKER_ID
            },
            'Job completed'
        );

        await acknowledge(messageId);
    } catch (error) {
        logger.error(
            {
                err: error,
                jobId: claim.job.id,
                workerId: WORKER_ID,
                messageId
            },
            'Could not complete job'
        );
    }
}

async function startConsumer() {
    logger.info(
        { workerId: WORKER_ID },
        'Worker started'
    );

    try {
        while (!shuttingDown) {
            try {
                await recoverPendingMessages();

                // Don't fetch new messages if shutdown was requested.
                if (shuttingDown) break;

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

                if (shuttingDown) {
                    logger.info(
                        { workerId: WORKER_ID },
                        'Shutdown requested. Leaving newly received messages pending'
                    );

                    break;
                }

                if (!messages) continue;

                for (const [, entries] of messages) {
                    for (const [messageId, fields] of entries) {
                        if (shuttingDown) break;

                        try {
                            await processMessage(messageId, fields);
                        } catch (error) {
                            logger.error(
                                {
                                    err: error,
                                    messageId,
                                    workerId: WORKER_ID
                                },
                                'Message processing error'
                            );
                        }
                    }

                    if (shuttingDown) break;
                }
            } catch (error) {
                if (shuttingDown) break;

                logger.error(
                    { err: error, workerId: WORKER_ID },
                    'Consumer error'
                );

                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }
    } catch (error) {
        logger.fatal(
            { err: error, workerId: WORKER_ID },
            'Fatal consumer error'
        );
    } finally {
        logger.info(
            { workerId: WORKER_ID },
            'Closing worker connections'
        );

        try {
            await redis.quit();
        } catch (error) {
            logger.error(
                { err: error, workerId: WORKER_ID },
                'Redis shutdown error'
            );
        }

        try {
            await pool.end();
        } catch (error) {
            logger.error(
                { err: error, workerId: WORKER_ID },
                'PostgreSQL shutdown error'
            );
        }

        if (shutdownTimer) {
            clearTimeout(shutdownTimer);
        }

        logger.info(
            { workerId: WORKER_ID },
            'Worker shutdown complete'
        );
        if (process.connected) {
    process.disconnect();
}
    }
}

async function recoverPendingMessages() {
    const result = await redis.xautoclaim(
        STREAM_NAME,
        CONSUMER_GROUP,
        WORKER_ID,
        PENDING_IDLE_MS,
        pendingCursor,
        'COUNT',
        RECOVERY_BATCH_SIZE
    );

    const [nextCursor, entries, deletedIds] = result;

    pendingCursor = nextCursor || '0-0';

    if (deletedIds && deletedIds.length > 0) {
        logger.warn(
            {
                workerId: WORKER_ID,
                deletedMessageIds: deletedIds
            },
            'Deleted pending message IDs detected'
        );
    }

    for (const [messageId, fields] of entries) {
        if (shuttingDown) break;

        logger.info(
            { messageId, workerId: WORKER_ID },
            'Recovering pending message'
        );

        try {
            await processMessage(messageId, fields);
        } catch (error) {
            logger.error(
                {
                    err: error,
                    messageId,
                    workerId: WORKER_ID
                },
                'Pending message recovery failed'
            );
        }
    }
}

startConsumer();
