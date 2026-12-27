
const autocannon = require('autocannon');

const options = {
    url: 'http://localhost:3000/submit',
    connections: 25,
    duration: 30,
    method: 'POST',
    headers: {
        'Content-Type': 'application/json'
    },
    body: JSON.stringify({
       // type: 'email',
        type: 'benchmark',
        payload: {
            to: 'benchmark@example.com'
        },
        priority: 0
    })
};

console.log('Starting NodeQ API benchmark...');
console.log(`Connections: ${options.connections}`);
console.log(`Duration: ${options.duration}s`);

const instance = autocannon(options);

autocannon.track(instance, {
    renderProgressBar: true
});

instance.on('done', (result) => {
    console.log('\n--- NodeQ API Benchmark Results ---');

    console.log({
        requests: result.requests.total,
        throughput: result.requests.average,
        averageLatency: result.latency.average,
        p50Latency: result.latency.p50,
        p97_5Latency: result.latency.p97_5,
        p99Latency: result.latency.p99,
        errors: result.errors,
        timeouts: result.timeouts,
        non2xx: result.non2xx
    });
});
