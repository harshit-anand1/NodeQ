
async function processEmail(job) {
    console.log('Processing email job:', job.id);
    console.log('Recipient:', job.payload.to);
    if (job.payload.to === 'fail-test@example.com') {
    throw new Error('Intentional failure for retry testing');
}

    // Simulate email processing for now.
    await new Promise(resolve => setTimeout(resolve, 2000));

    console.log('Email job processed:', job.id);
}

const handlers = {
    email: processEmail
};

async function executeJob(job) {
    const handler = handlers[job.type];

    if (!handler) {
        throw new Error(`No handler registered for job type: ${job.type}`);
    }

    return handler(job);
}

module.exports = { executeJob };
