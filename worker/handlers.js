
const logger = require('../utils/logger');

async function processEmail(job) {
    logger.info(
        {
            jobId: job.id,
            recipient: job.payload.to
        },
        'Processing email job'
    );

    if (job.payload.to === 'fail-test@example.com') {
        throw new Error('Intentional failure for retry testing');
    }

    await new Promise(resolve => setTimeout(resolve, 2000));

    logger.info(
        { jobId: job.id },
        'Email job processed'
    );
}

async function processBenchmark(job) {
    // Simulate lightweight background processing.
    return {
        processed: true,
        jobId: job.id
    };
}

const handlers = {
    email: processEmail,
    benchmark: processBenchmark
};

async function executeJob(job) {
    const handler = handlers[job.type];

    if (!handler) {
        throw new Error(`No handler registered for job type: ${job.type}`);
    }

    return handler(job);
}

module.exports = { executeJob };
