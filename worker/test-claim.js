
const { claimJob } = require('./job-store');

async function main() {
    const jobId = 'da7e16bf-94ec-42ab-a729-d9692154d5b2';

    const first = await claimJob(jobId, 'worker-1');
    console.log('First claim:', first);

    const second = await claimJob(jobId, 'worker-2');
    console.log('Second claim:', second);

    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});