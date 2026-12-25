const { claimJob, failJob } = require('./job-store');

async function main() {
    const jobId = 'de1cc543-a2f7-4c1e-a443-6aa39a6ddf97';
    const workerId = 'failure-test-worker';

    const claim = await claimJob(jobId, workerId);

    console.log('Claim result:', claim);

    if (!claim.acquired) {
        throw new Error('Could not claim test job');
    }

    const result = await failJob(
        jobId,
        workerId,
        new Error('Simulated processing failure')
    );

    console.log('Failure result:', result);

    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});