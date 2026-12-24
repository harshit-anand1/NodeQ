
const { completeJob } = require('./job-store');

async function main() {
    const jobId = 'da7e16bf-94ec-42ab-a729-d9692154d5b2';

    const result = await completeJob(jobId, 'worker-1');

    console.log('Completion result:', result);

    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
