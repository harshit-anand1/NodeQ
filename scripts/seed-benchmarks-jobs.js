const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;

if (!DATABASE_URL || !REDIS_URL) {
    throw new Error('Set DATABASE_URL and REDIS_URL.');
}

const dbUrl = new URL(DATABASE_URL);
const redisUrl = new URL(REDIS_URL);

if (
    dbUrl.pathname !== '/nodeq_benchmark' ||
    !['localhost', '127.0.0.1'].includes(dbUrl.hostname) ||
    redisUrl.pathname !== '/2' ||
    !['localhost', '127.0.0.1'].includes(redisUrl.hostname)
) {
    throw new Error('Unsafe benchmark environment. Aborting.');
}
const axios = require('axios');

const API_URL = 'http://localhost:3000/submit';
const TOTAL_JOBS = 5000;
const CONCURRENCY = 25;

let nextJob = 0;
let succeeded = 0;
let failed = 0;

async function submitJobs() {
    while (true) {
        const index = nextJob++;

        if (index >= TOTAL_JOBS) {
            return;
        }

        try {
            await axios.post(API_URL, {
                type: 'benchmark',
                payload: {
                    to: `benchmark-${index}@example.com`
                },
                priority: 0
            });

            succeeded++;

            if (succeeded % 500 === 0) {
                console.log(`Submitted ${succeeded}/${TOTAL_JOBS}`);
            }
        } catch (error) {
            failed++;
            console.error(
                `Job ${index} failed:`,
                error.response?.data || error.message
            );
        }
    }
}

async function main() {
    console.log(`Submitting ${TOTAL_JOBS} jobs...`);

    await Promise.all(
        Array.from({ length: CONCURRENCY }, () => submitJobs())
    );

    console.log('\nWorkload generation finished.');
    console.log({ succeeded, failed });

    if (succeeded !== TOTAL_JOBS || failed !== 0) {
        process.exitCode = 1;
    }
}

main();
