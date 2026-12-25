const { claimJob } = require('./job-store');

async function main() {
    const result = await claimJob(
        'da7e16bf-94ec-42ab-a729-d9692154d5b2',
        'worker-2'
    );

    console.log('Reclaim result:', result);
    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});