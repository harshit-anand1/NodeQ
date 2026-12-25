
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

    console.log(`\n${signal} received. Starting graceful shutdown...`);
    shuttingDown = true;

    shutdownTimer = setTimeout(() => {
        console.error(
            'Graceful shutdown timeout exceeded. Forcing worker termination.'
        );

        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
}
process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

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
                console.error('Worker lease lost:', jobId);
                clearInterval(timer);
            } else {
                console.log('Worker lease renewed:', jobId);
            }
        } catch (error) {
            lostLease = true;
            console.error('Heartbeat failed:', error.message);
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

    console.log('Received job:', event.jobId, event.eventType);

    const claim = await claimJob(event.jobId, WORKER_ID);

    if (!claim.acquired) {
        console.log('Job not acquired:', claim.reason);

        if (claim.reason === 'not_ready' || claim.reason=== 'already_running') {
            return;
        }

        await acknowledge(messageId);
        return;
    }

    const heartbeat = startHeartbeat(claim.job.id, WORKER_ID);

    let processingError = null;

    try {
        await executeJob(claim.job);
    } catch (error) {
        processingError = error;
    }

    const leaseValid = await heartbeat.stop();

    if (!leaseValid) {
        console.error(
            'Job left pending because worker lost ownership:',
            claim.job.id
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

            console.log('Job failure recorded:', claim.job.id);

            await acknowledge(messageId);
        } catch (error) {
            console.error('Could not record job failure:', error.message);
        }

        return;
    }

    try {
        await completeJob(claim.job.id, WORKER_ID);

        console.log('Job completed:', claim.job.id);

        await acknowledge(messageId);
    } catch (error) {
        console.error('Could not complete job:', error.message);
    }
}

//before the shutdown introduction
//  async function startConsumer() {
//     console.log(`Worker ${WORKER_ID} started`);

//     while (!shuttingDown) {
//         try {
//             await recoverPendingMessages();
//             const messages = await redis.xreadgroup(
//                 'GROUP',
//                 CONSUMER_GROUP,
//                 WORKER_ID,
//                 'COUNT',
//                 1,
//                 'BLOCK',
//                 5000,
//                 'STREAMS',
//                 STREAM_NAME,
//                 '>'
//             );

//             if (shuttingDown) {
//                 console.log('Shutdown requested. Leaving newly received messages pending.');
//                 break;
//             }

//             if (!messages) continue;

//             for (const [, entries] of messages) {
//                 for (const [messageId, fields] of entries) {
//                     try {
//                         await processMessage(messageId, fields);
//                     } catch (error) {
//                         console.error(
//                             'Message processing error:',
//                             messageId,
//                             error.message
//                         );
//                     }
//                 }
//             }
//         } catch (error) {
//             console.error('Consumer error:', error);
//             await new Promise(resolve => setTimeout(resolve, 2000));
//         }
//     }
// }

async function startConsumer() {
    console.log(`Worker ${WORKER_ID} started`);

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
                    console.log(
                        'Shutdown requested. Leaving newly received messages pending.'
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
                            console.error(
                                'Message processing error:',
                                messageId,
                                error.message
                            );
                        }
                    }

                    if (shuttingDown) break;
                }
            } catch (error) {
                if (shuttingDown) break;

                console.error('Consumer error:', error);
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }
    } catch (error) {
        console.error('Fatal consumer error:', error);
    } finally {
    console.log('Closing worker connections...');

    try {
        await redis.quit();
    } catch (error) {
        console.error('Redis shutdown error:', error.message);
    }

    try {
        await pool.end();
    } catch (error) {
        console.error('PostgreSQL shutdown error:', error.message);
    }

    if (shutdownTimer) {
        clearTimeout(shutdownTimer);
    }

    console.log('Worker shutdown complete.');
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
        console.warn('Deleted pending message IDs:', deletedIds);
    }

    for (const [messageId, fields] of entries) {
        if(shuttingDown) break;
        console.log('Recovering pending message:', messageId);

        try {
            await processMessage(messageId, fields);
        } catch (error) {
            console.error(
                'Pending message recovery failed:',
                messageId,
                error.message
            );
        }
    }
}

startConsumer();
