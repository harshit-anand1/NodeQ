# NodeQ

**A Distributed Background Job Processing System built with Node.js, PostgreSQL, and Redis Streams.**

NodeQ is a distributed job processing system designed to enqueue, distribute, execute, retry, and monitor background jobs across multiple workers.

It uses PostgreSQL as the durable source of truth and Redis Streams for asynchronous event delivery. The system implements transactional outbox publishing, idempotent job submission, lease-based worker coordination, automatic retries, and dead-letter handling.

## Architecture

```text
                 Client
                   |
                   v
              REST API
                   |
                   v
               PostgreSQL
              /          \
          Jobs Table    Outbox Table
                            |
                            v
                    Outbox Publisher
                            |
                            v
                       Redis Streams
                            |
                     Consumer Group
                       /       \
                      v         v
                  Worker 1   Worker 2
                      \         /
                       v       v
                    PostgreSQL
```

## Key Features

### Job Management
- REST API for background job submission.
- Job prioritization.
- Idempotent job submission using idempotency keys.
- Persistent job state management.

### Reliable Event Publishing
- Transactional outbox pattern.
- Atomic job and event insertion using PostgreSQL transactions.
- Redis Streams-based event delivery.
- At-least-once delivery semantics.

### Distributed Worker Processing
- Multiple concurrent workers.
- Redis consumer groups.
- Atomic job claiming using PostgreSQL.
- Time-bound worker leases.
- Heartbeat-based lease renewal.
- Recovery of jobs abandoned by crashed workers.

### Failure Handling
- Automatic retry mechanism.
- Exponential backoff.
- Configurable maximum attempts.
- Dead-letter handling.
- Job attempt history.

### Observability
- Structured JSON logging using Pino.
- Request correlation IDs.
- Health and readiness endpoints.
- Metrics endpoint covering job states, outbox state, Redis consumer group metrics, and database connection pool statistics.

### Benchmarking
- HTTP API load testing using Autocannon.
- Worker throughput benchmarking.
- Configurable worker counts and benchmark repetitions.
- JSON and CSV benchmark reports.

## Technology Stack

| Component | Technology |
|---|---|
| Runtime | Node.js |
| API | Express.js |
| Database | PostgreSQL |
| Message delivery | Redis Streams |
| Logging | Pino |
| Testing | Jest, Supertest |
| Benchmarking | Autocannon |
| Infrastructure | Docker |
| CI | GitHub Actions |

## API Usage

### Submit a job

**Endpoint:** `POST /submit`

Example request:

```http
POST /submit
Content-Type: application/json
Idempotency-Key: email-job-001
```

```json
{
  "type": "email",
  "payload": {
    "to": "user@example.com",
    "subject": "Welcome",
    "body": "Welcome to NodeQ"
  },
  "priority": "high"
}
```

Priority accepts an integer or `"high"`.

Example successful response:

```json
{
  "message": "Job accepted",
  "jobId": "generated-job-uuid",
  "duplicate": false
}
```

HTTP status: `202 Accepted`

Submitting the same idempotency key again returns the existing job rather than creating another one.

## Reliability and Design Decisions

### Transactional Outbox

Job creation and event recording happen in the same PostgreSQL transaction. This prevents a job from being committed without its corresponding dispatch event.

### At-Least-Once Delivery

Redis publishing and PostgreSQL acknowledgement cannot participate in a single atomic transaction. A publisher crash between these operations can cause duplicate delivery.

NodeQ accounts for this through idempotent job processing.

### Lease-Based Worker Recovery

Workers acquire time-bound ownership of jobs. Heartbeats renew leases while processing continues. Expired leases allow another worker to reclaim abandoned jobs.

### Retry and Dead-Letter Handling

Failed jobs are retried using backoff. Jobs that exceed their configured attempt limit transition to the dead-letter state.

## Project Structure

```text
NodeQ/
├── client-api/
├── database/
├── dispatcher/
├── worker/
├── tests/
│   └── integration/
├── scripts/
├── utils/
├── dashboard-api/
└── package.json
```

## Running Locally

### Prerequisites

- Node.js
- PostgreSQL
- Redis
- npm

### Install dependencies

```bash
npm install
```

### Configure environment variables

```env
DATABASE_URL=postgresql://nodeq:nodeq_dev_password@localhost:5432/nodeq
REDIS_URL=redis://localhost:6379
```

Apply the database schema:

```bash
psql "$DATABASE_URL" -f database/schema.sql
```

### Start the services

Run each process in a separate terminal:

**1. Client API**

```bash
node client-api/index.js
```

**2. Outbox publisher**

```bash
node dispatcher/outbox-publisher.js
```

**3. Worker**

```bash
node worker/consumer.js
```

### Run tests

```bash
npm test
```

### Run worker benchmarks

```bash
npm run benchmark:workers
```

### Run API benchmarks

```bash
node scripts/benchmark-api.js
```

## API Endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/health` | Application health |
| GET | `/health/ready` | PostgreSQL and Redis readiness |
| GET | `/metrics` | System metrics |
| POST | `/submit` | Submit a background job |

## Testing and Continuous Integration

NodeQ includes automated integration tests covering:

- Job submission and idempotency.
- Concurrent job submission.
- Transactional outbox atomicity.
- Worker concurrency.
- Lease recovery.
- Retry and dead-letter handling.
- API validation and job status.
- Metrics and infrastructure connectivity.

GitHub Actions automatically runs the test pipeline on pushes to `main` and pull requests targeting `main`.

## Engineering Concepts Demonstrated

- Event-driven architecture.
- Transactional outbox pattern.
- At-least-once delivery.
- Idempotent processing.
- Distributed worker coordination.
  ## Performance Benchmarks

NodeQ includes a worker benchmarking harness to evaluate how processing throughput changes with different worker concurrency levels.

The benchmark runner:
- Seeds a configurable number of jobs.
- Executes experiments with different worker counts.
- Performs warmup runs before measured experiments.
- Randomizes the order of measured configurations.
- Repeats each configuration to reduce dependence on a single run.
- Records throughput, execution duration, worker distribution, and host resource measurements.
- Generates JSON and CSV reports.

### Worker Throughput

**Primary benchmark: December 27, 2026**

| Configuration | Jobs per run | Warmups | Measured repetitions |
|---|---:|---:|---:|
| 1 worker | 2,000 | 1 | 3 |
| 2 workers | 2,000 | 1 | 3 |
| 4 workers | 2,000 | 1 | 3 |

**Median throughput across measured repetitions:**

| Worker count | Median throughput | Average throughput |
|---:|---:|---:|
| 1 | 23.47 jobs/sec | 27.55 jobs/sec |
| 2 | 31.56 jobs/sec | 42.35 jobs/sec |
| 4 | 59.38 jobs/sec | 71.89 jobs/sec |

All nine measured experiments completed all 2,000 jobs, with zero failed jobs.

### Individual Run Results

| Workers | Run 1 | Run 2 | Run 3 |
|---:|---:|---:|---:|
| 1 | 23.47 | 40.49 | 18.69 |
| 2 | 23.44 | 31.56 | 72.06 |
| 4 | 59.38 | 48.76 | 107.52 |

*Throughput measured in jobs per second.*

### Benchmark Methodology

The measurement interval:
- Starts immediately before worker processes are spawned.
- Ends when PostgreSQL polling first confirms that all jobs have completed.
- Includes worker startup and completion-polling granularity.
- Excludes API job seeding and outbox publishing.

The benchmark also records CPU and memory usage. These are host-wide operating-system measurements, not resource measurements isolated to individual workers.

### Observations

- Four workers achieved approximately 2.53× the median throughput of one worker.
- Two workers achieved approximately 1.34× the median throughput of one worker.
- Increasing worker concurrency improved median throughput in this experiment.
- Individual runs showed considerable variation, demonstrating that throughput is affected by runtime conditions and resource contention.

### Benchmark Limitations

These are local development-environment measurements, not production performance guarantees.

Results depend on hardware, operating-system load, PostgreSQL configuration, Redis performance, and workload characteristics.

The benchmark uses a controlled processing workload and should not be interpreted as the throughput of arbitrary real-world job handlers.

The reported figures are intended to demonstrate comparative performance under the tested conditions, not establish a universal system capacity.
- Database transactions and concurrency control.
- Lease-based failure recovery.
- Retry strategies and dead-letter handling.
- Observability and performance benchmarking.
