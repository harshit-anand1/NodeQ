const { fork } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const axios = require('axios');
const { Pool } = require('pg');
const Redis = require('ioredis');

const ROOT = path.resolve(__dirname, '..');

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;

const API_URL = 'http://localhost:3000';

const TOTAL_JOBS = Number(process.env.BENCHMARK_JOBS || 5000);
const REPETITIONS = Number(process.env.BENCHMARK_REPETITIONS || 5);
const WARMUPS = Number(process.env.BENCHMARK_WARMUPS ?? 1);
const WORKER_COUNTS = [1, 2, 4];

const SEED_CONCURRENCY = 25;
const COMPLETION_TIMEOUT_MS = 10 * 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 20000;
const RESOURCE_SAMPLE_INTERVAL_MS = 1000;

const activeProcesses = new Set();

let interrupted = false;
let pool;
let redis;

const sleep = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

function validateEnvironment() {
    if (!DATABASE_URL || !REDIS_URL) {
        throw new Error(
            'Set DATABASE_URL and REDIS_URL before running.'
        );
    }

    const dbUrl = new URL(DATABASE_URL);
    const redisUrl = new URL(REDIS_URL);

    const databaseName = decodeURIComponent(
        dbUrl.pathname.replace(/^\//, '')
    );

    const redisDatabase =
        redisUrl.pathname.replace(/^\//, '') || '0';

    if (databaseName !== 'nodeq_benchmark') {
        throw new Error(
            `Unsafe PostgreSQL database: ${databaseName}`
        );
    }

    if (!['localhost', '127.0.0.1'].includes(dbUrl.hostname)) {
        throw new Error('PostgreSQL must use localhost.');
    }

    if (redisDatabase !== '2') {
        throw new Error(
            `Unsafe Redis database: ${redisDatabase}. Expected 2.`
        );
    }

    if (!['localhost', '127.0.0.1'].includes(redisUrl.hostname)) {
        throw new Error('Redis must use localhost.');
    }

    if (!Number.isInteger(TOTAL_JOBS) || TOTAL_JOBS < 1) {
        throw new Error('BENCHMARK_JOBS must be a positive integer.');
    }

    if (!Number.isInteger(REPETITIONS) || REPETITIONS < 1) {
        throw new Error('BENCHMARK_REPETITIONS must be a positive integer.');
    }

    if (!Number.isInteger(WARMUPS) || WARMUPS < 0) {
        throw new Error('BENCHMARK_WARMUPS must be a non-negative integer.');
    }
}

function checkInterrupted() {
    if (interrupted) {
        throw new Error('Benchmark interrupted by user.');
    }
}

function startProcess(name, script) {
    console.log(`Starting ${name}...`);

    const child = fork(
        path.join(ROOT, script),
        [],
        {
            cwd: ROOT,
            env: {
                ...process.env,
                DATABASE_URL,
                REDIS_URL,
                DB_POOL_MAX: '10',
                LOG_LEVEL: process.env.LOG_LEVEL || 'warn',
                PORT: '3000'
            },
            stdio: ['inherit', 'inherit', 'inherit', 'ipc']
        }
    );

    child.processName = name;
    child.startupError = null;

    child.exitPromise = new Promise(resolve => {
        child.once('error', error => {
            child.startupError = error;
            resolve({ error });
        });

        child.once('exit', (code, signal) => {
            resolve({ code, signal });
        });
    });

    activeProcesses.add(child);

    return child;
}

function assertRunning(child) {
    if (child.startupError) {
        throw child.startupError;
    }

    if (
        child.exitCode !== null ||
        child.signalCode !== null
    ) {
        throw new Error(
            `${child.processName} exited unexpectedly.`
        );
    }
}

async function stopProcess(child) {
    if (!child) return;

    if (
        child.exitCode !== null ||
        child.signalCode !== null
    ) {
        activeProcesses.delete(child);
        return;
    }

    console.log(`Stopping ${child.processName}...`);

    if (child.connected) {
        child.send({ type: 'shutdown' });
    } else {
        child.kill();
    }

    const gracefulExit = await Promise.race([
        child.exitPromise.then(() => true),
        sleep(SHUTDOWN_TIMEOUT_MS).then(() => false)
    ]);

    if (!gracefulExit) {
        console.error(
            `${child.processName} did not exit gracefully.`
        );

        child.kill('SIGKILL');

        await Promise.race([
            child.exitPromise,
            sleep(5000)
        ]);
    }

    activeProcesses.delete(child);
}

async function cleanupProcesses() {
    for (const child of [...activeProcesses]) {
        await stopProcess(child);
    }
}

async function resetEnvironment() {
    checkInterrupted();

    console.log('\nResetting benchmark environment...');

    await pool.query(
        'TRUNCATE TABLE jobs, outbox, job_attempts RESTART IDENTITY CASCADE'
    );

    await redis.flushdb();

    await redis.xgroup(
        'CREATE',
        'nodeq:jobs',
        'nodeq-workers',
        '0',
        'MKSTREAM'
    );

    const result = await pool.query(
        'SELECT COUNT(*)::int AS count FROM jobs'
    );

    if (result.rows[0].count !== 0) {
        throw new Error('Database reset verification failed.');
    }

    console.log('Benchmark environment ready.');
}

async function waitForApi(apiProcess) {
    console.log('Waiting for API readiness...');

    const deadline = Date.now() + 30000;

    while (Date.now() < deadline) {
        checkInterrupted();
        assertRunning(apiProcess);

        try {
            const response = await axios.get(
                `${API_URL}/health/ready`,
                { timeout: 2000 }
            );

            if (response.status === 200) {
                console.log('API ready.');
                return;
            }
        } catch (error) {
            await sleep(500);
        }
    }

    throw new Error('API readiness timeout.');
}

async function seedJobs() {
    console.log(`Submitting ${TOTAL_JOBS} jobs...`);

    let nextJob = 0;
    let succeeded = 0;
    let failed = 0;

    async function submitWorker() {
        while (true) {
            checkInterrupted();

            const index = nextJob++;

            if (index >= TOTAL_JOBS) return;

            try {
                await axios.post(
                    `${API_URL}/submit`,
                    {
                        type: 'benchmark',
                        payload: {
                            to: `benchmark-${index}@example.com`
                        },
                        priority: 0
                    },
                    { timeout: 15000 }
                );

                succeeded++;

                if (succeeded % 500 === 0) {
                    console.log(
                        `Submitted ${succeeded}/${TOTAL_JOBS}`
                    );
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

    await Promise.all(
        Array.from(
            { length: SEED_CONCURRENCY },
            () => submitWorker()
        )
    );
        checkInterrupted();

    if (failed !== 0 || succeeded !== TOTAL_JOBS) {
        throw new Error(
            `Seeding failed. Success: ${succeeded}, failures: ${failed}`
        );
    }

    const result = await pool.query(
        `SELECT status, COUNT(*)::int AS count
         FROM jobs
         GROUP BY status`
    );

    const queued = result.rows.find(
        row => row.status === 'queued'
    );

    if (
        !queued ||
        queued.count !== TOTAL_JOBS ||
        result.rows.length !== 1
    ) {
        throw new Error('Unexpected database state after seeding.');
    }

    console.log(`Successfully seeded ${succeeded} jobs.`);
}

async function publishAllEvents() {
    checkInterrupted();

    const dispatcher = startProcess(
        'Dispatcher',
        'dispatcher/outbox-publisher.js'
    );

    const deadline = Date.now() + 120000;

    try {
        while (Date.now() < deadline) {
            checkInterrupted();
            assertRunning(dispatcher);

            const result = await pool.query(
                `SELECT COUNT(*)::int AS pending
                 FROM outbox
                 WHERE published_at IS NULL`
            );

            if (result.rows[0].pending === 0) {
                console.log('All outbox events published.');
                return;
            }

            await sleep(500);
        }

        throw new Error('Dispatcher publishing timeout.');

    } finally {
        await stopProcess(dispatcher);
    }
}

async function verifyPublishedEvents() {
    const result = await redis.xinfo(
        'GROUPS',
        'nodeq:jobs'
    );

    const group = result.find(
        item => item[1] === 'nodeq-workers'
    );

    if (!group) {
        throw new Error('Redis consumer group missing.');
    }

    const values = {};

    for (let i = 0; i < group.length; i += 2) {
        values[group[i]] = group[i + 1];
    }

    if (Number(values.lag) !== TOTAL_JOBS) {
        throw new Error(
            `Expected ${TOTAL_JOBS} events; Redis lag is ${values.lag}.`
        );
    }

    console.log(
        `Verified ${TOTAL_JOBS} published Redis events.`
    );
}

function readCpuCounters() {
    const cpus = os.cpus();

    let idle = 0;
    let total = 0;

    for (const cpu of cpus) {
        idle += cpu.times.idle;

        total += Object.values(cpu.times).reduce(
            (sum, value) => sum + value,
            0
        );
    }

    return { idle, total };
}

function createHostResourceMonitor() {
    let previousCpu = readCpuCounters();

    const cpuSamples = [];
    const memorySamplesMB = [];

    function sample() {
        const currentCpu = readCpuCounters();

        const idleDelta =
            currentCpu.idle - previousCpu.idle;

        const totalDelta =
            currentCpu.total - previousCpu.total;

        if (totalDelta > 0) {
            const utilization =
                (1 - idleDelta / totalDelta) * 100;

            cpuSamples.push(
                Math.max(0, Math.min(100, utilization))
            );
        }

        previousCpu = currentCpu;

        const usedMemory =
            (os.totalmem() - os.freemem()) /
            (1024 * 1024);

        memorySamplesMB.push(usedMemory);
    }

    sample();

    const interval = setInterval(
        sample,
        RESOURCE_SAMPLE_INTERVAL_MS
    );

    return {
        stop() {
            clearInterval(interval);
            sample();

            const average = values =>
                values.length
                    ? values.reduce(
                        (sum, value) => sum + value,
                        0
                    ) / values.length
                    : 0;

            return {
                cpuSampleCount: cpuSamples.length,

                averageHostCpuPercent: Number(
                    average(cpuSamples).toFixed(2)
                ),

                peakHostCpuPercent: Number(
                    (cpuSamples.length
                        ? Math.max(...cpuSamples)
                        : 0).toFixed(2)
                ),

                averageHostMemoryUsedMB: Number(
                    average(memorySamplesMB).toFixed(1)
                ),

                peakHostMemoryUsedMB: Number(
                    (memorySamplesMB.length
                        ? Math.max(...memorySamplesMB)
                        : 0).toFixed(1)
                )
            };
        }
    };
}

async function runWorkers(workerCount) {
    checkInterrupted();

    console.log(`\nStarting ${workerCount} worker(s)...`);

    const startedAt = process.hrtime.bigint();

    const resourceMonitor =
        createHostResourceMonitor();

    const workers = [];

    try {
        for (let i = 0; i < workerCount; i++) {
            workers.push(
                startProcess(
                    `Worker ${i + 1}`,
                    'worker/consumer.js'
                )
            );
        }

        const deadline =
            Date.now() + COMPLETION_TIMEOUT_MS;

        let completed = 0;
        let failed = 0;

        while (Date.now() < deadline) {
            checkInterrupted();

            for (const worker of workers) {
                assertRunning(worker);
            }

            const result = await pool.query(
                `SELECT
                    COUNT(*) FILTER (
                        WHERE status = 'completed'
                    )::int AS completed,

                    COUNT(*) FILTER (
                        WHERE status IN ('failed', 'dead_letter')
                    )::int AS failed

                 FROM jobs`
            );

            completed = result.rows[0].completed;
            failed = result.rows[0].failed;

            process.stdout.write(
                `\rCompleted: ${completed}/${TOTAL_JOBS}`
            );

            if (failed > 0) {
                throw new Error(
                    `${failed} jobs failed or entered dead-letter state.`
                );
            }

            if (completed === TOTAL_JOBS) {
                break;
            }

            await sleep(500);
        }

        if (completed !== TOTAL_JOBS) {
            throw new Error(
                `Completion timeout: ${completed}/${TOTAL_JOBS}`
            );
        }

        const finishedAt = process.hrtime.bigint();

        const wallClockSeconds =
            Number(finishedAt - startedAt) / 1e9;

        const distribution = await pool.query(
            `SELECT worker_id,
                    COUNT(*)::int AS completed_jobs
             FROM job_attempts
             WHERE status = 'completed'
             GROUP BY worker_id
             ORDER BY worker_id`
        );

        const resourceMetrics =
            resourceMonitor.stop();

        const resultData = {
            workerCount,
            totalJobs: TOTAL_JOBS,
            completedJobs: completed,
            failedJobs: failed,

            wallClockSeconds: Number(
                wallClockSeconds.toFixed(3)
            ),

            throughput: Number(
                (TOTAL_JOBS / wallClockSeconds).toFixed(2)
            ),

            workerDistribution: distribution.rows,
            resourceMetrics
        };

        console.log('\n\nRun completed:');

        console.log(
            JSON.stringify(resultData, null, 2)
        );

        return resultData;

    } finally {
        resourceMonitor.stop();

        for (const worker of workers) {
            await stopProcess(worker);
        }
    }
}

function median(values) {
    if (!values.length) return 0;

    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);

    if (sorted.length % 2 === 0) {
        return (sorted[middle - 1] + sorted[middle]) / 2;
    }

    return sorted[middle];
}

function average(values) {
    return values.length
        ? values.reduce((sum, value) => sum + value, 0) / values.length
        : 0;
}

function calculateSummary(results) {
    return WORKER_COUNTS.map(workerCount => {
        const runs = results.filter(
            result => result.workerCount === workerCount
        );

        const durations = runs.map(run => run.wallClockSeconds);
        const throughputs = runs.map(run => run.throughput);

        const totalJobs = runs.reduce(
            (sum, run) => sum + run.completedJobs,
            0
        );

        const totalSeconds = durations.reduce(
            (sum, duration) => sum + duration,
            0
        );

        return {
            workers: workerCount,
            repetitions: runs.length,

            medianThroughput: Number(
                median(throughputs).toFixed(2)
            ),

            averageThroughput: Number(
                average(throughputs).toFixed(2)
            ),

            aggregateThroughput: Number(
                (totalSeconds ? totalJobs / totalSeconds : 0).toFixed(2)
            ),

            medianDurationSeconds: Number(
                median(durations).toFixed(3)
            ),

            averageDurationSeconds: Number(
                average(durations).toFixed(3)
            ),

            minDurationSeconds: Number(
                (durations.length ? Math.min(...durations) : 0).toFixed(3)
            ),

            maxDurationSeconds: Number(
                (durations.length ? Math.max(...durations) : 0).toFixed(3)
            ),

            medianHostCpuPercent: Number(
                median(runs.map(
                    run => run.resourceMetrics.averageHostCpuPercent
                )).toFixed(2)
            ),

            medianHostMemoryUsedMB: Number(
                median(runs.map(
                    run => run.resourceMetrics.averageHostMemoryUsedMB
                )).toFixed(1)
            )
        };
    });
}

function shuffle(items) {
    const result = [...items];

    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));

        [result[i], result[j]] =
            [result[j], result[i]];
    }

    return result;
}

async function prepareAndRun(workerCount, phase, run) {
    console.log(
        `\n=== ${phase.toUpperCase()} | ${workerCount} WORKER(S) | RUN ${run} ===`
    );

    await resetEnvironment();

    const api = startProcess(
        'API',
        'client-api/index.js'
    );

    try {
        await waitForApi(api);
        await seedJobs();
    } finally {
        await stopProcess(api);
    }

    await publishAllEvents();
    await verifyPublishedEvents();

    const result = await runWorkers(workerCount);

    return {
        ...result,
        phase,
        run
    };
}

async function saveReport(
    results,
    warmupResults,
    executionOrder,
    reportTimestamp
) {
    const summary = calculateSummary(results);

    const reportsDirectory = path.join(
        ROOT,
        'reports'
    );

    fs.mkdirSync(reportsDirectory, {
        recursive: true
    });

    const jsonPath = path.join(
        reportsDirectory,
        `worker-benchmark-${reportTimestamp}.json`
    );

    const csvPath = path.join(
        reportsDirectory,
        `worker-benchmark-${reportTimestamp}.csv`
    );

    const report = {
        generatedAt: new Date().toISOString(),

        configuration: {
            totalJobsPerExperiment: TOTAL_JOBS,
            repetitionsPerWorkerConfiguration: REPETITIONS,
            warmupsPerWorkerConfiguration: WARMUPS,
            workerCounts: WORKER_COUNTS,
            randomizedMeasuredOrder: true,
            resourceSampleIntervalMs: RESOURCE_SAMPLE_INTERVAL_MS
        },

        measurementBoundary:
            'Starts immediately before worker processes are spawned; ends when PostgreSQL polling first confirms all jobs completed. Includes worker startup and completion-polling granularity. Excludes API seeding and outbox publishing.',

        resourceMeasurementNote:
            'CPU and memory are host-wide operating-system measurements, not per-process worker measurements. Other applications running on the machine can affect them.',

        executionOrder,
        warmupResults,
        results,
        summary
    };

    fs.writeFileSync(
        jsonPath,
        JSON.stringify(report, null, 2)
    );

    const csvRows = [
        [
            'phase',
            'workers',
            'run',
            'totalJobs',
            'completedJobs',
            'failedJobs',
            'wallClockSeconds',
            'throughputJobsPerSecond',
            'averageHostCpuPercent',
            'peakHostCpuPercent',
            'averageHostMemoryUsedMB',
            'peakHostMemoryUsedMB'
        ].join(',')
    ];

    for (const result of [...warmupResults, ...results]) {
        csvRows.push([
            result.phase,
            result.workerCount,
            result.run,
            result.totalJobs,
            result.completedJobs,
            result.failedJobs,
            result.wallClockSeconds,
            result.throughput,
            result.resourceMetrics.averageHostCpuPercent,
            result.resourceMetrics.peakHostCpuPercent,
            result.resourceMetrics.averageHostMemoryUsedMB,
            result.resourceMetrics.peakHostMemoryUsedMB
        ].join(','));
    }

    fs.writeFileSync(
        csvPath,
        csvRows.join('\n')
    );

    console.log('\n=== BENCHMARK SUMMARY ===');
    console.table(summary);

    console.log('\nReports saved:');
    console.log(jsonPath);
    console.log(csvPath);
}

async function main() {
    validateEnvironment();

    pool = new Pool({
        connectionString: DATABASE_URL,
        max: 5
    });

    redis = new Redis(REDIS_URL);

    const results = [];
    const warmupResults = [];
    const executionOrder = [];

    const reportTimestamp = new Date()
        .toISOString()
        .replace(/[:.]/g, '-');

    console.log('\n========== NODEQ BENCHMARK ==========');
    console.log(`Jobs per experiment: ${TOTAL_JOBS}`);
    console.log(`Warm-ups per worker configuration: ${WARMUPS}`);
    console.log(`Measured repetitions: ${REPETITIONS}`);
    console.log(`Worker configurations: ${WORKER_COUNTS.join(', ')}`);

    console.log(
        `Total experiments: ${(WARMUPS + REPETITIONS) * WORKER_COUNTS.length}`
    );

    try {
        await pool.query('SELECT 1');
        await redis.ping();

        const warmupTasks = shuffle(
            WORKER_COUNTS.flatMap(workerCount =>
                Array.from(
                    { length: WARMUPS },
                    (_, index) => ({
                        workerCount,
                        run: index + 1
                    })
                )
            )
        );

        for (const task of warmupTasks) {
            checkInterrupted();

            executionOrder.push({
                phase: 'warmup',
                workerCount: task.workerCount,
                run: task.run
            });

            const result = await prepareAndRun(
                task.workerCount,
                'warmup',
                task.run
            );

            warmupResults.push(result);
        }

        // Save warm-up results before measured experiments begin.
        await saveReport(
            results,
            warmupResults,
            executionOrder,
            reportTimestamp
        );

        const measuredTasks = shuffle(
            WORKER_COUNTS.flatMap(workerCount =>
                Array.from(
                    { length: REPETITIONS },
                    (_, index) => ({
                        workerCount,
                        run: index + 1
                    })
                )
            )
        );

        for (const task of measuredTasks) {
            checkInterrupted();

            executionOrder.push({
                phase: 'measured',
                workerCount: task.workerCount,
                run: task.run
            });

            const result = await prepareAndRun(
                task.workerCount,
                'measured',
                task.run
            );

            results.push(result);

            // Save after each measured experiment.
            await saveReport(
                results,
                warmupResults,
                executionOrder,
                reportTimestamp
            );
        }

        console.log('\nAll benchmark experiments completed.');

    } finally {
        await cleanupProcesses();

        if (redis) await redis.quit();
        if (pool) await pool.end();
    }
}

process.on('SIGINT', () => {
    interrupted = true;
    console.log('\nInterrupt received. Cleaning up processes...');
});

process.on('SIGTERM', () => {
    interrupted = true;
    console.log('\nTermination received. Cleaning up processes...');
});

main().catch(error => {
    console.error('\nBENCHMARK FAILED:', error.message);
    process.exitCode = 1;
});