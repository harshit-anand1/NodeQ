const { Pool } = require('pg');

const testPool = new Pool({
    connectionString:
        process.env.TEST_DATABASE_URL ||
        'postgresql://nodeq:nodeq_dev_password@localhost:5432/nodeq_test'
});

module.exports = testPool;