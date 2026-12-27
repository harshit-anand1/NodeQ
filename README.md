# NodeQ

**A Distributed Background Job Processing System built with Node.js, PostgreSQL, and Redis Streams.**

NodeQ is a distributed job processing system designed to reliably enqueue, distribute, execute, retry, and monitor background jobs across multiple workers.

The system uses PostgreSQL as its durable source of truth and Redis Streams for asynchronous job delivery. It implements transactional outbox publishing, worker coordination, lease-based recovery, retry handling, and dead-letter queues.

## Architecture

```text
                  Client
                    |
                    v
              Client REST API
                    |
                    v
              PostgreSQL
             /           \
        Jobs Table     Outbox Table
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
- REST API for job submission and lifecycle management.
- Job prioritization.
- Idempotent job submission.
- Persistent job state management using PostgreSQL.

### Reliable Event Publishing
- Transactional outbox pattern.
- Job creation and event recording in a single PostgreSQL transaction.
- Redis Streams-based asynchronous delivery.
- At-least-once event delivery semantics.

### Distributed Worker Processing
- Multiple concurrent workers.
- Redis consumer groups.
- PostgreSQL-based atomic job claiming.
- Lease-based worker ownership.
- Heartbeat-based lease renewal.
- Recovery of jobs abandoned by crashed workers.

### Failure Handling
- Automatic retry mechanism.
- Exponential backoff.
- Configurable maximum attempts.
- Dead-letter queue for permanently failed jobs.
- Job attempt history.

### Observability
- Structured JSON logging using Pino.
- Request correlation IDs.
- Health and readiness endpoints.
- Metrics endpoint covering job states, outbox state, Redis consumer group information, and database connection pool statistics.

### Benchmarking
- API load testing using Autocannon.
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
| CI/CD | GitHub Actions |

## Reliability and Design Decisions

**Transactional Outbox**

PostgreSQL transactions ensure that job creation and event recording happen atomically. The publisher subsequently transfers events to Redis Streams.

**At-Least-Once Delivery**

Publishing to Redis and acknowledging an event in PostgreSQL cannot be performed as one atomic transaction. A publisher crash between these operations can result in duplicate delivery. The system accounts for this through idempotent job processing.

**Lease-Based Worker Recovery**

Workers acquire time-bound ownership of jobs. Heartbeats extend leases while processing continues. Expired leases allow another worker to recover abandoned work.

**Retry and Dead-Letter Handling**

Failed jobs are retried with backoff. Jobs exceeding their configured attempt limit transition to the dead-letter state.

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

```bash
node client-api/index.js
```

```bash
node dispatcher/outbox-publisher.js
```

```bash
node worker/consumer.js
```

### Run tests

```bash
npm test
```

### Run benchmarks

```bash
npm run benchmark:workers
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

## Engineering Focus

NodeQ explores practical distributed systems concepts, including:

- Event-driven architecture.
- Transactional outbox pattern.
- At-least-once delivery.
- Idempotent processing.
- Distributed worker coordination.
- Database transactions and concurrency control.
- Failure recovery and retry semantics.
- Observability and performance benchmarking.
